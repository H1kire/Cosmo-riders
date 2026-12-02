import type { ThermalScope } from "./thermal-reservoir";

/** Raw IndexedDB records captured for forensic export; storage metadata is intentionally retained. */
export interface ThermalPersistenceRawEvidence {
  readonly head: unknown | null;
  readonly checkpoint: unknown | null;
  readonly journal: readonly unknown[];
  readonly quarantine: unknown | null;
}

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

/** Durable forensic archive entry; the bundle is separate from authoritative simulation state. */
export interface ThermalRecoveryEvidenceArchiveRecord {
  readonly evidenceId: string;
  readonly scope: ThermalScope;
  readonly capturedAtUnixMs: number;
  readonly digestHex: string;
  readonly bundle: ThermalRecoveryEvidenceBundle;
}
