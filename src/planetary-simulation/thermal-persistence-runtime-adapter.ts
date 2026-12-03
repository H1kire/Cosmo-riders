import type { PlanetaryEventCursor } from "./contracts/deterministic-event-scheduler";
import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";
import type { ThermalLeaseRecord, ThermalLeaseStatus, ThermalLeaseToken, ThermalQuarantineRecord, ThermalPersistenceRawEvidence, ThermalPersistenceHead, ThermalPersistenceCheckpoint, ThermalPersistenceJournalEntry, ThermalRecoveryRepairAuditRecord, ThermalRecoveryEvidenceRetentionPolicy, ThermalRecoveryEvidenceRetentionReport } from "./contracts/thermal-persistence";
import type { PlanetaryThermalPersistenceStore } from "./contracts/thermal-persistence";
import { PlanetaryThermalIndexedDbStore, type ThermalIndexedDbOptions } from "./thermal-indexeddb-store";
import { recoverThermalPersistence } from "./thermal-recovery";
import { inspectThermalRecovery, type ThermalRecoveryDiagnosticReport } from "./thermal-recovery-diagnostics";
import { createThermalRecoveryEvidence, verifyThermalRecoveryEvidence, type ThermalRecoveryEvidenceBundle } from "./thermal-recovery-evidence";
import type { ThermalRecoveryEvidenceDiagnostic, ThermalRecoveryEvidenceRecordReference } from "./contracts/thermal-recovery-evidence";
import { createThermalRecoveryRepairPreflight, type ThermalRecoveryRepairPreflightReport } from "./thermal-recovery-repair-preflight";
import type { PlanetaryThermalPersistence } from "./thermal-runtime";

export type ThermalRepairCommitVerificationStatus =
  | "verified"
  | "auditMissing"
  | "backupMissing"
  | "backupCorrupt"
  | "repairedHeadMismatch"
  | "recoveryChainInvalid"
  | "quarantineStillPresent"
  | "sourceEvidenceMismatch"
  | "verificationFailed";

export interface ThermalRepairCommitVerificationReport {
  readonly repairId: string;
  readonly status: ThermalRepairCommitVerificationStatus;
  readonly verifiedAtUnixMs: number;
  readonly scope: ThermalScope | null;
  readonly failureCode: string | null;
  readonly audit: ThermalRecoveryRepairAuditRecord | null;
  readonly recoveredRevision: string | null;
  readonly recoveredSequence: string | null;
}

export interface RecoveredThermalScope {
  readonly snapshot: ThermalReservoirSnapshot;
  readonly revision: string;
  readonly lastSequence: string;
  readonly replayedEntries: number;
  readonly appliedEventIds: readonly string[];
  readonly eventCursors: readonly PlanetaryEventCursor[];
}

export interface ThermalPersistenceRuntimeAdapterOptions extends ThermalIndexedDbOptions {
  /** Must produce a fresh, globally unique id for each attempted commit. */
  readonly createTransactionId: () => string;
  readonly now?: () => number;
}

interface ThermalIntegrityScan {
  readonly valid: boolean;
  readonly scopesExamined: number;
  readonly headsExamined: number;
  readonly checkpointsExamined: number;
  readonly journalEntriesExamined: number;
  readonly transactionIdentitiesExamined: number;
  readonly issues: readonly string[];
  readonly diagnostics: ThermalRecoveryEvidenceDiagnostic["integrity"]["diagnostics"];
}

function createEvidenceDiagnostic(
  scope: ThermalScope,
  records: ThermalPersistenceRawEvidence,
  integrity: ThermalIntegrityScan,
): ThermalRecoveryEvidenceDiagnostic {
  const key = scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
  const references: ThermalRecoveryEvidenceRecordReference[] = [];
  const add = (
    store: ThermalRecoveryEvidenceRecordReference["store"],
    selector: Readonly<Record<string, string>>,
    identity: string,
  ) => {
    const issueCodes = integrity.issues.filter(issue => issue.includes(identity) || (identity === key && issue.includes(key)));
    if (issueCodes.length > 0) references.push({ store, selector, issueCodes });
  };
  if (records.head !== null) add("thermalHeads", { scopeKey: key }, key);
  if (records.checkpoint !== null) add("thermalCheckpoints", { scopeKey: key }, key);
  for (const entry of records.journal) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    const transactionId = typeof value.transactionId === "string" ? value.transactionId : "";
    const sequence = typeof value.sequence === "string" ? value.sequence : "";
    add("thermalJournal", { scopeKey: key, transactionId, sequence }, transactionId || key);
  }
  if (records.quarantine !== null) add("thermalQuarantines", { scopeKey: key }, key);

  for (const identity of records.transactionIdentities ?? []) {
    if (!identity || typeof identity !== "object") continue;
    const value = identity as Record<string, unknown>;
    if (value.scopeKey !== key || typeof value.transactionId !== "string"
        || typeof value.sequence !== "string") continue;
    add("thermalTransactions", {
      transactionId: value.transactionId, scopeKey: key, sequence: value.sequence,
    }, value.transactionId);
  }
  const unique = new Map<string, ThermalRecoveryEvidenceRecordReference>();
  for (const reference of references) {
    const id = `${reference.store}:${JSON.stringify(reference.selector)}`;
    const previous = unique.get(id);
    unique.set(id, previous ? {
      ...previous,
      issueCodes: [...new Set([...previous.issueCodes, ...reference.issueCodes])],
    } : reference);
  }
  return {
    integrity: structuredClone(integrity),
    recordReferences: [...unique.values()],
  };
}

function sameSnapshot(a: ThermalReservoirSnapshot, b: ThermalReservoirSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function canonicalEvidenceValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return "[" + value.map(canonicalEvidenceValue).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key =>
    JSON.stringify(key) + ":" + canonicalEvidenceValue(record[key])).join(",") + "}";
}

function sameEvidenceSnapshot(a: ThermalPersistenceRawEvidence, b: ThermalPersistenceRawEvidence): boolean {
  return canonicalEvidenceValue(a) === canonicalEvidenceValue(b);
}

function sameScope(a: ThermalScope, b: ThermalScope): boolean {
  return a.kind === b.kind && (a.kind === "global"
    || (b.kind === "regional" && a.regionId === b.regionId));
}

/**
 * Bridges the host runtime to durable IndexedDB persistence. All reads are
 * verified against the checkpoint+journal chain before becoming authoritative.
 */
export class PlanetaryThermalPersistenceRuntimeAdapter implements PlanetaryThermalPersistence {
  private leaseToken: ThermalLeaseToken | null = null;
  private leaseRequired = false;
  static async open(options: ThermalPersistenceRuntimeAdapterOptions): Promise<PlanetaryThermalPersistenceRuntimeAdapter> {
    const store = await PlanetaryThermalIndexedDbStore.open(options);
    return new PlanetaryThermalPersistenceRuntimeAdapter(store, options);
  }

  constructor(
    private readonly store: PlanetaryThermalPersistenceStore,
    private readonly options: ThermalPersistenceRuntimeAdapterOptions,
  ) {}

  async getLeaseStatus(ownerId: string): Promise<ThermalLeaseStatus> {
    const candidate = this.store as PlanetaryThermalPersistenceStore & {
      getLeaseStatus?: (ownerId: string) => Promise<ThermalLeaseStatus>;
    };
    if (!candidate.getLeaseStatus) throw new Error("thermalPersistenceLeaseStatusUnsupported");
    return candidate.getLeaseStatus(ownerId);
  }

  async acquireLease(ownerId: string, ttlMs: number): Promise<ThermalLeaseRecord | null> {
    const candidate = this.store as PlanetaryThermalPersistenceStore & { acquireLease?: (ownerId: string, ttlMs: number) => Promise<ThermalLeaseRecord | null> };
    if (!candidate.acquireLease) throw new Error("thermalPersistenceLeaseUnsupported");
    const lease = await candidate.acquireLease(ownerId, ttlMs);
    this.leaseRequired = true;
    if (lease) this.leaseToken = { ownerId: lease.ownerId, generation: lease.generation };
    return lease;
  }

  async renewLease(ttlMs: number): Promise<ThermalLeaseRecord | null> {
    if (!this.leaseToken) return null;
    const candidate = this.store as PlanetaryThermalPersistenceStore & { renewLease?: (token: ThermalLeaseToken, ttlMs: number) => Promise<ThermalLeaseRecord | null> };
    if (!candidate.renewLease) throw new Error("thermalPersistenceLeaseUnsupported");
    return candidate.renewLease(this.leaseToken, ttlMs);
  }

  async releaseLease(): Promise<boolean> {
    if (!this.leaseToken) return false;
    const token = this.leaseToken;
    this.leaseToken = null;
    const candidate = this.store as PlanetaryThermalPersistenceStore & { releaseLease?: (token: ThermalLeaseToken) => Promise<boolean> };
    return candidate.releaseLease ? candidate.releaseLease(token) : false;
  }


  async listQuarantines(): Promise<readonly ThermalQuarantineRecord[]> {
    if (!this.store.listQuarantines) throw new Error("thermalPersistenceQuarantineUnsupported");
    return this.store.listQuarantines();
  }

  async putQuarantine(record: ThermalQuarantineRecord): Promise<ThermalQuarantineRecord> {
    if (this.leaseRequired && !this.leaseToken) throw new Error("thermalPersistenceLeaseRequired");
    const token = this.leaseToken;
    if (!this.store.putQuarantine || !token) throw new Error("thermalPersistenceQuarantineUnsupported");
    return this.store.putQuarantine(record, token);
  }

  async clearQuarantine(expected: ThermalQuarantineRecord): Promise<boolean> {
    if (this.leaseRequired && !this.leaseToken) throw new Error("thermalPersistenceLeaseRequired");
    const token = this.leaseToken;
    if (!this.store.clearQuarantine || !token) throw new Error("thermalPersistenceQuarantineUnsupported");
    return this.store.clearQuarantine(expected, token);
  }

  async initialize(scope: ThermalScope, snapshot: ThermalReservoirSnapshot): Promise<boolean> {
    return this.store.initialize(scope, snapshot, "0");
  }

  async loadRecovered(scope: ThermalScope): Promise<RecoveredThermalScope> {
    const stored = await this.store.load(scope);
    if (!stored.head || !stored.checkpoint) throw new Error("thermalPersistenceNotInitialized");
    const recovered = recoverThermalPersistence(stored.checkpoint, stored.journal, scope);
    if (recovered.ok === false) throw new Error(`thermalPersistenceRecoveryFailed:${recovered.error}`);
    if (!sameScope(stored.head.scope, scope)
        || stored.head.revision !== recovered.head.revision
        || !sameSnapshot(stored.head.snapshot, recovered.head.snapshot)) {
      throw new Error("thermalPersistenceHeadDoesNotMatchJournal");
    }
    return {
      snapshot: recovered.head.snapshot,
      revision: recovered.head.revision,
      lastSequence: recovered.lastSequence,
      replayedEntries: recovered.replayedEntries,
      appliedEventIds: recovered.appliedEventIds,
      eventCursors: recovered.eventCursors,
    };
  }

  /** Read-only checkpoint/journal/head inspection for support and quarantine diagnostics. */
  async inspectRecovery(scope: ThermalScope): Promise<ThermalRecoveryDiagnosticReport> {
    try {
      const stored = await this.store.load(scope);
      return inspectThermalRecovery(scope, stored);
    } catch (error) {
      return {
        scope,
        status: "inspectionFailed",
        inspectedAtUnixMs: this.options.now?.() ?? Date.now(),
        checkpoint: { present: false, revision: null, sequence: null },
        journal: { entryCount: 0, replayedEntries: null },
        authoritativeHead: { present: false, revision: null, accountedAtGameMicros: null },
        recoveredHead: null,
        failure: {
          source: "storage",
          code: "thermalRecoveryInspectionFailed",
          detail: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512),
        },
      };
    }
  }

  /**
   * Read-only repair preflight. It captures current raw records once, compares
   * them with the supplied evidence and diagnoses that exact snapshot.
   */
  async prepareRepairPreflight(
    scope: ThermalScope,
    evidence: ThermalRecoveryEvidenceBundle,
  ): Promise<ThermalRecoveryRepairPreflightReport> {
    if (!this.store.readEvidence) {
      throw new Error("thermalPersistenceEvidenceExportUnsupported");
    }
    const currentRecords: ThermalPersistenceRawEvidence = await this.store.readEvidence(scope);
    return createThermalRecoveryRepairPreflight({
      scope,
      evidence,
      currentRecords,
      inspectedAtUnixMs: this.options.now?.() ?? Date.now(),
    });
  }

  async executeControlledRepair(input: {
    readonly scope: ThermalScope;
    readonly evidence: ThermalRecoveryEvidenceBundle;
    readonly preflight: ThermalRecoveryRepairPreflightReport;
    readonly ownerId: string;
    readonly leaseTtlMs: number;
    readonly repairId: string;
  }): Promise<{
    readonly status: "committed" | "alreadyCommitted" | "leaseUnavailable" | "staleSource" | "rejected" | "unsupported" | "failed";
    readonly audit: ThermalRecoveryRepairAuditRecord | null;
    readonly failureCode: string | null;
    readonly leaseReleased: boolean;
  }> {
    const rejected = (status: "rejected" | "unsupported" | "failed", code: string) => ({
      status, audit: null, failureCode: code, leaseReleased: true,
    } as const);
    const repairAuthoritativeHead = this.store.repairAuthoritativeHead;
    if (!repairAuthoritativeHead || !this.store.readEvidence) {
      return rejected("unsupported", "thermalControlledRepairUnsupported");
    }
    if (!input.ownerId.trim() || !input.repairId.trim() || input.repairId.length > 256
        || !Number.isSafeInteger(input.leaseTtlMs) || input.leaseTtlMs < 1000) {
      return rejected("rejected", "thermalControlledRepairInvalidRequest");
    }
    if (input.preflight.status !== "ready" || !input.preflight.plan || !input.preflight.backup
        || !sameScope(input.scope, input.preflight.scope)
        || !sameScope(input.scope, input.preflight.plan.scope)
        || !sameScope(input.scope, input.evidence.scope)
        || input.preflight.plan.sourceDigestHex !== input.evidence.integrity.digestHex
        || input.preflight.plan.permittedNextAction !== "design-controlled-repair") {
      return rejected("rejected", "thermalControlledRepairPreflightMismatch");
    }
    if (!await verifyThermalRecoveryEvidence(input.evidence)
        || !await verifyThermalRecoveryEvidence(input.preflight.backup)
        || JSON.stringify(input.preflight.backup.records) !== JSON.stringify(input.evidence.records)
        || input.preflight.backup.integrity.digestHex !== input.preflight.plan.backupDigestHex) {
      return rejected("rejected", "thermalControlledRepairEvidenceInvalid");
    }
    if (input.preflight.diagnosticStatus !== "missingHead"
        && input.preflight.diagnosticStatus !== "authoritativeHeadMismatch") {
      return rejected("rejected", "thermalControlledRepairDiagnosticNotSupported");
    }
    const recovered = recoverThermalPersistence(
      input.evidence.records.checkpoint as ThermalPersistenceCheckpoint | null,
      input.evidence.records.journal as ThermalPersistenceJournalEntry[],
      input.scope,
    );
    if (recovered.ok === false) return rejected("rejected", "thermalControlledRepairRecoveryChainInvalid");
    const inspectExistingRepair = async (): Promise<{
      readonly status: "alreadyCommitted" | "rejected";
      readonly audit: ThermalRecoveryRepairAuditRecord | null;
      readonly failureCode: string | null;
      readonly leaseReleased: boolean;
    } | null> => {
      if (!this.store.listRepairAudits || !this.store.readRepairBackup) return null;
      const existingAudits = await this.store.listRepairAudits();
      const existingAudit = existingAudits.find(item => item.repairId === input.repairId) ?? null;
      const existingBackup = await this.store.readRepairBackup(input.repairId);
      if (!existingAudit) {
        return existingBackup
          ? { status: "rejected", audit: null, failureCode: "thermalControlledRepairOrphanBackupIdCollision", leaseReleased: true }
          : null;
      }
      const prior = input.evidence.records.head as (ThermalPersistenceHead & { lastSequence?: string }) | null;
      const priorMatches = existingAudit.priorHead === null ? prior === null
        : !!prior && existingAudit.priorHead.revision === prior.revision
          && existingAudit.priorHead.lastSequence === (prior.lastSequence ?? "0")
          && sameSnapshot(existingAudit.priorHead.snapshot, prior.snapshot);
      const intentMatches = existingAudit.outcome === "committed"
        && existingAudit.repairId === input.repairId
        && sameScope(existingAudit.scope, input.scope)
        && existingAudit.diagnosticStatus === input.preflight.diagnosticStatus
        && existingAudit.sourceDigestHex === input.evidence.integrity.digestHex
        && existingAudit.backupDigestHex === input.preflight.backup!.integrity.digestHex
        && priorMatches
        && existingAudit.restoredHead.revision === recovered.head.revision
        && existingAudit.restoredHead.lastSequence === recovered.lastSequence
        && sameSnapshot(existingAudit.restoredHead.snapshot, recovered.head.snapshot);
      const backupMatches = !!existingBackup
        && await verifyThermalRecoveryEvidence(existingBackup)
        && existingBackup.integrity.digestHex === existingAudit.backupDigestHex
        && existingAudit.sourceDigestHex === existingAudit.backupDigestHex
        && sameScope(existingBackup.scope, input.scope)
        && JSON.stringify(existingBackup.records) === JSON.stringify(input.evidence.records);
      if (!intentMatches || !backupMatches) {
        return {
          status: "rejected", audit: existingAudit,
          failureCode: "thermalControlledRepairRepairIdConflictOrIntegrityFailure",
          leaseReleased: true,
        };
      }
      const verification = await this.verifyRepairCommit(input.repairId);
      if (verification.status !== "verified") {
        return {
          status: "rejected", audit: existingAudit,
          failureCode: `thermalControlledRepairExistingCommitNotVerified:${verification.status}`,
          leaseReleased: true,
        };
      }
      return { status: "alreadyCommitted", audit: existingAudit, failureCode: null, leaseReleased: true };
    };
    try {
      const existing = await inspectExistingRepair();
      if (existing) return existing;
    } catch {
      return rejected("failed", "thermalControlledRepairExistingRecordInspectionFailed");
    }
    const diagnostic = inspectThermalRecovery(input.scope, {
      head: input.evidence.records.head as ThermalPersistenceHead | null,
      checkpoint: input.evidence.records.checkpoint as ThermalPersistenceCheckpoint | null,
      journal: input.evidence.records.journal as ThermalPersistenceJournalEntry[],
    }, this.options.now?.() ?? Date.now());
    if (diagnostic.status !== input.preflight.diagnosticStatus) {
      return rejected("rejected", "thermalControlledRepairDiagnosticChanged");
    }
    let lease: ThermalLeaseRecord | null;
    try {
      lease = await this.acquireLease(input.ownerId, input.leaseTtlMs);
    } catch {
      return rejected("unsupported", "thermalControlledRepairLeaseUnsupported");
    }
    if (!lease) return {
      status: "leaseUnavailable", audit: null,
      failureCode: "thermalControlledRepairLeaseUnavailable", leaseReleased: true,
    };
    const startedAtUnixMs = this.options.now?.() ?? Date.now();
    let audit: ThermalRecoveryRepairAuditRecord | null = null;
    let status: "committed" | "staleSource" | "rejected" | "failed" = "failed";
    let failureCode: string | null = "thermalControlledRepairFailed";
    let leaseReleased = false;
    try {
      const currentHead = input.evidence.records.head as (ThermalPersistenceHead & { lastSequence?: string }) | null;
      const restoredHead = recovered.head;
      const completedAtUnixMs = this.options.now?.() ?? Date.now();
      audit = {
        schemaVersion: 1,
        repairId: input.repairId,
        scope: { ...input.scope },
        startedAtUnixMs,
        completedAtUnixMs,
        diagnosticStatus: input.preflight.diagnosticStatus,
        sourceDigestHex: input.evidence.integrity.digestHex,
        backupDigestHex: input.preflight.backup.integrity.digestHex,
        priorHead: currentHead ? {
          revision: currentHead.revision,
          snapshot: currentHead.snapshot,
          lastSequence: currentHead.lastSequence ?? "0",
        } : null,
        restoredHead: {
          revision: restoredHead.revision,
          snapshot: restoredHead.snapshot,
          lastSequence: recovered.lastSequence,
        },
        leaseOwnerId: lease.ownerId,
        leaseGeneration: lease.generation,
        outcome: "committed",
      };
      const committed = await repairAuthoritativeHead.call(this.store, {
        scope: input.scope,
        expectedRecords: input.evidence.records,
        restoredHead,
        lastSequence: recovered.lastSequence,
        audit,
        backup: input.preflight.backup,
        leaseToken: { ownerId: lease.ownerId, generation: lease.generation },
      });
      if (committed) {
        status = "committed";
        failureCode = null;
      } else {
        status = "staleSource";
        failureCode = "thermalControlledRepairSourceChangedOrLeaseLost";
        audit = null;
      }
    } catch (error) {
      status = "failed";
      failureCode = error instanceof Error ? error.message.slice(0, 256) : "thermalControlledRepairFailed";
      audit = null;
    } finally {
      leaseReleased = await this.releaseLease().catch(() => false);
    }
    if (status === "failed" || status === "staleSource") {
      try {
        const existing = await inspectExistingRepair();
        if (existing) return existing;
      } catch {
        // Preserve the original execution result; verification can be retried separately.
      }
    }
    return { status, audit, failureCode, leaseReleased };
  }

  /**
   * Read-only post-commit verification. It independently reloads the durable
   * Head/checkpoint/journal, audit, backup and quarantine state. It never repairs.
   */
  async verifyRepairCommit(repairId: string): Promise<ThermalRepairCommitVerificationReport> {
    const verifiedAtUnixMs = this.options.now?.() ?? Date.now();
    const report = (
      status: ThermalRepairCommitVerificationStatus,
      scope: ThermalScope | null,
      audit: ThermalRecoveryRepairAuditRecord | null,
      failureCode: string | null,
      recoveredRevision: string | null = null,
      recoveredSequence: string | null = null,
    ): ThermalRepairCommitVerificationReport => ({
      repairId, status, verifiedAtUnixMs, scope, failureCode, audit,
      recoveredRevision, recoveredSequence,
    });
    try {
      if (!repairId.trim() || repairId.length > 256
          || !this.store.listRepairAudits || !this.store.readRepairBackup || !this.store.readEvidence) {
        return report("verificationFailed", null, null, "thermalRepairVerificationUnsupportedOrInvalidId");
      }
      const audits = await this.store.listRepairAudits();
      const audit = audits.find(item => item.repairId === repairId) ?? null;
      if (!audit) return report("auditMissing", null, null, "thermalRepairAuditMissing");
      const backup = await this.store.readRepairBackup(repairId);
      if (!backup) {
        return report("backupMissing", audit.scope, audit, "thermalRepairBackupMissing");
      }
      if (!await verifyThermalRecoveryEvidence(backup)
          || backup.integrity.digestHex !== audit.backupDigestHex) {
        return report("backupCorrupt", audit.scope, audit, "thermalRepairBackupIntegrityMismatch");
      }
      if (!sameScope(backup.scope, audit.scope)
          || audit.sourceDigestHex !== backup.integrity.digestHex
          || audit.backupDigestHex !== backup.integrity.digestHex) {
        return report("sourceEvidenceMismatch", audit.scope, audit, "thermalRepairSourceEvidenceDigestMismatch");
      }
      const backupHead = backup.records.head as (ThermalPersistenceHead & { lastSequence?: string }) | null;
      if (audit.priorHead === null ? backupHead !== null
          : !backupHead || backupHead.revision !== audit.priorHead.revision
            || backupHead.lastSequence !== audit.priorHead.lastSequence
            || !sameSnapshot(backupHead.snapshot, audit.priorHead.snapshot)) {
        return report("sourceEvidenceMismatch", audit.scope, audit, "thermalRepairPriorHeadDoesNotMatchBackup");
      }
      const current = await this.store.readEvidence(audit.scope);
      if (audit.scope.kind === "regional" && current.quarantine !== null) {
        return report("quarantineStillPresent", audit.scope, audit, "thermalRepairQuarantineStillPresent");
      }
      if (audit.scope.kind === "global" && current.quarantine !== null) {
        return report("sourceEvidenceMismatch", audit.scope, audit, "thermalRepairGlobalQuarantineUnexpected");
      }
      const checkpoint = current.checkpoint as ThermalPersistenceCheckpoint | null;
      const journal = current.journal as ThermalPersistenceJournalEntry[];
      const recovered = recoverThermalPersistence(checkpoint, journal, audit.scope);
      if (recovered.ok === false) {
        return report("recoveryChainInvalid", audit.scope, audit, `thermalRepairRecoveryChainInvalid:${recovered.error}`);
      }
      const head = current.head as (ThermalPersistenceHead & { lastSequence?: string }) | null;
      if (!head || !sameScope(head.scope, audit.scope)
          || head.revision !== audit.restoredHead.revision
          || !sameSnapshot(head.snapshot, audit.restoredHead.snapshot)
          || head.lastSequence !== audit.restoredHead.lastSequence
          || recovered.head.revision !== audit.restoredHead.revision
          || !sameSnapshot(recovered.head.snapshot, audit.restoredHead.snapshot)
          || recovered.lastSequence !== audit.restoredHead.lastSequence) {
        return report("repairedHeadMismatch", audit.scope, audit, "thermalRepairRestoredHeadMismatch",
          recovered.head.revision, recovered.lastSequence);
      }
      return report("verified", audit.scope, audit, null, recovered.head.revision, recovered.lastSequence);
    } catch (error) {
      return report("verificationFailed", null, null,
        error instanceof Error ? error.message.slice(0, 256) : "thermalRepairVerificationFailed");
    }
  }

  async listRepairAudits(scope?: ThermalScope): Promise<readonly ThermalRecoveryRepairAuditRecord[]> {
    if (!this.store.listRepairAudits) throw new Error("thermalRepairAuditUnsupported");
    return this.store.listRepairAudits(scope);
  }

  async readRepairBackup(repairId: string): Promise<ThermalRecoveryEvidenceBundle | null> {
    if (!this.store.readRepairBackup) throw new Error("thermalRepairBackupUnsupported");
    const backup = await this.store.readRepairBackup(repairId);
    if (backup && !await verifyThermalRecoveryEvidence(backup)) throw new Error("thermalRepairBackupIntegrityFailed");
    return backup;
  }

  /** Captures and durably archives original records before returning evidence to lifecycle policy. */
  async exportRecoveryEvidence(scope: ThermalScope): Promise<ThermalRecoveryEvidenceBundle> {
    if (!this.store.readEvidence) throw new Error("thermalPersistenceEvidenceExportUnsupported");
    if (!this.store.putRecoveryEvidence) throw new Error("thermalPersistenceEvidenceArchiveUnsupported");
    const records = await this.store.readEvidence(scope);
    const integrity = this.store.verifyDataIntegrity
      ? await this.store.verifyDataIntegrity(scope)
      : null;
    if (integrity) {
      const verifiedRecords = await this.store.readEvidence(scope);
      if (!sameEvidenceSnapshot(records, verifiedRecords)) {
        throw new Error("thermalPersistenceEvidenceSnapshotChangedDuringIntegrityScan");
      }
    }
    const diagnostic = integrity ? createEvidenceDiagnostic(scope, records, integrity) : undefined;
    const bundle = await createThermalRecoveryEvidence(
      scope, records, this.options.now?.() ?? Date.now(), diagnostic,
    );
    const cryptoApi = globalThis.crypto;
    const evidenceId = cryptoApi?.randomUUID?.()
      ?? (cryptoApi?.getRandomValues
        ? [...cryptoApi.getRandomValues(new Uint8Array(16))]
            .map(byte => byte.toString(16).padStart(2, "0")).join("")
        : null);
    if (!evidenceId) throw new Error("thermalPersistenceEvidenceIdUnavailable");
    try {
      const archived = await this.store.putRecoveryEvidence({
        evidenceId, scope: { ...scope }, capturedAtUnixMs: bundle.exportedAtUnixMs,
        digestHex: bundle.integrity.digestHex, bundle,
      }, records);
      if (!archived) throw new Error("thermalPersistenceEvidenceArchiveRejected");
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code : null;
      if (code === "evidenceSnapshotConflict") {
        throw new Error("thermalPersistenceEvidenceSnapshotConflict");
      }
      if (code === "evidenceIdConflict") {
        throw new Error("thermalPersistenceEvidenceIdConflict");
      }
      throw error;
    }
    return bundle;
  }

  /** Retrieves one archive entry after verifying its full SHA-256 payload. */
  async readRecoveryEvidence(evidenceId: string): Promise<ThermalRecoveryEvidenceBundle | null> {
    if (!this.store.readRecoveryEvidence) throw new Error("thermalPersistenceEvidenceArchiveUnsupported");
    const record = await this.store.readRecoveryEvidence(evidenceId);
    if (!record) return null;
    if (!sameScope(record.scope, record.bundle.scope)
        || record.digestHex !== record.bundle.integrity.digestHex
        || record.capturedAtUnixMs !== record.bundle.exportedAtUnixMs
        || !await verifyThermalRecoveryEvidence(record.bundle)) {
      throw new Error("thermalPersistenceEvidenceArchiveIntegrityFailed");
    }
    return record.bundle;
  }

  /** Lists archived evidence after verifying every returned payload. */
  async listRecoveryEvidence(scope?: ThermalScope): Promise<readonly {
    readonly evidenceId: string;
    readonly scope: ThermalScope;
    readonly capturedAtUnixMs: number;
    readonly digestHex: string;
  }[]> {
    if (!this.store.listRecoveryEvidence) throw new Error("thermalPersistenceEvidenceArchiveUnsupported");
    const records = await this.store.listRecoveryEvidence(scope);
    const summaries: Array<{ evidenceId: string; scope: ThermalScope; capturedAtUnixMs: number; digestHex: string }> = [];
    for (const record of records) {
      if (!sameScope(record.scope, record.bundle.scope)
          || record.digestHex !== record.bundle.integrity.digestHex
          || record.capturedAtUnixMs !== record.bundle.exportedAtUnixMs
          || !await verifyThermalRecoveryEvidence(record.bundle)) {
        throw new Error("thermalPersistenceEvidenceArchiveIntegrityFailed");
      }
      summaries.push({ evidenceId: record.evidenceId, scope: record.scope,
        capturedAtUnixMs: record.capturedAtUnixMs, digestHex: record.digestHex });
    }
    return summaries;
  }

  /** Applies bounded archive retention without pruning quarantined Regional evidence. */
  async pruneRecoveryEvidence(
    policy: ThermalRecoveryEvidenceRetentionPolicy,
  ): Promise<ThermalRecoveryEvidenceRetentionReport> {
    if (!this.store.pruneRecoveryEvidence) {
      throw new Error("thermalPersistenceEvidenceRetentionUnsupported");
    }
    return this.store.pruneRecoveryEvidence(policy);
  }

  async readRevision(scope: ThermalScope, opening: ThermalReservoirSnapshot): Promise<string | null> {
    try {
      const recovered = await this.loadRecovered(scope);
      return sameSnapshot(recovered.snapshot, opening) ? recovered.revision : null;
    } catch {
      return null;
    }
  }

  async compareAndCommit(input: {
    readonly scope: ThermalScope;
    readonly expectedRevision: string;
    readonly opening: ThermalReservoirSnapshot;
    readonly candidate: ThermalReservoirSnapshot;
    readonly batch: ThermalTransferBatch;
    readonly signal?: AbortSignal;
  }): Promise<boolean> {
    if (input.signal?.aborted) return false;
    if (this.leaseRequired && !this.leaseToken) return false;
    const transactionId = this.options.createTransactionId();
    if (!transactionId.trim()) throw new Error("thermalTransactionIdFactoryReturnedEmptyId");
    return this.store.commit({
      transactionId,
      scope: input.scope,
      expectedRevision: input.expectedRevision,
      opening: input.opening,
      candidate: input.candidate,
      batch: input.batch,
      ...(this.leaseToken ? { leaseToken: this.leaseToken } : {}),
      signal: input.signal,
    });
  }

  close(): void {
    const closeable = this.store as PlanetaryThermalPersistenceStore & { close?: () => void };
    closeable.close?.();
  }

  async createCheckpoint(scope: ThermalScope): Promise<boolean> {
    const recovered = await this.loadRecovered(scope);
    return this.store.checkpoint({
      scope,
      expectedRevision: recovered.revision,
      expectedSequence: recovered.lastSequence,
      createdAtUnixMs: this.options.now?.() ?? Date.now(),
    });
  }
}
