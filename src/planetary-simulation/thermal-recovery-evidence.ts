import type {
  ThermalPersistenceRawEvidence,
  ThermalRecoveryEvidenceBundle,
  ThermalRecoveryEvidencePayload,
} from "./contracts/thermal-recovery-evidence";
import type { ThermalScope } from "./contracts/thermal-reservoir";

export type {
  ThermalPersistenceRawEvidence,
  ThermalRecoveryEvidenceBundle,
  ThermalRecoveryEvidencePayload,
} from "./contracts/thermal-recovery-evidence";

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
  diagnostic?: import("./contracts/thermal-recovery-evidence").ThermalRecoveryEvidenceDiagnostic,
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
    ...(diagnostic ? { diagnostic: structuredClone(diagnostic) } : {}),
  };
  const digestHex = await sha256(payload);
  return freezeDeep({
    ...payload,
    integrity: { algorithm: "SHA-256" as const, digestHex },
  });
}

function verifyDiagnosticReferences(bundle: ThermalRecoveryEvidenceBundle): boolean {
  const diagnostic = bundle.diagnostic;
  if (!diagnostic) return true;
  const key = bundle.scope.kind === "global" ? "global" : `regional:${bundle.scope.regionId}`;
  const issues = new Set(diagnostic.integrity.issues);
  const records = bundle.records;
  const journal = Array.isArray(records.journal) ? records.journal : [];
  const identities = Array.isArray(records.transactionIdentities) ? records.transactionIdentities : [];
  const seen = new Set<string>();
  for (const reference of diagnostic.recordReferences) {
    if (!reference || !reference.selector || reference.selector.scopeKey !== key
        || !Array.isArray(reference.issueCodes) || reference.issueCodes.length === 0
        || reference.issueCodes.some(code => typeof code !== "string" || !issues.has(code))) return false;
    const selector = reference.selector;
    let resolves = false;
    if (reference.store === "thermalHeads") {
      resolves = records.head !== null && (records.head as Record<string, unknown>).scopeKey === key;
    } else if (reference.store === "thermalCheckpoints") {
      resolves = records.checkpoint !== null && (records.checkpoint as Record<string, unknown>).scopeKey === key;
    } else if (reference.store === "thermalQuarantines") {
      resolves = records.quarantine !== null && (records.quarantine as Record<string, unknown>).scopeKey === key;
    } else if (reference.store === "thermalJournal") {
      resolves = journal.some(item => !!item && typeof item === "object"
        && (item as Record<string, unknown>).scopeKey === key
        && (item as Record<string, unknown>).transactionId === selector.transactionId
        && (item as Record<string, unknown>).sequence === selector.sequence);
    } else if (reference.store === "thermalTransactions") {
      resolves = identities.some(item => !!item && typeof item === "object"
        && (item as Record<string, unknown>).scopeKey === key
        && (item as Record<string, unknown>).transactionId === selector.transactionId
        && (item as Record<string, unknown>).sequence === selector.sequence);
    }
    const id = `${reference.store}:${JSON.stringify(selector)}`;
    if (!resolves || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** Verifies a previously exported bundle without accessing or mutating persistence. */
export async function verifyThermalRecoveryEvidence(
  bundle: ThermalRecoveryEvidenceBundle,
): Promise<boolean> {
  if (!bundle || bundle.format !== "cosmo-riders-thermal-recovery-evidence"
      || bundle.schemaVersion !== 1 || bundle.integrity?.algorithm !== "SHA-256"
      || !/^[a-f0-9]{64}$/.test(bundle.integrity.digestHex)
      || !verifyDiagnosticReferences(bundle)) return false;
  const { integrity: _integrity, ...payload } = bundle;
  try {
    return await sha256(payload) === bundle.integrity.digestHex;
  } catch {
    return false;
  }
}
