import type { ThermalPersistenceRawEvidence } from "./contracts/thermal-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";

export interface ThermalRecoveryEvidencePayload {
  readonly format: "cosmo-riders-thermal-recovery-evidence";
  readonly schemaVersion: 1;
  readonly exportedAtUnixMs: number;
  readonly scope: ThermalScope;
  readonly records: ThermalPersistenceRawEvidence;
}

export interface ThermalRecoveryEvidenceBundle extends ThermalRecoveryEvidencePayload {
  readonly integrity: {
    readonly algorithm: "SHA-256";
    readonly digestHex: string;
  };
}

function canonicalJson(value: unknown, seen = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("thermalEvidenceContainsNonFiniteNumber");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error("thermalEvidenceContainsCycle");
    seen.add(value);
    const result = "[" + value.map(item => canonicalJson(item, seen)).join(",") + "]";
    seen.delete(value);
    return result;
  }
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (seen.has(object)) throw new Error("thermalEvidenceContainsCycle");
    seen.add(object);
    const keys = Object.keys(object).sort();
    const fields = keys.map(key => {
      const item = object[key];
      if (item === undefined) throw new Error("thermalEvidenceContainsUndefined");
      return JSON.stringify(key) + ":" + canonicalJson(item, seen);
    });
    seen.delete(object);
    return "{" + fields.join(",") + "}";
  }
  throw new Error("thermalEvidenceContainsUnsupportedValue");
}

function freezeDeep<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
  }
  return value;
}

async function sha256(value: unknown): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("thermalEvidenceWebCryptoUnavailable");
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Creates a deterministic SHA-256 seal over the complete raw-record evidence payload. */
export async function createThermalRecoveryEvidence(
  scope: ThermalScope,
  records: ThermalPersistenceRawEvidence,
  exportedAtUnixMs = Date.now(),
): Promise<ThermalRecoveryEvidenceBundle> {
  if (!Number.isSafeInteger(exportedAtUnixMs) || exportedAtUnixMs < 0) {
    throw new Error("thermalEvidenceInvalidExportTimestamp");
  }
  const payload: ThermalRecoveryEvidencePayload = {
    format: "cosmo-riders-thermal-recovery-evidence",
    schemaVersion: 1,
    exportedAtUnixMs,
    scope: { ...scope },
    records: structuredClone(records),
  };
  const digestHex = await sha256(payload);
  return freezeDeep({
    ...payload,
    integrity: { algorithm: "SHA-256" as const, digestHex },
  });
}

/** Verifies a previously exported bundle without accessing or mutating persistence. */
export async function verifyThermalRecoveryEvidence(
  bundle: ThermalRecoveryEvidenceBundle,
): Promise<boolean> {
  if (!bundle || bundle.format !== "cosmo-riders-thermal-recovery-evidence"
      || bundle.schemaVersion !== 1 || bundle.integrity?.algorithm !== "SHA-256"
      || !/^[a-f0-9]{64}$/.test(bundle.integrity.digestHex)) return false;
  const { integrity: _integrity, ...payload } = bundle;
  try {
    return await sha256(payload) === bundle.integrity.digestHex;
  } catch {
    return false;
  }
}
