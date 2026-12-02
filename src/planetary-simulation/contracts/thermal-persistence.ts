import type {
  ThermalPersistenceRawEvidence,
  ThermalRecoveryEvidenceArchiveRecord,
  ThermalRecoveryEvidenceBundle,
  ThermalRecoveryEvidenceDiagnostic,
} from "./thermal-recovery-evidence";

export type {
  ThermalPersistenceRawEvidence,
  ThermalRecoveryEvidenceArchiveRecord,
  ThermalRecoveryEvidenceBundle,
} from "./thermal-recovery-evidence";
import type { PlanetaryEventCursor } from "./deterministic-event-scheduler";
import type { ThermalReservoirSnapshot, ThermalScope } from "./thermal-reservoir";
import type { ThermalTransferBatch } from "./thermal-transfer";

/** Durable authoritative head for one Global or Regional scope. */
export interface ThermalPersistenceHead {
  readonly scope: ThermalScope;
  readonly revision: string;
  readonly snapshot: ThermalReservoirSnapshot;
}

/** A checkpoint is a compact recovery anchor; journal entries after its sequence are replayed. */
export interface ThermalPersistenceCheckpoint extends ThermalPersistenceHead {
  readonly checkpointSequence: string;
  readonly createdAtUnixMs: number;
  /** Event identities already committed at or before this checkpoint. */
  readonly appliedEventIds?: readonly string[];
  /** Latest complete significant-event cursor set at this checkpoint. */
  readonly eventCursors?: readonly PlanetaryEventCursor[];
}

/**
 * One committed transaction. The candidate snapshot is retained alongside the
 * transfer batch so recovery can verify the chain without rerunning physics.
 */
export interface ThermalPersistenceJournalEntry {
  readonly transactionId: string;
  readonly sequence: string;
  readonly scope: ThermalScope;
  readonly previousRevision: string;
  readonly nextRevision: string;
  readonly batch: ThermalTransferBatch;
  readonly snapshot: ThermalReservoirSnapshot;
  readonly committedAtUnixMs: number;
  /** Source events atomically applied by this transaction. */
  readonly appliedEventIds?: readonly string[];
}

export interface ThermalLeaseToken {
  readonly ownerId: string;
  readonly generation: string;
}

export interface ThermalLeaseRecord extends ThermalLeaseToken {
  readonly expiresAtUnixMs: number;
  readonly heartbeatAtUnixMs: number;
}

/** IndexedDB-authoritative lease observation; BroadcastChannel messages are never authoritative. */
export type ThermalLeaseStatus =
  | { readonly state: "free"; readonly lease: null }
  | { readonly state: "expired"; readonly lease: ThermalLeaseRecord }
  | { readonly state: "ownedByThisTab"; readonly lease: ThermalLeaseRecord }
  | { readonly state: "ownedByAnotherTab"; readonly lease: ThermalLeaseRecord };


/** Durable diagnostic quarantine metadata. It never replaces authoritative scope data. */
export interface ThermalQuarantineRecord {
  readonly schemaVersion: 1;
  readonly scope: { readonly kind: "regional"; readonly regionId: number };
  readonly reason: string;
  readonly detectedAtUnixMs: number;
}

export type ThermalRepairDiagnosticStatus = "missingHead" | "authoritativeHeadMismatch";

export interface ThermalRecoveryRepairAuditRecord {
  readonly schemaVersion: 1;
  readonly repairId: string;
  readonly scope: ThermalScope;
  readonly startedAtUnixMs: number;
  readonly completedAtUnixMs: number;
  readonly diagnosticStatus: ThermalRepairDiagnosticStatus;
  readonly sourceDigestHex: string;
  readonly backupDigestHex: string;
  readonly priorHead: {
    readonly revision: string;
    readonly snapshot: ThermalReservoirSnapshot;
    readonly lastSequence: string;
  } | null;
  readonly restoredHead: {
    readonly revision: string;
    readonly snapshot: ThermalReservoirSnapshot;
    readonly lastSequence: string;
  };
  readonly leaseOwnerId: string;
  readonly leaseGeneration: string;
  readonly outcome: "committed";
}

export interface ThermalPersistenceCommit {
  readonly transactionId: string;
  readonly scope: ThermalScope;
  readonly expectedRevision: string;
  readonly opening: ThermalReservoirSnapshot;
  readonly candidate: ThermalReservoirSnapshot;
  readonly batch: ThermalTransferBatch;
  /** Fencing token required for writes from a lease-managed session. */
  readonly leaseToken?: ThermalLeaseToken;
  /** Abort before transaction completion; IndexedDB rolls back all writes. */
  readonly signal?: AbortSignal;
}


/**
 * Backend contract. commit() MUST atomically append the journal entry and
 * advance the authoritative head. checkpoint() MUST atomically publish the
 * checkpoint and prune journal entries covered by it.
 */

export interface PlanetaryThermalPersistenceStore {
  initialize(scope: ThermalScope, snapshot: ThermalReservoirSnapshot, revision?: string): Promise<boolean>;
  /** Optional for non-browser test stores; production IndexedDB implements it. */
  getLeaseStatus?(ownerId: string): Promise<ThermalLeaseStatus>;
  load(scope: ThermalScope): Promise<{
    readonly head: ThermalPersistenceHead | null;
    readonly checkpoint: ThermalPersistenceCheckpoint | null;
    readonly journal: readonly ThermalPersistenceJournalEntry[];
  }>;
  commit(input: ThermalPersistenceCommit): Promise<boolean>;
  /** Optional read-only forensic snapshot. Implementations must preserve stored record fields verbatim. */
  readEvidence?(scope: ThermalScope): Promise<ThermalPersistenceRawEvidence>;
  /** Optional database-wide, read-only integrity scan included in forensic exports when available. */
  /** Optional read-only integrity scan; when scope is supplied, every store is filtered to that scope. */
  verifyDataIntegrity?(scope?: ThermalScope): Promise<ThermalRecoveryEvidenceDiagnostic["integrity"]>;
  checkpoint(input: {
    readonly scope: ThermalScope;
    readonly expectedRevision: string;
    readonly expectedSequence: string;
    readonly createdAtUnixMs: number;
  }): Promise<boolean>;
  /** Optional diagnostic registry; production IndexedDB implements lease-fenced mutations. */
  listQuarantines?(): Promise<readonly ThermalQuarantineRecord[]>;
  putQuarantine?(record: ThermalQuarantineRecord, token: ThermalLeaseToken): Promise<ThermalQuarantineRecord>;
  clearQuarantine?(expected: ThermalQuarantineRecord, token: ThermalLeaseToken): Promise<boolean>;
  repairAuthoritativeHead?(input: {
    readonly scope: ThermalScope;
    readonly expectedRecords: ThermalPersistenceRawEvidence;
    readonly restoredHead: ThermalPersistenceHead;
    readonly lastSequence: string;
    readonly audit: ThermalRecoveryRepairAuditRecord;
    readonly backup: import("./thermal-recovery-evidence").ThermalRecoveryEvidenceBundle;
    readonly leaseToken: ThermalLeaseToken;
  }): Promise<boolean>;
  listRepairAudits?(scope?: ThermalScope): Promise<readonly ThermalRecoveryRepairAuditRecord[]>;
  readRepairBackup?(repairId: string): Promise<import("./thermal-recovery-evidence").ThermalRecoveryEvidenceBundle | null>;
  /** Durable forensic evidence archive; writes never mutate authoritative simulation records. */
  putRecoveryEvidence?(record: ThermalRecoveryEvidenceArchiveRecord, expectedRecords?: ThermalPersistenceRawEvidence): Promise<boolean>;
  readRecoveryEvidence?(evidenceId: string): Promise<ThermalRecoveryEvidenceArchiveRecord | null>;
  listRecoveryEvidence?(scope?: ThermalScope): Promise<readonly ThermalRecoveryEvidenceArchiveRecord[]>;
  /** Deletes only verified, expired, unpinned archive entries; quarantined scopes are never pruned. */
  pruneRecoveryEvidence?(policy: ThermalRecoveryEvidenceRetentionPolicy): Promise<ThermalRecoveryEvidenceRetentionReport>;
}

export interface ThermalRecoveryEvidenceRetentionPolicy {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly minRetainedPerScope: number;
  readonly olderThanUnixMs: number;
  readonly maxDeletesPerRun: number;
}

export interface ThermalRecoveryEvidenceRetentionReport {
  readonly examinedEntries: number;
  readonly remainingEntries: number;
  readonly estimatedBytesBefore: number;
  readonly estimatedBytesAfter: number;
  readonly deletedEvidenceIds: readonly string[];
  readonly protectedQuarantinedScopes: readonly string[];
  readonly overBudget: boolean;
}
