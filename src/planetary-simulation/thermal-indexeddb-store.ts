import type { PlanetaryEventCursor } from "./contracts/deterministic-event-scheduler";
import type {
  PlanetaryThermalPersistenceStore,
  ThermalPersistenceCheckpoint,
  ThermalPersistenceCommit,
  ThermalPersistenceHead,
  ThermalPersistenceJournalEntry,
  ThermalLeaseRecord,
  ThermalLeaseStatus,
  ThermalLeaseToken,
  ThermalQuarantineRecord,
  ThermalPersistenceRawEvidence,
  ThermalRecoveryRepairAuditRecord,
  ThermalRecoveryEvidenceArchiveRecord,
  ThermalRecoveryEvidenceRetentionPolicy,
  ThermalRecoveryEvidenceRetentionReport,
} from "./contracts/thermal-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";
import { verifyThermalRecoveryEvidence, type ThermalRecoveryEvidenceBundle } from "./thermal-recovery-evidence";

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
interface StoredQuarantine extends ThermalQuarantineRecord {
  readonly scopeKey: string;
}
interface StoredLease {
  readonly key: "planet";
  readonly ownerId: string;
  readonly generation: string;
  readonly expiresAtUnixMs: number;
  readonly heartbeatAtUnixMs: number;
}

export type ThermalIndexedDbFaultPoint =
  | "commit.afterJournalWrite"
  | "commit.afterTransactionIdentityWrite"
  | "commit.afterHeadWrite"
  | "checkpoint.afterCheckpointWrite"
  | "checkpoint.afterFirstJournalDelete"
  | "repair.afterBackupWrite"
  | "repair.afterHeadWrite"
  | "repair.afterAuditWrite"
  | "repair.afterQuarantineDelete"
  | "evidence.afterArchiveWrite"
  | "retention.afterFirstDelete"
  | "migration.beforeLedgerWrite";

export interface ThermalIndexedDbOptions {
  readonly databaseName?: string;
  readonly databaseVersion?: number;
  readonly indexedDBFactory?: IDBFactory;
  readonly now?: () => number;
  /** Opt-in deterministic fault seam for atomicity tests; omit in production. Return true to abort at this point. */
  readonly faultInjector?: (point: ThermalIndexedDbFaultPoint, transaction: IDBTransaction) => boolean;
}

export class ThermalIndexedDbError extends Error {
  constructor(message: string, readonly code: "unavailable" | "openFailed" | "transactionFailed" | "invalidInput" | "incompatibleSchema" | "migrationAborted" | "evidenceSnapshotConflict" | "evidenceIdConflict") {
    super(message);
    this.name = "ThermalIndexedDbError";
  }
}

const HEADS = "thermalHeads";
const CHECKPOINTS = "thermalCheckpoints";
const JOURNAL = "thermalJournal";
const TRANSACTIONS = "thermalTransactions";
const LEASES = "thermalLeases";
const QUARANTINES = "thermalQuarantines";
const REPAIR_AUDITS = "thermalRepairAudits";
const REPAIR_BACKUPS = "thermalRepairBackups";
const RECOVERY_EVIDENCE = "thermalRecoveryEvidence";
const SCHEMA_METADATA = "thermalSchemaMetadata";

/** Current durable IndexedDB layout version. Bump only with a tested upgrade path. */
export const THERMAL_INDEXEDDB_SCHEMA_VERSION = 7;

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
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isThermalScope(value: unknown): value is ThermalScope {
  if (!isPlainRecord(value)) return false;
  if (value.kind === "global") return true;
  return value.kind === "regional" && Number.isSafeInteger(value.regionId)
    && (value.regionId as number) >= 0;
}
function isStoredRecoveryEvidenceRecord(
  value: unknown,
): value is ThermalRecoveryEvidenceArchiveRecord & { readonly scopeKey: string } {
  if (!isPlainRecord(value) || typeof value.evidenceId !== "string"
      || !value.evidenceId.trim() || value.evidenceId.length > 256
      || !isThermalScope(value.scope) || typeof value.scopeKey !== "string"
      || !Number.isSafeInteger(value.capturedAtUnixMs) || (value.capturedAtUnixMs as number) < 0
      || typeof value.digestHex !== "string" || !/^[a-f0-9]{64}$/.test(value.digestHex)
      || !isPlainRecord(value.bundle)) return false;
  const bundle = value.bundle;
  return bundle.format === "cosmo-riders-thermal-recovery-evidence"
    && bundle.schemaVersion === 1
    && isThermalScope(bundle.scope)
    && Number.isSafeInteger(bundle.exportedAtUnixMs)
    && bundle.exportedAtUnixMs === value.capturedAtUnixMs
    && isPlainRecord(bundle.integrity)
    && bundle.integrity.algorithm === "SHA-256"
    && bundle.integrity.digestHex === value.digestHex;
}
function isStoredQuarantineRecord(value: unknown): value is StoredQuarantine {
  return isPlainRecord(value)
    && value.schemaVersion === 1
    && isThermalScope(value.scope)
    && value.scope.kind === "regional"
    && typeof value.reason === "string"
    && !!value.reason.trim()
    && value.reason.length <= 2048
    && Number.isSafeInteger(value.detectedAtUnixMs)
    && (value.detectedAtUnixMs as number) >= 0
    && value.scopeKey === scopeKey(value.scope);
}

function sameSnapshot(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function canonicalEvidenceValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return "[" + value.map(canonicalEvidenceValue).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key =>
    JSON.stringify(key) + ":" + canonicalEvidenceValue(record[key])).join(",") + "}";
}
function sameEvidenceRecords(a: ThermalPersistenceRawEvidence, b: ThermalPersistenceRawEvidence): boolean {
  return canonicalEvidenceValue(a) === canonicalEvidenceValue(b);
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

const REQUIRED_STORE_LAYOUT: ReadonlyArray<{
  readonly name: string;
  readonly keyPath: string | readonly string[];
  readonly indexes?: ReadonlyArray<{ readonly name: string; readonly keyPath: string; readonly unique: boolean }>;
}> = [
  { name: HEADS, keyPath: "scopeKey" },
  { name: CHECKPOINTS, keyPath: "scopeKey" },
  { name: JOURNAL, keyPath: ["scopeKey", "sequence"], indexes: [{ name: "byScope", keyPath: "scopeKey", unique: false }] },
  { name: TRANSACTIONS, keyPath: "transactionId" },
  { name: LEASES, keyPath: "key" },
  { name: QUARANTINES, keyPath: "scopeKey" },
  { name: REPAIR_AUDITS, keyPath: "repairId" },
  { name: REPAIR_BACKUPS, keyPath: "repairId" },
  { name: RECOVERY_EVIDENCE, keyPath: "evidenceId", indexes: [{ name: "byScope", keyPath: "scopeKey", unique: false }] },
  { name: SCHEMA_METADATA, keyPath: "key" },
];

function sameKeyPath(actual: string | string[] | null, expected: string | readonly string[]): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

/** Verify the physical IndexedDB layout after an upgrade or a normal reopen. */
function verifyThermalDatabaseLayout(database: IDBDatabase): void {
  for (const required of REQUIRED_STORE_LAYOUT) {
    if (!database.objectStoreNames.contains(required.name)) {
      throw new ThermalIndexedDbError(`Thermal database is missing object store: ${required.name}`, "incompatibleSchema");
    }
  }
  const transaction = database.transaction(REQUIRED_STORE_LAYOUT.map(store => store.name), "readonly");
  for (const required of REQUIRED_STORE_LAYOUT) {
    const store = transaction.objectStore(required.name);
    if (!sameKeyPath(store.keyPath, required.keyPath)) {
      transaction.abort();
      throw new ThermalIndexedDbError(`Thermal object store has an incompatible key path: ${required.name}`, "incompatibleSchema");
    }
    for (const index of required.indexes ?? []) {
      if (!store.indexNames.contains(index.name)) {
        transaction.abort();
        throw new ThermalIndexedDbError(`Thermal object store is missing index: ${required.name}.${index.name}`, "incompatibleSchema");
      }
      const actual = store.index(index.name);
      if (!sameKeyPath(actual.keyPath, index.keyPath) || actual.unique !== index.unique) {
        transaction.abort();
        throw new ThermalIndexedDbError(`Thermal object store index is incompatible: ${required.name}.${index.name}`, "incompatibleSchema");
      }
    }
  }
}

export type ThermalIndexedDbIntegrityCategory =
  | "record-shape"
  | "referential-integrity"
  | "sequence-integrity"
  | "snapshot-integrity";

export interface ThermalIndexedDbIntegrityDiagnostic {
  readonly code: string;
  readonly category: ThermalIndexedDbIntegrityCategory;
  readonly severity: "error";
  readonly recoveryHint: string;
}

export interface ThermalIndexedDbIntegrityReport {
  readonly valid: boolean;
  readonly scopesExamined: number;
  readonly headsExamined: number;
  readonly checkpointsExamined: number;
  readonly journalEntriesExamined: number;
  readonly transactionIdentitiesExamined: number;
  readonly issues: readonly string[];
  readonly diagnostics: readonly ThermalIndexedDbIntegrityDiagnostic[];
}

function classifyIntegrityIssue(issue: string): ThermalIndexedDbIntegrityDiagnostic {
  const code = issue.split(":", 1)[0] ?? issue;
  const category: ThermalIndexedDbIntegrityCategory =
    /invalid-|duplicate-/.test(code) ? "record-shape"
      : /identity|missing-authoritative-pair/.test(code) ? "referential-integrity"
        : /sequence|revision|checkpoint-head-order/.test(code) ? "sequence-integrity"
          : "snapshot-integrity";
  const recoveryHint = category === "referential-integrity"
    ? "Preserve the raw evidence and inspect linked records before any repair."
    : category === "sequence-integrity"
      ? "Compare checkpoint sequence, journal chain and head revision; do not skip missing entries."
      : category === "record-shape"
        ? "Quarantine the affected scope and retain the malformed record for diagnosis."
        : "Compare the stored snapshots and their scope/time metadata before recovery.";
  return { code, category, severity: "error", recoveryHint };
}

function isStoredSnapshot(value: unknown, scope: ThermalScope): boolean {
  return isPlainRecord(value) && isThermalScope(value.scope)
    && sameScope(value.scope, scope)
    && typeof value.accountedAtGameMicros === "string"
    && isDecimal(value.accountedAtGameMicros)
    && Array.isArray(value.reservoirs);
}

/** Host-owned durable checkpoint/journal storage. Never pass this object to a Worker. */
export class PlanetaryThermalIndexedDbStore implements PlanetaryThermalPersistenceStore {
  private constructor(
    private readonly database: IDBDatabase,
    private readonly now: () => number,
    private readonly faultInjector?: ThermalIndexedDbOptions["faultInjector"],
  ) {}

  private injectFault(point: ThermalIndexedDbFaultPoint, transaction: IDBTransaction): boolean {
    if (!this.faultInjector?.(point, transaction)) return false;
    try { transaction.abort(); } catch { /* transaction may already be inactive */ }
    return true;
  }

  static async open(options: ThermalIndexedDbOptions = {}): Promise<PlanetaryThermalIndexedDbStore> {
    const factory = options.indexedDBFactory ?? globalThis.indexedDB;
    if (!factory) throw new ThermalIndexedDbError("IndexedDB is unavailable in this environment", "unavailable");
    if (options.databaseVersion !== undefined
        && options.databaseVersion !== THERMAL_INDEXEDDB_SCHEMA_VERSION) {
      throw new ThermalIndexedDbError("Requested thermal schema version is not supported", "invalidInput");
    }
    const request = factory.open(options.databaseName ?? "cosmo-riders-planetary-thermal", THERMAL_INDEXEDDB_SCHEMA_VERSION);
    request.onupgradeneeded = event => {
      const db = request.result;
      if (!db.objectStoreNames.contains(HEADS)) db.createObjectStore(HEADS, { keyPath: "scopeKey" });
      if (!db.objectStoreNames.contains(CHECKPOINTS)) db.createObjectStore(CHECKPOINTS, { keyPath: "scopeKey" });
      const journalStore = db.objectStoreNames.contains(JOURNAL)
        ? request.transaction!.objectStore(JOURNAL)
        : db.createObjectStore(JOURNAL, { keyPath: ["scopeKey", "sequence"] });
      if (!journalStore.indexNames.contains("byScope")) {
        journalStore.createIndex("byScope", "scopeKey", { unique: false });
      }
      if (!db.objectStoreNames.contains(TRANSACTIONS)) {
        db.createObjectStore(TRANSACTIONS, { keyPath: "transactionId" });
      }
      if (!db.objectStoreNames.contains(LEASES)) db.createObjectStore(LEASES, { keyPath: "key" });
      if (!db.objectStoreNames.contains(QUARANTINES)) db.createObjectStore(QUARANTINES, { keyPath: "scopeKey" });
      if (!db.objectStoreNames.contains(REPAIR_AUDITS)) db.createObjectStore(REPAIR_AUDITS, { keyPath: "repairId" });
      if (!db.objectStoreNames.contains(REPAIR_BACKUPS)) db.createObjectStore(REPAIR_BACKUPS, { keyPath: "repairId" });
      const evidenceStore = db.objectStoreNames.contains(RECOVERY_EVIDENCE)
        ? request.transaction!.objectStore(RECOVERY_EVIDENCE)
        : db.createObjectStore(RECOVERY_EVIDENCE, { keyPath: "evidenceId" });
      if (!evidenceStore.indexNames.contains("byScope")) {
        evidenceStore.createIndex("byScope", "scopeKey", { unique: false });
      }
      if (!db.objectStoreNames.contains(SCHEMA_METADATA)) {
        db.createObjectStore(SCHEMA_METADATA, { keyPath: "key" });
      }
      const transaction = request.transaction;
      if (!transaction) throw new Error("thermalSchemaUpgradeTransactionUnavailable");
      if (options.faultInjector?.("migration.beforeLedgerWrite", transaction)) {
        try { transaction.abort(); } catch { /* upgrade transaction may already be inactive */ }
        return;
      }
      transaction.objectStore(SCHEMA_METADATA).put({
        key: "current",
        schemaVersion: event.newVersion ?? db.version,
        upgradedAtUnixMs: (options.now ?? Date.now)(),
        previousVersion: event.oldVersion,
      });
    };
    let database: IDBDatabase;
    try {
      database = await requestValue(request);
    } catch (error) {
      const errorName = error instanceof DOMException ? error.name : "";
      const isVersionMismatch = errorName === "VersionError";
      const isUpgradeAbort = errorName === "AbortError";
      throw new ThermalIndexedDbError(
        isVersionMismatch
          ? "Stored thermal database schema is newer than this runtime"
          : isUpgradeAbort ? "Thermal schema upgrade was aborted; the previous database version remains intact" : String(error),
        isVersionMismatch ? "incompatibleSchema" : isUpgradeAbort ? "migrationAborted" : "openFailed",
      );
    }
    database.onversionchange = () => database.close();
    try {
      if (database.version !== THERMAL_INDEXEDDB_SCHEMA_VERSION
          || !database.objectStoreNames.contains(SCHEMA_METADATA)) {
        throw new ThermalIndexedDbError("Thermal database layout is incompatible with this runtime", "incompatibleSchema");
      }
      verifyThermalDatabaseLayout(database);
      const metadataTransaction = database.transaction([SCHEMA_METADATA], "readonly");
      const metadataDone = transactionDone(metadataTransaction);
      const metadata = await requestValue(metadataTransaction.objectStore(SCHEMA_METADATA).get("current")) as unknown;
      await metadataDone;
      if (!isPlainRecord(metadata)
          || metadata.key !== "current"
          || metadata.schemaVersion !== database.version
          || !Number.isSafeInteger(metadata.upgradedAtUnixMs)
          || (metadata.upgradedAtUnixMs as number) < 0
          || !(metadata.previousVersion === null
            || (Number.isSafeInteger(metadata.previousVersion)
              && (metadata.previousVersion as number) >= 0
              && (metadata.previousVersion as number) < database.version))) {
        throw new ThermalIndexedDbError("Thermal database migration ledger is missing or corrupt", "incompatibleSchema");
      }
    } catch (error) {
      database.close();
      if (error instanceof ThermalIndexedDbError) throw error;
      throw new ThermalIndexedDbError(String(error), "incompatibleSchema");
    }
    return new PlanetaryThermalIndexedDbStore(database, options.now ?? Date.now, options.faultInjector);
  }

  async getLeaseStatus(ownerId: string): Promise<ThermalLeaseStatus> {
    if (!ownerId.trim()) throw new ThermalIndexedDbError("Invalid lease observer", "invalidInput");
    const transaction = this.database.transaction([LEASES], "readonly");
    const done = transactionDone(transaction);
    const stored = await requestValue(transaction.objectStore(LEASES).get("planet")) as StoredLease | undefined;
    await done;
    if (!stored) return { state: "free", lease: null };
    const lease: ThermalLeaseRecord = {
      ownerId: stored.ownerId,
      generation: stored.generation,
      heartbeatAtUnixMs: stored.heartbeatAtUnixMs,
      expiresAtUnixMs: stored.expiresAtUnixMs,
    };
    if (lease.expiresAtUnixMs <= this.now()) return { state: "expired", lease };
    return lease.ownerId === ownerId
      ? { state: "ownedByThisTab", lease }
      : { state: "ownedByAnotherTab", lease };
  }

  async acquireLease(ownerId: string, ttlMs: number): Promise<import("./contracts/thermal-persistence").ThermalLeaseRecord | null> {
    if (!ownerId.trim() || !Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new ThermalIndexedDbError("Invalid lease request", "invalidInput");
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0 || now + ttlMs > Number.MAX_SAFE_INTEGER) throw new ThermalIndexedDbError("Invalid lease clock", "invalidInput");
    const tx = this.database.transaction([LEASES], "readwrite");
    const done = transactionDone(tx);
    const store = tx.objectStore(LEASES);
    let result: import("./contracts/thermal-persistence").ThermalLeaseRecord | null = null;
    const request = store.get("planet");
    request.onsuccess = () => {
      const current = request.result as StoredLease | undefined;
      if (current && current.expiresAtUnixMs > now && current.ownerId !== ownerId) { tx.abort(); return; }
      const generation = current
        ? (current.ownerId === ownerId && current.expiresAtUnixMs > now ? current.generation : (BigInt(current.generation) + 1n).toString())
        : "1";
      result = { ownerId, generation, heartbeatAtUnixMs: now, expiresAtUnixMs: now + ttlMs };
      store.put({ key: "planet", ...result } satisfies StoredLease);
    };
    try { await done; return result; } catch { return null; }
  }

  async renewLease(token: import("./contracts/thermal-persistence").ThermalLeaseToken, ttlMs: number): Promise<import("./contracts/thermal-persistence").ThermalLeaseRecord | null> {
    if (!token.ownerId.trim() || !isDecimal(token.generation) || !Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new ThermalIndexedDbError("Invalid lease renewal", "invalidInput");
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0 || now + ttlMs > Number.MAX_SAFE_INTEGER) throw new ThermalIndexedDbError("Invalid lease clock", "invalidInput");
    const tx = this.database.transaction([LEASES], "readwrite");
    const done = transactionDone(tx);
    const store = tx.objectStore(LEASES);
    let result: import("./contracts/thermal-persistence").ThermalLeaseRecord | null = null;
    const request = store.get("planet");
    request.onsuccess = () => {
      const current = request.result as StoredLease | undefined;
      if (!current || current.ownerId !== token.ownerId || current.generation !== token.generation || current.expiresAtUnixMs <= now) { tx.abort(); return; }
      result = { ownerId: token.ownerId, generation: token.generation, heartbeatAtUnixMs: now, expiresAtUnixMs: now + ttlMs };
      store.put({ key: "planet", ...result } satisfies StoredLease);
    };
    try { await done; return result; } catch { return null; }
  }

  async releaseLease(token: import("./contracts/thermal-persistence").ThermalLeaseToken): Promise<boolean> {
    const tx = this.database.transaction([LEASES], "readwrite");
    const done = transactionDone(tx);
    let released = false;
    const store = tx.objectStore(LEASES);
    const request = store.get("planet");
    request.onsuccess = () => {
      const current = request.result as StoredLease | undefined;
      if (!current || current.ownerId !== token.ownerId || current.generation !== token.generation) { tx.abort(); return; }
      store.put({ ...current, expiresAtUnixMs: this.now() } satisfies StoredLease);
      released = true;
    };
    try { await done; return released; } catch { return false; }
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
        scope, scopeKey: key, revision, snapshot, checkpointSequence: "0", createdAtUnixMs: this.now(), appliedEventIds: [], eventCursors: [],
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
        appliedEventIds: checkpoint.appliedEventIds ?? [],
        eventCursors: checkpoint.eventCursors ?? [],
      } : null,
      journal: (journal as StoredJournalEntry[]).map(({ scopeKey: _key, ...entry }) => entry),
    };
  }

  /**
   * Audits cross-store persistence invariants without mutating or repairing records.
   * Callers can quarantine a scope using the returned diagnostics.
   */
  async verifyDataIntegrity(scope?: ThermalScope): Promise<ThermalIndexedDbIntegrityReport> {
    const stores = [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS];
    const transaction = this.database.transaction(stores, "readonly");
    const done = transactionDone(transaction);
    const [heads, checkpoints, journal, identities] = await Promise.all([
      requestValue(transaction.objectStore(HEADS).getAll()) as Promise<StoredHead[]>,
      requestValue(transaction.objectStore(CHECKPOINTS).getAll()) as Promise<StoredCheckpoint[]>,
      requestValue(transaction.objectStore(JOURNAL).getAll()) as Promise<StoredJournalEntry[]>,
      requestValue(transaction.objectStore(TRANSACTIONS).getAll()) as Promise<StoredTransaction[]>,
    ]);
    await done;

    // Scope-filter every store, including transaction identities, before building
    // diagnostics so a Regional export cannot inherit another scope's failures.
    const requestedScopeKey = scope ? scopeKey(scope) : null;
    const scopedHeads = requestedScopeKey === null ? heads : heads.filter(record => record?.scopeKey === requestedScopeKey);
    const scopedCheckpoints = requestedScopeKey === null ? checkpoints : checkpoints.filter(record => record?.scopeKey === requestedScopeKey);
    const scopedJournal = requestedScopeKey === null ? journal : journal.filter(record => record?.scopeKey === requestedScopeKey);
    const scopedIdentities = requestedScopeKey === null ? identities : identities.filter(record => record?.scopeKey === requestedScopeKey);

    const issues: string[] = [];
    const headByScope = new Map<string, StoredHead>();
    const checkpointByScope = new Map<string, StoredCheckpoint>();
    const journalByScope = new Map<string, StoredJournalEntry[]>();
    const identityById = new Map<string, StoredTransaction>();
    const scopes = new Set<string>();

    for (const head of scopedHeads) {
      if (!isPlainRecord(head) || !isThermalScope(head.scope)
          || typeof head.scopeKey !== "string" || head.scopeKey !== scopeKey(head.scope)
          || !isDecimal(head.revision) || !isDecimal(head.lastSequence)
          || !isStoredSnapshot(head.snapshot, head.scope)) {
        issues.push("invalid-head-record");
        continue;
      }
      if (headByScope.has(head.scopeKey)) issues.push(`duplicate-head:${head.scopeKey}`);
      headByScope.set(head.scopeKey, head);
      scopes.add(head.scopeKey);
    }

    for (const checkpoint of scopedCheckpoints) {
      if (!isPlainRecord(checkpoint) || !isThermalScope(checkpoint.scope)
          || typeof checkpoint.scopeKey !== "string" || checkpoint.scopeKey !== scopeKey(checkpoint.scope)
          || !isDecimal(checkpoint.revision) || !isDecimal(checkpoint.checkpointSequence)
          || !Number.isSafeInteger(checkpoint.createdAtUnixMs) || checkpoint.createdAtUnixMs < 0
          || !isStoredSnapshot(checkpoint.snapshot, checkpoint.scope)
          || (checkpoint.appliedEventIds !== undefined && (!Array.isArray(checkpoint.appliedEventIds)
            || checkpoint.appliedEventIds.some(id => typeof id !== "string" || !id.trim())))
          || (checkpoint.eventCursors !== undefined && !Array.isArray(checkpoint.eventCursors))) {
        issues.push("invalid-checkpoint-record");
        continue;
      }
      if (checkpointByScope.has(checkpoint.scopeKey)) issues.push(`duplicate-checkpoint:${checkpoint.scopeKey}`);
      checkpointByScope.set(checkpoint.scopeKey, checkpoint);
      scopes.add(checkpoint.scopeKey);
    }

    for (const entry of scopedJournal) {
      if (!isPlainRecord(entry) || !isThermalScope(entry.scope)
          || typeof entry.scopeKey !== "string" || entry.scopeKey !== scopeKey(entry.scope)
          || typeof entry.transactionId !== "string" || !entry.transactionId.trim()
          || !isDecimal(entry.sequence) || !isDecimal(entry.previousRevision)
          || !isDecimal(entry.nextRevision)
          || BigInt(entry.nextRevision) !== BigInt(entry.previousRevision) + 1n
          || !isStoredSnapshot(entry.snapshot, entry.scope)
          || !isPlainRecord(entry.batch)
          || typeof entry.batch.intervalStartGameMicros !== "string"
          || typeof entry.batch.intervalEndGameMicros !== "string"
          || !isDecimal(entry.batch.intervalStartGameMicros)
          || !isDecimal(entry.batch.intervalEndGameMicros)
          || entry.batch.intervalEndGameMicros !== entry.snapshot.accountedAtGameMicros
          || !Number.isSafeInteger(entry.committedAtUnixMs) || entry.committedAtUnixMs < 0) {
        issues.push("invalid-journal-record");
        continue;
      }
      const bucket = journalByScope.get(entry.scopeKey) ?? [];
      bucket.push(entry);
      journalByScope.set(entry.scopeKey, bucket);
      scopes.add(entry.scopeKey);
    }

    for (const identity of scopedIdentities) {
      if (!isPlainRecord(identity) || typeof identity.transactionId !== "string"
          || !identity.transactionId.trim() || typeof identity.scopeKey !== "string"
          || !isDecimal(identity.sequence)) {
        issues.push("invalid-transaction-identity");
        continue;
      }
      if (identityById.has(identity.transactionId)) issues.push(`duplicate-transaction-id:${identity.transactionId}`);
      identityById.set(identity.transactionId, identity);
    }

    // A transaction identity may outlive its journal entry only after checkpoint
    // compaction has durably covered that sequence. Future/orphan reservations are corruption.
    const journalIdentityKeys = new Set<string>();
    for (const [key, entries] of journalByScope) {
      for (const entry of entries) journalIdentityKeys.add(`${key}:${entry.sequence}:${entry.transactionId}`);
    }
    for (const identity of scopedIdentities) {
      if (!isPlainRecord(identity) || typeof identity.transactionId !== "string"
          || typeof identity.scopeKey !== "string" || !isDecimal(identity.sequence)) continue;
      const compoundKey = `${identity.scopeKey}:${identity.sequence}:${identity.transactionId}`;
      if (journalIdentityKeys.has(compoundKey)) continue;
      const checkpoint = checkpointByScope.get(identity.scopeKey);
      if (!checkpoint || BigInt(identity.sequence) > BigInt(checkpoint.checkpointSequence)) {
        issues.push(`orphan-transaction-identity:${identity.transactionId}`);
      }
    }

    for (const [key, entries] of journalByScope) {
      entries.sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : 0);
      const seenSequences = new Set<string>();
      const seenTransactions = new Set<string>();
      for (const entry of entries) {
        if (seenSequences.has(entry.sequence)) issues.push(`duplicate-journal-sequence:${key}:${entry.sequence}`);
        seenSequences.add(entry.sequence);
        if (seenTransactions.has(entry.transactionId)) issues.push(`duplicate-journal-transaction:${entry.transactionId}`);
        seenTransactions.add(entry.transactionId);
        const identity = identityById.get(entry.transactionId);
        if (!identity || identity.scopeKey !== key || identity.sequence !== entry.sequence) {
          issues.push(`journal-identity-mismatch:${entry.transactionId}`);
        }
      }
    }

    for (const key of scopes) {
      const head = headByScope.get(key);
      const checkpoint = checkpointByScope.get(key);
      const entries = journalByScope.get(key) ?? [];
      if (!head || !checkpoint) {
        issues.push(`missing-authoritative-pair:${key}`);
        continue;
      }
      if (head.scopeKey !== checkpoint.scopeKey
          || BigInt(checkpoint.checkpointSequence) > BigInt(head.lastSequence)
          || BigInt(checkpoint.revision) > BigInt(head.revision)) {
        issues.push(`checkpoint-head-order-mismatch:${key}`);
        continue;
      }
      if (BigInt(checkpoint.checkpointSequence) === BigInt(head.lastSequence)) {
        if (checkpoint.revision !== head.revision || !sameSnapshot(checkpoint.snapshot, head.snapshot)
            || entries.some(entry => BigInt(entry.sequence) <= BigInt(head.lastSequence))) {
          issues.push(`checkpoint-head-content-mismatch:${key}`);
        }
        continue;
      }
      let expectedSequence = BigInt(checkpoint.checkpointSequence) + 1n;
      let expectedRevision = BigInt(checkpoint.revision);
      let expectedSnapshot: unknown = checkpoint.snapshot;
      for (const entry of entries.filter(item => BigInt(item.sequence) > BigInt(checkpoint.checkpointSequence))) {
        if (BigInt(entry.sequence) !== expectedSequence
            || BigInt(entry.previousRevision) !== expectedRevision
            || BigInt(entry.nextRevision) !== expectedRevision + 1n) {
          issues.push(`journal-chain-gap:${key}:${entry.sequence}`);
          break;
        }
        expectedSequence += 1n;
        expectedRevision += 1n;
        expectedSnapshot = entry.snapshot;
      }
      if (expectedSequence - 1n !== BigInt(head.lastSequence)
          || expectedRevision !== BigInt(head.revision)
          || !sameSnapshot(expectedSnapshot, head.snapshot)) {
        issues.push(`head-journal-chain-mismatch:${key}`);
      }
      if (entries.some(entry => BigInt(entry.sequence) <= BigInt(checkpoint.checkpointSequence))) {
        issues.push(`journal-before-checkpoint:${key}`);
      }
    }

    return {
      valid: issues.length === 0,
      scopesExamined: scopes.size,
      headsExamined: scopedHeads.length,
      checkpointsExamined: scopedCheckpoints.length,
      journalEntriesExamined: scopedJournal.length,
      transactionIdentitiesExamined: scopedIdentities.length,
      issues,
      diagnostics: issues.map(classifyIntegrityIssue),
    };
  }

  /** Returns untouched structured-clone records using one readonly IndexedDB transaction. */
  async readEvidence(scope: ThermalScope): Promise<ThermalPersistenceRawEvidence> {
    const key = scopeKey(scope);
    const stores = scope.kind === "regional"
      ? [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS, QUARANTINES]
      : [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS];
    const transaction = this.database.transaction(stores, "readonly");
    const done = transactionDone(transaction);
    const headRequest = transaction.objectStore(HEADS).get(key);
    const checkpointRequest = transaction.objectStore(CHECKPOINTS).get(key);
    const journalRequest = transaction.objectStore(JOURNAL).index("byScope").getAll(key);
    const identityRequest = transaction.objectStore(TRANSACTIONS).getAll();
    const quarantineRequest = scope.kind === "regional"
      ? transaction.objectStore(QUARANTINES).get(key)
      : null;
    const [head, checkpoint, journal, identities, quarantine] = await Promise.all([
      requestValue(headRequest),
      requestValue(checkpointRequest),
      requestValue(journalRequest),
      requestValue(identityRequest),
      quarantineRequest ? requestValue(quarantineRequest) : Promise.resolve(null),
    ]);
    await done;
    return {
      head: head ?? null,
      checkpoint: checkpoint ?? null,
      journal: journal ?? [],
      quarantine: quarantine ?? null,
      transactionIdentities: (identities as StoredTransaction[]).filter(identity => identity.scopeKey === key),
    };
  }

  async commit(input: ThermalPersistenceCommit): Promise<boolean> {
    const key = scopeKey(input.scope);
    const sourceEventIds = input.batch.sourceEventIds ?? [];
    const nextEventCursors = input.batch.nextEventCursors ?? [];
    if (nextEventCursors.some(cursor => !cursor.eventTypeId.trim() || !isDecimal(cursor.nextBucketIndex))
        || new Set(nextEventCursors.map(cursor => cursor.eventTypeId)).size !== nextEventCursors.length) {
      throw new ThermalIndexedDbError("Invalid event cursor list", "invalidInput");
    }
    if (sourceEventIds.some(id => !id.trim()
        || !input.batch.events.some(event => event.eventId.startsWith(`${id}:`)))
        || new Set(sourceEventIds).size !== sourceEventIds.length) {
      throw new ThermalIndexedDbError("Invalid source event identity list", "invalidInput");
    }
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

    const transaction = this.database.transaction(input.leaseToken ? [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS, LEASES] : [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS], "readwrite");
    const abortTransaction = () => { try { transaction.abort(); } catch { /* already completed */ } };
    input.signal?.addEventListener("abort", abortTransaction, { once: true });
    const done = transactionDone(transaction);
    const heads = transaction.objectStore(HEADS);
    const journal = transaction.objectStore(JOURNAL);
    const checkpoints = transaction.objectStore(CHECKPOINTS);
    const transactions = transaction.objectStore(TRANSACTIONS);
    let head: StoredHead | undefined;
    let duplicate: StoredTransaction | undefined;
    let headReady = false;
    let duplicateReady = false;
    let checkpointReady = false;
    let journalReady = false;
    let leaseReady = !input.leaseToken;
    let leaseValid = !input.leaseToken;
    let checkpoint: StoredCheckpoint | undefined;
    let priorJournal: StoredJournalEntry[] = [];
    let committed = false;
    let rejected = false;

    const finishReads = () => {
      if (!headReady || !duplicateReady || !checkpointReady || !journalReady || !leaseReady) return;
      if (!leaseValid) { rejected = true; try { transaction.abort(); } catch { /* already completed */ } return; }
      if (!head || !checkpoint || duplicate || head.revision !== input.expectedRevision
          || !sameSnapshot(head.snapshot, input.opening) || !isDecimal(head.lastSequence)) {
        rejected = true;
        try { transaction.abort(); } catch { /* already completed */ }
        return;
      }
      const knownEventIds = new Set(checkpoint?.appliedEventIds ?? []);
      for (const prior of priorJournal) {
        for (const id of prior.appliedEventIds ?? prior.batch.sourceEventIds ?? []) {
          if (knownEventIds.has(id)) {
            rejected = true;
            try { transaction.abort(); } catch { /* already completed */ }
            return;
          }
          knownEventIds.add(id);
        }
      }
      if (sourceEventIds.some(id => knownEventIds.has(id))) {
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
        snapshot: input.candidate, committedAtUnixMs, appliedEventIds: sourceEventIds,
      };
      journal.add(entry);
      if (this.injectFault("commit.afterJournalWrite", transaction)) return;
      transactions.add({ transactionId: input.transactionId, scopeKey: key, sequence } satisfies StoredTransaction);
      if (this.injectFault("commit.afterTransactionIdentityWrite", transaction)) return;
      heads.put({
        scope: input.scope, scopeKey: key, revision: nextRevision,
        snapshot: input.candidate, lastSequence: sequence,
      } satisfies StoredHead);
      if (this.injectFault("commit.afterHeadWrite", transaction)) return;
      committed = true;
    };

    const headRequest = heads.get(key);
    const duplicateRequest = transactions.get(input.transactionId);
    const checkpointRequest = checkpoints.get(key);
    const journalRequest = journal.index("byScope").getAll(key);
    if (input.leaseToken) {
      const leaseRequest = transaction.objectStore(LEASES).get("planet");
      leaseRequest.onsuccess = () => {
        const lease = leaseRequest.result as StoredLease | undefined;
        leaseValid = !!lease && lease.ownerId === input.leaseToken!.ownerId
          && lease.generation === input.leaseToken!.generation && lease.expiresAtUnixMs > this.now();
        leaseReady = true; finishReads();
      };
    }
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
    checkpointRequest.onsuccess = () => {
      checkpoint = checkpointRequest.result as StoredCheckpoint | undefined;
      checkpointReady = true;
      finishReads();
    };
    journalRequest.onsuccess = () => {
      priorJournal = journalRequest.result as StoredJournalEntry[];
      journalReady = true;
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
      const journal = transaction.objectStore(JOURNAL);
      const entriesRequest = journal.index("byScope").getAll(key);
      entriesRequest.onsuccess = () => {
        const existingCheckpoint = transaction.objectStore(CHECKPOINTS).get(key);
        existingCheckpoint.onsuccess = () => {
          const previous = existingCheckpoint.result as StoredCheckpoint | undefined;
          const appliedIds = new Set(previous?.appliedEventIds ?? []);
          let eventCursors: readonly PlanetaryEventCursor[] = previous?.eventCursors ?? [];
          const coveredEntries = (entriesRequest.result as StoredJournalEntry[])
            .filter(entry => BigInt(entry.sequence) <= BigInt(head.lastSequence))
            .sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : 0);
          for (const entry of coveredEntries) {
            if (entry.batch.nextEventCursors !== undefined) eventCursors = entry.batch.nextEventCursors;
            for (const id of entry.appliedEventIds ?? entry.batch.sourceEventIds ?? []) {
              if (appliedIds.has(id)) {
                stale = true;
                transaction.abort();
                return;
              }
              appliedIds.add(id);
            }
          }
          transaction.objectStore(CHECKPOINTS).put({
            scope: head.scope, scopeKey: key, revision: head.revision, snapshot: head.snapshot,
            checkpointSequence: head.lastSequence, createdAtUnixMs: input.createdAtUnixMs,
            appliedEventIds: [...appliedIds].sort(), eventCursors,
          } satisfies StoredCheckpoint);
          if (this.injectFault("checkpoint.afterCheckpointWrite", transaction)) return;
          let injectedAfterDelete = false;
          for (const entry of entriesRequest.result as StoredJournalEntry[]) {
            if (BigInt(entry.sequence) <= BigInt(head.lastSequence)) {
              journal.delete([key, entry.sequence]);
              if (!injectedAfterDelete) {
                injectedAfterDelete = true;
                if (this.injectFault("checkpoint.afterFirstJournalDelete", transaction)) return;
              }
            }
          }
          checkpointed = true;
        };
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


  async listQuarantines(): Promise<readonly ThermalQuarantineRecord[]> {
    const transaction = this.database.transaction([QUARANTINES], "readonly");
    const done = transactionDone(transaction);
    const stored = await requestValue(transaction.objectStore(QUARANTINES).getAll()) as StoredQuarantine[];
    await done;
    const records = stored.map(item => {
      if (!isStoredQuarantineRecord(item)) {
        throw new ThermalIndexedDbError("Invalid durable quarantine metadata", "invalidInput");
      }
      return {
        schemaVersion: 1 as const,
        scope: { kind: "regional" as const, regionId: item.scope.regionId },
        reason: item.reason,
        detectedAtUnixMs: item.detectedAtUnixMs,
      };
    });
    return records.sort((a, b) => a.scope.regionId - b.scope.regionId);
  }

  async putQuarantine(record: ThermalQuarantineRecord, token: ThermalLeaseToken): Promise<ThermalQuarantineRecord> {
    if (!record || record.schemaVersion !== 1 || record.scope?.kind !== "regional"
        || !Number.isSafeInteger(record.scope.regionId) || record.scope.regionId < 0
        || typeof record.reason !== "string" || !record.reason.trim() || record.reason.length > 2048
        || !Number.isSafeInteger(record.detectedAtUnixMs) || record.detectedAtUnixMs < 0
        || !token.ownerId.trim() || !isDecimal(token.generation)) {
      throw new ThermalIndexedDbError("Invalid quarantine metadata", "invalidInput");
    }
    const key = scopeKey(record.scope);
    const transaction = this.database.transaction([QUARANTINES, LEASES], "readwrite");
    const done = transactionDone(transaction);
    const leaseRequest = transaction.objectStore(LEASES).get("planet");
    let written = false;
    leaseRequest.onsuccess = () => {
      const lease = leaseRequest.result as StoredLease | undefined;
      if (!lease || lease.ownerId !== token.ownerId || lease.generation !== token.generation
          || lease.expiresAtUnixMs <= this.now()) {
        try { transaction.abort(); } catch { /* already inactive */ }
        return;
      }
      transaction.objectStore(QUARANTINES).put({
        ...record,
        scope: { kind: "regional", regionId: record.scope.regionId },
        scopeKey: key,
      } satisfies StoredQuarantine);
      written = true;
    };
    try {
      await done;
      if (!written) throw new ThermalIndexedDbError("Quarantine write was not accepted", "transactionFailed");
      return record;
    } catch (error) {
      if (error instanceof ThermalIndexedDbError) throw error;
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
  }

  /** Compare-and-delete only the matching metadata revision; checkpoint and journal are never touched. */
  async clearQuarantine(expected: ThermalQuarantineRecord, token: ThermalLeaseToken): Promise<boolean> {
    if (!expected || expected.schemaVersion !== 1 || expected.scope?.kind !== "regional"
        || !Number.isSafeInteger(expected.scope.regionId) || expected.scope.regionId < 0
        || typeof expected.reason !== "string" || !expected.reason.trim() || expected.reason.length > 2048
        || !Number.isSafeInteger(expected.detectedAtUnixMs) || expected.detectedAtUnixMs < 0
        || !token?.ownerId.trim() || !isDecimal(token.generation)) {
      throw new ThermalIndexedDbError("Invalid quarantine clear request", "invalidInput");
    }
    const key = scopeKey(expected.scope);
    const transaction = this.database.transaction([QUARANTINES, LEASES], "readwrite");
    const done = transactionDone(transaction);
    const leaseRequest = transaction.objectStore(LEASES).get("planet");
    let cleared = false;
    leaseRequest.onsuccess = () => {
      const lease = leaseRequest.result as StoredLease | undefined;
      if (!lease || lease.ownerId !== token.ownerId || lease.generation !== token.generation
          || lease.expiresAtUnixMs <= this.now()) {
        try { transaction.abort(); } catch { /* already inactive */ }
        return;
      }
      const quarantineStore = transaction.objectStore(QUARANTINES);
      const recordRequest = quarantineStore.get(key);
      recordRequest.onsuccess = () => {
        const current = recordRequest.result as StoredQuarantine | undefined;
        if (!current || current.schemaVersion !== expected.schemaVersion
            || current.reason !== expected.reason
            || current.detectedAtUnixMs !== expected.detectedAtUnixMs
            || current.scopeKey !== key) return;
        quarantineStore.delete(key);
        cleared = true;
      };
    };
    try {
      await done;
      return cleared;
    } catch (error) {
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
  }

  /**
   * Restores only the authoritative Head from a validated checkpoint+journal
   * chain. Snapshot comparison, Head write, durable backup, audit and Regional
   * quarantine removal share one lease-fenced IndexedDB transaction.
   */
  async repairAuthoritativeHead(input: {
    readonly scope: ThermalScope;
    readonly expectedRecords: ThermalPersistenceRawEvidence;
    readonly restoredHead: ThermalPersistenceHead;
    readonly lastSequence: string;
    readonly audit: ThermalRecoveryRepairAuditRecord;
    readonly backup: ThermalRecoveryEvidenceBundle;
    readonly leaseToken: ThermalLeaseToken;
  }): Promise<boolean> {
    const key = scopeKey(input.scope);
    if (!input.audit?.repairId?.trim() || input.audit.repairId.length > 256
        || !sameScope(input.scope, input.restoredHead.scope)
        || !sameScope(input.scope, input.restoredHead.snapshot.scope)
        || !isDecimal(input.lastSequence) || !isDecimal(input.restoredHead.revision)
        || !input.leaseToken?.ownerId.trim() || !isDecimal(input.leaseToken.generation)
        || !sameScope(input.scope, input.audit.scope)
        || input.audit.outcome !== "committed"
        || !/^[a-f0-9]{64}$/.test(input.audit.sourceDigestHex)
        || !/^[a-f0-9]{64}$/.test(input.audit.backupDigestHex)
        || input.backup.integrity?.digestHex !== input.audit.backupDigestHex
        || !Number.isSafeInteger(input.audit.startedAtUnixMs) || input.audit.startedAtUnixMs < 0
        || !Number.isSafeInteger(input.audit.completedAtUnixMs) || input.audit.completedAtUnixMs < input.audit.startedAtUnixMs
        || JSON.stringify(input.backup.records) !== JSON.stringify(input.expectedRecords)
        || input.audit.restoredHead.revision !== input.restoredHead.revision
        || input.audit.restoredHead.lastSequence !== input.lastSequence
        || !sameScope(input.scope, input.backup.scope)) {
      throw new ThermalIndexedDbError("Invalid controlled repair request", "invalidInput");
    }
    const stores = input.scope.kind === "regional"
      ? [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS, LEASES, QUARANTINES, REPAIR_AUDITS, REPAIR_BACKUPS]
      : [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS, LEASES, REPAIR_AUDITS, REPAIR_BACKUPS];
    const transaction = this.database.transaction(stores, "readwrite");
    const done = transactionDone(transaction);
    const requests: IDBRequest<unknown>[] = [
      transaction.objectStore(HEADS).get(key),
      transaction.objectStore(CHECKPOINTS).get(key),
      transaction.objectStore(JOURNAL).index("byScope").getAll(key),
      transaction.objectStore(TRANSACTIONS).getAll(),
      transaction.objectStore(LEASES).get("planet"),
      transaction.objectStore(REPAIR_AUDITS).get(input.audit.repairId),
      transaction.objectStore(REPAIR_BACKUPS).get(input.audit.repairId),
    ];
    if (input.scope.kind === "regional") requests.push(transaction.objectStore(QUARANTINES).get(key));
    let completed = false;
    let rejected = false;
    let ready = 0;
    const values: unknown[] = [];
    const finish = () => {
      if (ready !== requests.length) return;
      const [head, checkpoint, journal, identities, lease, existingAudit, existingBackup, quarantine] = values as [
        StoredHead | undefined, StoredCheckpoint | undefined, StoredJournalEntry[], StoredTransaction[],
        StoredLease | undefined, unknown, unknown, StoredQuarantine | undefined,
      ];
      const currentRecords: ThermalPersistenceRawEvidence = {
        head: head ?? null, checkpoint: checkpoint ?? null, journal: journal ?? [],
        quarantine: input.scope.kind === "regional" ? quarantine ?? null : null,
        transactionIdentities: identities.filter(identity => identity.scopeKey === key),
      };
      const leaseValid = !!lease && lease.ownerId === input.leaseToken.ownerId
        && lease.generation === input.leaseToken.generation && lease.expiresAtUnixMs > this.now();
      if (!leaseValid || existingAudit || existingBackup
          || !sameSnapshot(currentRecords, input.expectedRecords)
          || (input.scope.kind === "regional" && !quarantine)) {
        rejected = true;
        try { transaction.abort(); } catch { /* already inactive */ }
        return;
      }
      transaction.objectStore(REPAIR_BACKUPS).add({ repairId: input.audit.repairId, bundle: input.backup });
      if (this.injectFault("repair.afterBackupWrite", transaction)) return;
      transaction.objectStore(HEADS).put({
        scope: input.scope, scopeKey: key, revision: input.restoredHead.revision,
        snapshot: input.restoredHead.snapshot, lastSequence: input.lastSequence,
      } satisfies StoredHead);
      if (this.injectFault("repair.afterHeadWrite", transaction)) return;
      transaction.objectStore(REPAIR_AUDITS).add({ ...input.audit, scopeKey: key });
      if (this.injectFault("repair.afterAuditWrite", transaction)) return;
      if (input.scope.kind === "regional") {
        transaction.objectStore(QUARANTINES).delete(key);
        if (this.injectFault("repair.afterQuarantineDelete", transaction)) return;
      }
      completed = true;
    };
    requests.forEach((request, index) => {
      request.onsuccess = () => { values[index] = request.result; ready++; finish(); };
      request.onerror = () => { rejected = true; try { transaction.abort(); } catch { /* inactive */ } };
    });
    try {
      await done;
      return completed;
    } catch (error) {
      if (rejected) return false;
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
  }

  async listRepairAudits(scope?: ThermalScope): Promise<readonly ThermalRecoveryRepairAuditRecord[]> {
    const transaction = this.database.transaction([REPAIR_AUDITS], "readonly");
    const done = transactionDone(transaction);
    const stored = await requestValue(transaction.objectStore(REPAIR_AUDITS).getAll()) as Array<ThermalRecoveryRepairAuditRecord & { scopeKey: string }>;
    await done;
    return stored
      .filter(record => !scope || sameScope(record.scope, scope))
      .map(({ scopeKey: _scopeKey, ...record }) => record)
      .sort((a, b) => a.completedAtUnixMs - b.completedAtUnixMs || a.repairId.localeCompare(b.repairId));
  }

  async readRepairBackup(repairId: string): Promise<ThermalRecoveryEvidenceBundle | null> {
    if (!repairId.trim()) throw new ThermalIndexedDbError("Invalid repair id", "invalidInput");
    const transaction = this.database.transaction([REPAIR_BACKUPS], "readonly");
    const done = transactionDone(transaction);
    const record = await requestValue(transaction.objectStore(REPAIR_BACKUPS).get(repairId)) as { bundle?: ThermalRecoveryEvidenceBundle } | undefined;
    await done;
    return record?.bundle ?? null;
  }


  /** Adds one immutable forensic bundle only if its captured source records are still current. */
  async putRecoveryEvidence(
    record: ThermalRecoveryEvidenceArchiveRecord,
    expectedRecords?: ThermalPersistenceRawEvidence,
  ): Promise<boolean> {
    if (!record || typeof record.evidenceId !== "string" || !record.evidenceId.trim()
        || record.evidenceId.length > 256
        || !record.scope || !sameScope(record.scope, record.bundle?.scope)
        || !Number.isSafeInteger(record.capturedAtUnixMs) || record.capturedAtUnixMs < 0
        || record.capturedAtUnixMs !== record.bundle.exportedAtUnixMs
        || !/^[a-f0-9]{64}$/.test(record.digestHex)
        || record.digestHex !== record.bundle.integrity?.digestHex
        || !await verifyThermalRecoveryEvidence(record.bundle)) {
      throw new ThermalIndexedDbError("Invalid recovery evidence archive record", "invalidInput");
    }
    const key = scopeKey(record.scope);
    const sourceStores = expectedRecords
      ? (record.scope.kind === "regional"
        ? [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS, QUARANTINES]
        : [HEADS, CHECKPOINTS, JOURNAL, TRANSACTIONS])
      : [];
    const transaction = this.database.transaction([...sourceStores, RECOVERY_EVIDENCE], "readwrite");
    const done = transactionDone(transaction);
    const archiveStore = transaction.objectStore(RECOVERY_EVIDENCE);
    let accepted = false;
    let snapshotConflict = false;
    let remaining = expectedRecords ? (record.scope.kind === "regional" ? 6 : 5) : 1;
    let existingRecord: (ThermalRecoveryEvidenceArchiveRecord & { scopeKey: string }) | undefined;
    let head: StoredHead | null = null;
    let checkpoint: StoredCheckpoint | null = null;
    let journal: StoredJournalEntry[] = [];
    let identities: StoredTransaction[] = [];
    let quarantine: StoredQuarantine | null = null;

    const finishRequest = () => {
      remaining--;
      if (remaining !== 0) return;
      if (expectedRecords) {
        const current: ThermalPersistenceRawEvidence = {
          head,
          checkpoint,
          journal,
          quarantine,
          transactionIdentities: identities.filter(identity => identity.scopeKey === key),
        };
        if (!sameEvidenceRecords(current, expectedRecords)) {
          snapshotConflict = true;
          try { transaction.abort(); } catch { /* transaction may already be inactive */ }
          return;
        }
      }
      if (existingRecord) {
        accepted = existingRecord.scopeKey === key
          && existingRecord.digestHex === record.digestHex
          && existingRecord.capturedAtUnixMs === record.capturedAtUnixMs
          && existingRecord.bundle?.integrity?.digestHex === record.bundle.integrity.digestHex;
        if (!accepted) {
          snapshotConflict = false;
          try { transaction.abort(); } catch { /* transaction may already be inactive */ }
        }
        return;
      }
      archiveStore.add({ ...record, scope: { ...record.scope }, scopeKey: key });
      if (this.injectFault("evidence.afterArchiveWrite", transaction)) return;
      accepted = true;
    };

    const archiveRequest = archiveStore.get(record.evidenceId);
    archiveRequest.onsuccess = () => {
      existingRecord = archiveRequest.result as (ThermalRecoveryEvidenceArchiveRecord & { scopeKey: string }) | undefined;
      finishRequest();
    };
    if (expectedRecords) {
      const headRequest = transaction.objectStore(HEADS).get(key);
      headRequest.onsuccess = () => { head = headRequest.result ?? null; finishRequest(); };
      const checkpointRequest = transaction.objectStore(CHECKPOINTS).get(key);
      checkpointRequest.onsuccess = () => { checkpoint = checkpointRequest.result ?? null; finishRequest(); };
      const journalRequest = transaction.objectStore(JOURNAL).index("byScope").getAll(key);
      journalRequest.onsuccess = () => { journal = journalRequest.result ?? []; finishRequest(); };
      const identityRequest = transaction.objectStore(TRANSACTIONS).getAll();
      identityRequest.onsuccess = () => { identities = identityRequest.result ?? []; finishRequest(); };
      if (record.scope.kind === "regional") {
        const quarantineRequest = transaction.objectStore(QUARANTINES).get(key);
        quarantineRequest.onsuccess = () => { quarantine = quarantineRequest.result ?? null; finishRequest(); };
      }
    }
    try {
      await done;
      return accepted;
    } catch (error) {
      if (snapshotConflict) throw new ThermalIndexedDbError("Evidence source snapshot changed before archive commit", "evidenceSnapshotConflict");
      if (existingRecord) throw new ThermalIndexedDbError("Evidence id already belongs to a different archive payload", "evidenceIdConflict");
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
  }

  /** Reads one durable archive entry without exposing IndexedDB storage metadata. */
  async readRecoveryEvidence(evidenceId: string): Promise<ThermalRecoveryEvidenceArchiveRecord | null> {
    if (!evidenceId.trim() || evidenceId.length > 256) {
      throw new ThermalIndexedDbError("Invalid recovery evidence id", "invalidInput");
    }
    const transaction = this.database.transaction([RECOVERY_EVIDENCE], "readonly");
    const done = transactionDone(transaction);
    const stored = await requestValue(transaction.objectStore(RECOVERY_EVIDENCE).get(evidenceId)) as unknown;
    await done;
    if (stored === undefined) return null;
    if (!isStoredRecoveryEvidenceRecord(stored)) {
      throw new ThermalIndexedDbError("Corrupt recovery evidence archive metadata", "invalidInput");
    }
    const { scopeKey: storedKey, ...record } = stored;
    if (record.evidenceId !== evidenceId || !sameScope(record.scope, record.bundle.scope)
        || storedKey !== scopeKey(record.scope)
        || record.digestHex !== record.bundle.integrity.digestHex
        || record.capturedAtUnixMs !== record.bundle.exportedAtUnixMs
        || !await verifyThermalRecoveryEvidence(record.bundle)) {
      throw new ThermalIndexedDbError("Corrupt recovery evidence archive metadata", "invalidInput");
    }
    return record;
  }

  /** Lists durable archive entries by scope; callers verify every bundle before use. */
  async listRecoveryEvidence(scope?: ThermalScope): Promise<readonly ThermalRecoveryEvidenceArchiveRecord[]> {
    const transaction = this.database.transaction([RECOVERY_EVIDENCE], "readonly");
    const done = transactionDone(transaction);
    const objectStore = transaction.objectStore(RECOVERY_EVIDENCE);
    const request = scope ? objectStore.index("byScope").getAll(scopeKey(scope)) : objectStore.getAll();
    const stored = await requestValue(request) as unknown;
    await done;
    if (!Array.isArray(stored)) {
      throw new ThermalIndexedDbError("Corrupt recovery evidence archive metadata", "invalidInput");
    }
    const records: ThermalRecoveryEvidenceArchiveRecord[] = [];
    for (const value of stored as unknown[]) {
      if (!isStoredRecoveryEvidenceRecord(value)) {
        throw new ThermalIndexedDbError("Corrupt recovery evidence archive metadata", "invalidInput");
      }
      const { scopeKey: storedKey, ...record } = value;
      if (!sameScope(record.scope, record.bundle.scope) || storedKey !== scopeKey(record.scope)
          || record.digestHex !== record.bundle.integrity.digestHex
          || record.capturedAtUnixMs !== record.bundle.exportedAtUnixMs
          || !await verifyThermalRecoveryEvidence(record.bundle)) {
        throw new ThermalIndexedDbError("Corrupt recovery evidence archive metadata", "invalidInput");
      }
      records.push(record);
    }
    return records.sort((left, right) => left.capturedAtUnixMs - right.capturedAtUnixMs
      || left.evidenceId.localeCompare(right.evidenceId));
  }

  /**
   * Prunes only fully verified, expired archive entries. Every Regional scope
   * with a durable quarantine is pinned in full; each other scope keeps its
   * newest minRetainedPerScope entries. Deletion is bounded and transactional.
   */
  async pruneRecoveryEvidence(
    policy: ThermalRecoveryEvidenceRetentionPolicy,
  ): Promise<ThermalRecoveryEvidenceRetentionReport> {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)
        || !Number.isSafeInteger(policy.maxEntries) || policy.maxEntries < 1
        || !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 1
        || !Number.isSafeInteger(policy.minRetainedPerScope) || policy.minRetainedPerScope < 1
        || policy.minRetainedPerScope > 1000
        || !Number.isSafeInteger(policy.olderThanUnixMs) || policy.olderThanUnixMs < 0
        || !Number.isSafeInteger(policy.maxDeletesPerRun) || policy.maxDeletesPerRun < 1
        || policy.maxDeletesPerRun > 1000) {
      throw new ThermalIndexedDbError("Invalid recovery evidence retention policy", "invalidInput");
    }

    // Verify every bundle before opening the destructive transaction.
    const verified = await this.listRecoveryEvidence();
    const transaction = this.database.transaction([RECOVERY_EVIDENCE, QUARANTINES], "readwrite");
    const done = transactionDone(transaction);
    const archiveStore = transaction.objectStore(RECOVERY_EVIDENCE);
    const abortRetention = async (
      message: string,
      code: "transactionFailed" | "invalidInput",
    ): Promise<never> => {
      try { transaction.abort(); } catch { /* transaction may already be inactive */ }
      await done.catch(() => undefined);
      throw new ThermalIndexedDbError(message, code);
    };
    let storedValue: unknown;
    let quarantineValue: unknown;
    try {
      [storedValue, quarantineValue] = await Promise.all([
        requestValue(archiveStore.getAll()),
        requestValue(transaction.objectStore(QUARANTINES).getAll()),
      ]);
    } catch (error) {
      await done.catch(() => undefined);
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
    if (!Array.isArray(storedValue) || !Array.isArray(quarantineValue)) {
      await abortRetention("Corrupt recovery evidence retention metadata", "invalidInput");
    }
    const stored = storedValue as unknown[];
    const verifiedById = new Map(verified.map(record => [record.evidenceId, record]));
    if (stored.length !== verified.length) {
      await abortRetention("Recovery evidence archive changed during retention preflight", "transactionFailed");
    }

    const entries: Array<ThermalRecoveryEvidenceArchiveRecord & { scopeKey: string; estimatedBytes: number }> = [];
    for (const value of stored) {
      if (!isStoredRecoveryEvidenceRecord(value)) {
        await abortRetention("Corrupt recovery evidence retention metadata", "invalidInput");
        continue;
      }
      const prior = verifiedById.get(value.evidenceId);
      if (!prior || prior.digestHex !== value.digestHex
          || prior.capturedAtUnixMs !== value.capturedAtUnixMs
          || !sameScope(prior.scope, value.scope)
          || JSON.stringify(prior.bundle) !== JSON.stringify(value.bundle)) {
        await abortRetention("Recovery evidence archive changed during retention preflight", "transactionFailed");
      }
      const serialized = JSON.stringify(value);
      entries.push({ ...value, estimatedBytes: new TextEncoder().encode(serialized).byteLength });
    }

    const quarantinedScopes = new Set<string>();
    const quarantines = quarantineValue as unknown[];
    for (const value of quarantines) {
      if (!isStoredQuarantineRecord(value)) {
        await abortRetention("Corrupt quarantine registry during evidence retention", "invalidInput");
        continue;
      }
      quarantinedScopes.add(value.scopeKey);
    }

    const protectedIds = new Set<string>();
    const byScope = new Map<string, typeof entries>();
    for (const entry of entries) {
      const group = byScope.get(entry.scopeKey) ?? [];
      group.push(entry);
      byScope.set(entry.scopeKey, group);
    }
    for (const [key, group] of byScope) {
      if (quarantinedScopes.has(key)) {
        for (const entry of group) protectedIds.add(entry.evidenceId);
        continue;
      }
      group.sort((a, b) => b.capturedAtUnixMs - a.capturedAtUnixMs
        || b.evidenceId.localeCompare(a.evidenceId));
      for (const entry of group.slice(0, policy.minRetainedPerScope)) {
        protectedIds.add(entry.evidenceId);
      }
    }

    let remainingEntries = entries.length;
    let estimatedBytesAfter = entries.reduce((sum, entry) => sum + entry.estimatedBytes, 0);
    const estimatedBytesBefore = estimatedBytesAfter;
    const candidates = entries
      .filter(entry => !protectedIds.has(entry.evidenceId)
        && entry.capturedAtUnixMs < policy.olderThanUnixMs)
      .sort((a, b) => a.capturedAtUnixMs - b.capturedAtUnixMs
        || a.evidenceId.localeCompare(b.evidenceId));
    const deletedEvidenceIds: string[] = [];
    for (const entry of candidates) {
      if (remainingEntries <= policy.maxEntries && estimatedBytesAfter <= policy.maxBytes) break;
      if (deletedEvidenceIds.length >= policy.maxDeletesPerRun) break;
      archiveStore.delete(entry.evidenceId);
      deletedEvidenceIds.push(entry.evidenceId);
      if (this.injectFault("retention.afterFirstDelete", transaction)) break;
      remainingEntries--;
      estimatedBytesAfter -= entry.estimatedBytes;
    }

    try {
      await done;
    } catch (error) {
      throw new ThermalIndexedDbError(String(error), "transactionFailed");
    }
    return {
      examinedEntries: entries.length,
      remainingEntries,
      estimatedBytesBefore,
      estimatedBytesAfter,
      deletedEvidenceIds,
      protectedQuarantinedScopes: [...quarantinedScopes].sort(),
      overBudget: remainingEntries > policy.maxEntries || estimatedBytesAfter > policy.maxBytes,
    };
  }

  close(): void {
    this.database.close();
  }
}
