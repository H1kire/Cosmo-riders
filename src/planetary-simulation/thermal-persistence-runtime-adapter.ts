import type { PlanetaryEventCursor } from "./contracts/deterministic-event-scheduler";
import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";
import type { ThermalLeaseRecord, ThermalLeaseStatus, ThermalLeaseToken, ThermalQuarantineRecord } from "./contracts/thermal-persistence";
import type { PlanetaryThermalPersistenceStore } from "./contracts/thermal-persistence";
import { PlanetaryThermalIndexedDbStore, type ThermalIndexedDbOptions } from "./thermal-indexeddb-store";
import { recoverThermalPersistence } from "./thermal-recovery";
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
    const candidate = this.store as PlanetaryThermalPersistenceStore & {
      listQuarantines?: () => Promise<readonly ThermalQuarantineRecord[]>;
    };
    if (!candidate.listQuarantines) throw new Error("thermalPersistenceQuarantineUnsupported");
    return candidate.listQuarantines();
  }

  async putQuarantine(record: ThermalQuarantineRecord): Promise<ThermalQuarantineRecord> {
    if (this.leaseRequired && !this.leaseToken) throw new Error("thermalPersistenceLeaseRequired");
    const candidate = this.store as PlanetaryThermalPersistenceStore & {
      putQuarantine?: (record: ThermalQuarantineRecord, token: ThermalLeaseToken) => Promise<ThermalQuarantineRecord>;
    };
    if (!candidate.putQuarantine || !this.leaseToken) throw new Error("thermalPersistenceQuarantineUnsupported");
    return candidate.putQuarantine(record, this.leaseToken);
  }

  async clearQuarantine(expected: ThermalQuarantineRecord): Promise<boolean> {
    if (this.leaseRequired && !this.leaseToken) throw new Error("thermalPersistenceLeaseRequired");
    const candidate = this.store as PlanetaryThermalPersistenceStore & {
      clearQuarantine?: (expected: ThermalQuarantineRecord, token: ThermalLeaseToken) => Promise<boolean>;
    };
    if (!candidate.clearQuarantine || !this.leaseToken) throw new Error("thermalPersistenceQuarantineUnsupported");
    return candidate.clearQuarantine(expected, this.leaseToken);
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
