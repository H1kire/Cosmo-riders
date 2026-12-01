import type {
  PlanetaryThermalPersistenceStore,
  ThermalPersistenceCheckpoint,
  ThermalPersistenceCommit,
  ThermalPersistenceHead,
  ThermalPersistenceJournalEntry,
} from "./contracts/thermal-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";

interface StoredHead extends ThermalPersistenceHead {
  readonly scopeKey: string;
  readonly lastSequence: string;
}
interface StoredCheckpoint extends ThermalPersistenceCheckpoint {
  readonly scopeKey: string;
}
interface StoredJournalEntry extends ThermalPersistenceJournalEntry {
  readonly scopeKey: string;
}
interface StoredTransaction {
  readonly transactionId: string;
  readonly scopeKey: string;
  readonly sequence: string;
}

export interface ThermalIndexedDbOptions {
  readonly databaseName?: string;
  readonly databaseVersion?: number;
  readonly indexedDBFactory?: IDBFactory;
  readonly now?: () => number;
}

export class ThermalIndexedDbError extends Error {
  constructor(message: string, readonly code: "unavailable" | "openFailed" | "transactionFailed" | "invalidInput") {
    super(message);
    this.name = "ThermalIndexedDbError";
  }
}

const HEADS = "thermalHeads";
const CHECKPOINTS = "thermalCheckpoints";
const JOURNAL = "thermalJournal";
const TRANSACTIONS = "thermalTransactions";

function scopeKey(scope: ThermalScope): string {
  return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
}
function isDecimal(value: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(value);
}
function sameScope(a: ThermalScope, b: ThermalScope): boolean {
  return a.kind === b.kind && (a.kind === "global"
    || (b.kind === "regional" && a.regionId === b.regionId));
}
function sameSnapshot(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}
function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

/** Host-owned durable checkpoint/journal storage. Never pass this object to a Worker. */
export class PlanetaryThermalIndexedDbStore implements PlanetaryThermalPersistenceStore {
  private constructor(
    private readonly database: IDBDatabase,
    private readonly now: () => number,
  ) {}

  static async open(options: ThermalIndexedDbOptions = {}): Promise<PlanetaryThermalIndexedDbStore> {
    const factory = options.indexedDBFactory ?? globalThis.indexedDB;
    if (!factory) throw new ThermalIndexedDbError("IndexedDB is unavailable in this environment", "unavailable");
    const request = factory.open(options.databaseName ?? "cosmo-riders-planetary-thermal", options.databaseVersion ?? 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(HEADS)) db.createObjectStore(HEADS, { keyPath: "scopeKey" });
      if (!db.objectStoreNames.contains(CHECKPOINTS)) db.createObjectStore(CHECKPOINTS, { keyPath: "scopeKey" });
      if (!db.objectStoreNames.contains(JOURNAL)) {
        const store = db.createObjectStore(JOURNAL, { keyPath: ["scopeKey", "sequence"] });
        store.createIndex("byScope", "scopeKey", { unique: false });
      }
      if (!db.objectStoreNames.contains(TRANSACTIONS)) {
        db.createObjectStore(TRANSACTIONS, { keyPath: "transactionId" });
      }
    };
    let database: IDBDatabase;
    try {
      database = await requestValue(request);
    } catch (error) {
      throw new ThermalIndexedDbError(String(error), "openFailed");
    }
    database.onversionchange = () => database.close();
    return new PlanetaryThermalIndexedDbStore(database, options.now ?? Date.now);
  }

  async initialize(scope: ThermalScope, snapshot: ThermalPersistenceHead["snapshot"], revision = "0"): Promise<boolean> {
    if (!isDecimal(revision) || !sameScope(scope, snapshot.scope)
        || !/^\d+$/.test(snapshot.accountedAtGameMicros)) {
      throw new ThermalIndexedDbError("Invalid initial thermal state", "invalidInput");
    }
    const transaction = this.database.transaction([HEADS, CHECKPOINTS], "readwrite");
    const done = transactionDone(transaction);
    const heads = transaction.objectStore(HEADS);
    let created = false;
    const request = heads.get(scopeKey(scope));
    request.onsuccess = () => {
      if (request.result) {
        transaction.abort();
        return;
      }
      const key = scopeKey(scope);
      const checkpoint: StoredCheckpoint = {
        scope, scopeKey: key, revision, snapshot, checkpointSequence: "0", createdAtUnixMs: this.now(),
      };
      const head: StoredHead = { scope, scopeKey: key, revision, snapshot, lastSequence: "0" };
      heads.add(head);
      transaction.objectStore(CHECKPOINTS).add(checkpoint);
      created = true;
    };
    await done.catch(() => undefined);
    return created;
  }

  async load(scope: ThermalScope): Promise<{
    readonly head: ThermalPersistenceHead | null;
    readonly checkpoint: ThermalPersistenceCheckpoint | null;
    readonly journal: readonly ThermalPersistenceJournalEntry[];
  }> {
    const key = scopeKey(scope);
    const transaction = this.database.transaction([HEADS, CHECKPOINTS, JOURNAL], "readonly");
    const done = transactionDone(transaction);
    const [head, checkpoint, journal] = await Promise.all([
      requestValue(transaction.objectStore(HEADS).get(key)),
      requestValue(transaction.objectStore(CHECKPOINTS).get(key)),
      requestValue(transaction.objectStore(JOURNAL).index("byScope").getAll(key)),
    ]);
    await done;
    return {
      head: head ? { scope: head.scope, revision: head.revision, snapshot: head.snapshot } : null,
      checkpoint: checkpoint ? {
        scope: checkpoint.scope, revision: checkpoint.revision, snapshot: checkpoint.snapshot,
        checkpointSequence: checkpoint.checkpointSequence, createdAtUnixMs: checkpoint.createdAtUnixMs,
      } : null,
      journal: (journal as StoredJournalEntry[]).map(({ scopeKey: _key, ...entry }) => entry),
    };
  }

  async commit(input: ThermalPersistenceCommit): Promise<boolean> {
    const key = scopeKey(input.scope);
    if (!input.transactionId.trim() || !isDecimal(input.expectedRevision)
        || !sameScope(input.scope, input.opening.scope) || !sameScope(input.scope, input.candidate.scope)
        || !/^\d+$/.test(input.opening.accountedAtGameMicros)
        || !/^\d+$/.test(input.candidate.accountedAtGameMicros)
        || input.batch.intervalStartGameMicros !== input.opening.accountedAtGameMicros
        || input.batch.intervalEndGameMicros !== input.candidate.accountedAtGameMicros
        || BigInt(input.candidate.accountedAtGameMicros) < BigInt(input.opening.accountedAtGameMicros)) {
      throw new ThermalIndexedDbError("Invalid thermal commit input", "invalidInput");
    }
    if (input.signal?.aborted) return false;

    const transaction = this.database.transaction([HEADS, JOURNAL, TRANSACTIONS], "readwrite");
    const abortTransaction = () => { try { transaction.abort(); } catch { /* already completed */ } };
    input.signal?.addEventListener("abort", abortTransaction, { once: true });
    const done = transactionDone(transaction);
    const heads = transaction.objectStore(HEADS);
    const journal = transaction.objectStore(JOURNAL);
    const transactions = transaction.objectStore(TRANSACTIONS);
    let head: StoredHead | undefined;
    let duplicate: StoredTransaction | undefined;
    let headReady = false;
    let duplicateReady = false;
    let committed = false;
    let rejected = false;

    const finishReads = () => {
      if (!headReady || !duplicateReady) return;
      if (!head || duplicate || head.revision !== input.expectedRevision
          || !sameSnapshot(head.snapshot, input.opening) || !isDecimal(head.lastSequence)) {
        rejected = true;
        try { transaction.abort(); } catch { /* already completed */ }
        return;
      }
      const committedAtUnixMs = this.now();
      if (!Number.isSafeInteger(committedAtUnixMs) || committedAtUnixMs < 0) {
        try { transaction.abort(); } catch { /* already completed */ }
        return;
      }
      const sequence = (BigInt(head.lastSequence) + 1n).toString();
      const nextRevision = (BigInt(head.revision) + 1n).toString();
      const entry: StoredJournalEntry = {
        transactionId: input.transactionId, sequence, scope: input.scope, scopeKey: key,
        previousRevision: head.revision, nextRevision, batch: input.batch,
        snapshot: input.candidate, committedAtUnixMs,
      };
      journal.add(entry);
      transactions.add({ transactionId: input.transactionId, scopeKey: key, sequence } satisfies StoredTransaction);
      heads.put({
        scope: input.scope, scopeKey: key, revision: nextRevision,
        snapshot: input.candidate, lastSequence: sequence,
      } satisfies StoredHead);
      committed = true;
    };

    const headRequest = heads.get(key);
    const duplicateRequest = transactions.get(input.transactionId);
    headRequest.onsuccess = () => {
      head = headRequest.result as StoredHead | undefined;
      headReady = true;
      finishReads();
    };
    duplicateRequest.onsuccess = () => {
      duplicate = duplicateRequest.result as StoredTransaction | undefined;
      duplicateReady = true;
      finishReads();
    };

    try {
      await done;
      return committed;
    } catch (error) {
      if (input.signal?.aborted || rejected) return false;
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    } finally {
      input.signal?.removeEventListener("abort", abortTransaction);
    }
  }

  async checkpoint(input: {
    readonly scope: ThermalScope;
    readonly expectedRevision: string;
    readonly expectedSequence: string;
    readonly createdAtUnixMs: number;
  }): Promise<boolean> {
    const key = scopeKey(input.scope);
    if (!isDecimal(input.expectedRevision) || !isDecimal(input.expectedSequence)
        || !Number.isSafeInteger(input.createdAtUnixMs) || input.createdAtUnixMs < 0) {
      throw new ThermalIndexedDbError("Invalid checkpoint request", "invalidInput");
    }
    const transaction = this.database.transaction([HEADS, CHECKPOINTS, JOURNAL], "readwrite");
    const done = transactionDone(transaction);
    let checkpointed = false;
    let stale = false;
    const headRequest = transaction.objectStore(HEADS).get(key);
    headRequest.onsuccess = () => {
      const head = headRequest.result as StoredHead | undefined;
      if (!head || head.revision !== input.expectedRevision || head.lastSequence !== input.expectedSequence) {
        stale = true;
        transaction.abort();
        return;
      }
      transaction.objectStore(CHECKPOINTS).put({
        scope: head.scope, scopeKey: key, revision: head.revision, snapshot: head.snapshot,
        checkpointSequence: head.lastSequence, createdAtUnixMs: input.createdAtUnixMs,
      } satisfies StoredCheckpoint);
      const journal = transaction.objectStore(JOURNAL);
      const entriesRequest = journal.index("byScope").getAll(key);
      entriesRequest.onsuccess = () => {
        for (const entry of entriesRequest.result as StoredJournalEntry[]) {
          if (BigInt(entry.sequence) <= BigInt(head.lastSequence)) journal.delete([key, entry.sequence]);
        }
        checkpointed = true;
      };
    };
    try {
      await done;
      return checkpointed;
    } catch (error) {
      if (stale) return false;
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
  }

  close(): void {
    this.database.close();
  }
}
