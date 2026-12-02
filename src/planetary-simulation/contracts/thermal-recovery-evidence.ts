import type { ThermalScope } from "./thermal-reservoir";

/** Raw IndexedDB records captured for forensic export; storage metadata is intentionally retained. */
export interface ThermalPersistenceRawEvidence {
  readonly head: unknown | null;
  readonly checkpoint: unknown | null;
  readonly journal: readonly unknown[];
  readonly quarantine: unknown | null;
  /** Scope-filtered durable transaction identity rows captured with the same evidence snapshot. */
  readonly transactionIdentities?: readonly unknown[];
}

export interface ThermalRecoveryEvidenceRecordReference {
  readonly store: "thermalHeads" | "thermalCheckpoints" | "thermalJournal" | "thermalQuarantines" | "thermalTransactions";
  /** Stable forensic selector; it is descriptive and never used to mutate storage. */
  readonly selector: Readonly<Record<string, string>>;
  readonly issueCodes: readonly string[];
}

export interface ThermalRecoveryEvidenceDiagnostic {
  readonly integrity: {
    readonly valid: boolean;
    readonly scopesExamined: number;
    readonly headsExamined: number;
    readonly checkpointsExamined: number;
    readonly journalEntriesExamined: number;
    readonly transactionIdentitiesExamined: number;
    readonly issues: readonly string[];
    readonly diagnostics: readonly {
      readonly code: string;
      readonly category: "record-shape" | "referential-integrity" | "sequence-integrity" | "snapshot-integrity";
      readonly severity: "error";
      readonly recoveryHint: string;
    }[];
  };
  readonly recordReferences: readonly ThermalRecoveryEvidenceRecordReference[];
}

export interface ThermalRecoveryEvidencePayload {
  readonly format: "cosmo-riders-thermal-recovery-evidence";
  readonly schemaVersion: 1;
  readonly exportedAtUnixMs: number;
  readonly scope: ThermalScope;
  readonly records: ThermalPersistenceRawEvidence;
  /** Optional read-only integrity scan and stable record selectors captured with the raw snapshot. */
  readonly diagnostic?: ThermalRecoveryEvidenceDiagnostic;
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
