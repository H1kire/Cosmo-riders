import type { PlanetaryEventCursor } from "./contracts/deterministic-event-scheduler";
import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";
import type { ThermalLeaseRecord, ThermalLeaseStatus, ThermalLeaseToken, ThermalQuarantineRecord, ThermalPersistenceRawEvidence, ThermalPersistenceHead, ThermalPersistenceCheckpoint, ThermalPersistenceJournalEntry } from "./contracts/thermal-persistence";
import type { PlanetaryThermalPersistenceStore } from "./contracts/thermal-persistence";
import { PlanetaryThermalIndexedDbStore, type ThermalIndexedDbOptions } from "./thermal-indexeddb-store";
import { recoverThermalPersistence } from "./thermal-recovery";
import { inspectThermalRecovery, type ThermalRecoveryDiagnosticReport } from "./thermal-recovery-diagnostics";
import { createThermalRecoveryEvidence, type ThermalRecoveryEvidenceBundle } from "./thermal-recovery-evidence";
import { createThermalRecoveryRepairPreflight, type ThermalRecoveryRepairPreflightReport } from "./thermal-recovery-repair-preflight";
import type { PlanetaryThermalPersistence } from "./thermal-runtime";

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

function sameSnapshot(a: ThermalReservoirSnapshot, b: ThermalReservoirSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

  /** Exports original persisted records as a sealed, immutable forensic evidence bundle. */
  async exportRecoveryEvidence(scope: ThermalScope): Promise<ThermalRecoveryEvidenceBundle> {
    if (!this.store.readEvidence) throw new Error("thermalPersistenceEvidenceExportUnsupported");
    const records = await this.store.readEvidence(scope);
    return createThermalRecoveryEvidence(scope, records, this.options.now?.() ?? Date.now());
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
