import type { SurfaceTileData } from './surface-tile.ts';

export interface SurfaceTileStore {
  get(key: string): Promise<SurfaceTileData | null>;
  put(tile: SurfaceTileData): Promise<void>;
  readonly available: boolean;
  readonly diagnostics: {
    readonly reads: number;
    readonly hits: number;
    readonly writes: number;
    readonly errors: number;
    readonly lastError?: string | null;
    readonly usageBytes?: number;
    readonly quotaBytes?: number;
    readonly persistentStorageGranted?: boolean | null;
    readonly databasePayloadBytes?: number;
    readonly databaseBudgetBytes?: number;
    readonly databaseRecords?: number;
  };
}

const DATABASE_NAME = 'cosmo-riders-surface-pages';
const DATABASE_VERSION = 2;
const STORE_NAME = 'pages';
const META_STORE_NAME = 'page-metadata';
const SUMMARY_KEY = '__surface_storage_summary__';
const RECORD_SCHEMA = 1;
/** IndexedDB payload budget. This is a ceiling; it does not pre-allocate disk space. */
export const SURFACE_STORAGE_BUDGET_BYTES = 8 * 1024 * 1024 * 1024;

interface StoredRecordMeta { readonly key: string; readonly bytes: number; savedAt: number; lastAccessedAt: number; }

/** Chooses oldest, least-recently-used payloads until an incoming page fits the persistent budget. */
export function planSurfaceTileEvictions(
  records: readonly StoredRecordMeta[], currentBytes: number, incomingBytes: number, budgetBytes = SURFACE_STORAGE_BUDGET_BYTES, replacingKey?: string
): string[] {
  if (![currentBytes, incomingBytes, budgetBytes].every(Number.isFinite) || incomingBytes < 0 || budgetBytes < 0 || incomingBytes > budgetBytes) {
    throw new RangeError('Surface page payload exceeds the persistent storage budget.');
  }
  const existing = records.find(record => record.key === replacingKey);
  let projected = Math.max(0, currentBytes - (existing?.bytes ?? 0)) + incomingBytes;
  if (projected <= budgetBytes) return [];
  const candidates = records.filter(record => record.key !== replacingKey).slice().sort((a, b) =>
    a.lastAccessedAt - b.lastAccessedAt || a.savedAt - b.savedAt
  );
  const evictions: string[] = [];
  for (const record of candidates) {
    if (projected <= budgetBytes) break;
    evictions.push(record.key);
    projected -= record.bytes;
  }
  if (projected > budgetBytes) throw new Error('Unable to free enough IndexedDB space for the incoming surface page.');
  return evictions;
}

function tilePayloadBytes(tile: SurfaceTileData): number {
  return tile.albedo.byteLength + tile.normal.byteLength + tile.height.byteLength + tile.roughness.byteLength + tile.materialId.byteLength;
}

/**
 * Persistent CPU-side surface-page storage.
 * WebGPUTexture objects are deliberately never stored: IndexedDB keeps the
 * generated typed-array payload, which can be uploaded into a fresh GPU layer.
 */
export class IndexedDbSurfaceTileStore implements SurfaceTileStore {
  private database: Promise<IDBDatabase> | null = null;
  private readsValue = 0;
  private hitsValue = 0;
  private writesValue = 0;
  private errorsValue = 0;
  private lastErrorValue: string | null = null;
  private usageBytesValue = 0;
  private quotaBytesValue = 0;
  private persistentStorageGrantedValue: boolean | null = null;
  private persistenceRequest: Promise<void> | null = null;
  private readonly recordIndex = new Map<string, StoredRecordMeta>();
  private indexReady: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private databasePayloadBytesValue = 0;

  get available(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  get diagnostics() {
    return { reads: this.readsValue, hits: this.hitsValue, writes: this.writesValue, errors: this.errorsValue,
      lastError: this.lastErrorValue, usageBytes: this.usageBytesValue, quotaBytes: this.quotaBytesValue,
      persistentStorageGranted: this.persistentStorageGrantedValue,
      databasePayloadBytes: this.databasePayloadBytesValue, databaseBudgetBytes: SURFACE_STORAGE_BUDGET_BYTES,
      databaseRecords: this.recordIndex.size };
  }

  async get(key: string): Promise<SurfaceTileData | null> {
    if (!this.available) {
      this.errorsValue++;
      this.lastErrorValue = 'IndexedDB is unavailable in this browser context.';
      throw new Error(this.lastErrorValue);
    }
    this.readsValue++;
    try {
      const db = await this.open();
      await this.ensureIndexLoaded(db);
      const transaction = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
      const done = this.transactionDone(transaction);
      const pages = transaction.objectStore(STORE_NAME);
      const record = await this.request<StoredTile | undefined>(pages.get(key));
      if (!record || record.schema !== RECORD_SCHEMA || record.key !== key || !isValidTile(record.tile, key)) {
        await done;
        return null;
      }
      const now = Date.now();
      record.lastAccessedAt = now;
      pages.put(record);
      const metadata = this.recordIndex.get(key);
      if (metadata) {
        metadata.lastAccessedAt = now;
        transaction.objectStore(META_STORE_NAME).put(metadata);
      }
      await done;
      this.hitsValue++;
      return record.tile;
    } catch (error) {
      this.errorsValue++;
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async put(tile: SurfaceTileData): Promise<void> {
    if (!this.available) {
      this.errorsValue++;
      this.lastErrorValue = 'IndexedDB is unavailable in this browser context.';
      throw new Error(this.lastErrorValue);
    }
    if (!isValidTile(tile, tile.key)) {
      this.errorsValue++;
      this.lastErrorValue = 'Refusing to persist a malformed generated surface page.';
      throw new Error(this.lastErrorValue);
    }
    const operation = this.writeQueue.then(() => this.putWithinBudget(tile));
    this.writeQueue = operation.then(() => undefined, () => undefined);
    try {
      await operation;
    } catch (error) {
      this.errorsValue++;
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private async putWithinBudget(tile: SurfaceTileData): Promise<void> {
    const db = await this.open();
    await this.ensureIndexLoaded(db);
    const bytes = tilePayloadBytes(tile);
    const evictions = planSurfaceTileEvictions([...this.recordIndex.values()], this.databasePayloadBytesValue, bytes, SURFACE_STORAGE_BUDGET_BYTES, tile.key);
    const now = Date.now();
    const previous = this.recordIndex.get(tile.key);
    const evictedBytes = evictions.reduce((sum, key) => sum + (this.recordIndex.get(key)?.bytes ?? 0), 0);
    const nextPayloadBytes = this.databasePayloadBytesValue - (previous?.bytes ?? 0) - evictedBytes + bytes;
    const nextRecordCount = this.recordIndex.size - evictions.length + (previous ? 0 : 1);
    const transaction = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
    const pages = transaction.objectStore(STORE_NAME);
    const metadata = transaction.objectStore(META_STORE_NAME);
    for (const key of evictions) {
      pages.delete(key);
      metadata.delete(key);
    }
    pages.put({ schema: RECORD_SCHEMA, key: tile.key, savedAt: now, lastAccessedAt: now, byteLength: bytes, tile } satisfies StoredTile);
    metadata.put({ key: tile.key, bytes, savedAt: now, lastAccessedAt: now } satisfies StoredRecordMeta);
    metadata.put({ key: SUMMARY_KEY, payloadBytes: nextPayloadBytes, records: nextRecordCount });
    await this.transactionDone(transaction);
    for (const key of evictions) this.recordIndex.delete(key);
    this.recordIndex.set(tile.key, { key: tile.key, bytes, savedAt: now, lastAccessedAt: now });
    this.databasePayloadBytesValue = nextPayloadBytes;
    this.writesValue++;
    this.lastErrorValue = null;
    void this.refreshStorageEstimate();
  }

  /** Loads only the compact metadata index, never every large typed-array page payload. */
  private ensureIndexLoaded(db: IDBDatabase): Promise<void> {
    if (this.indexReady) return this.indexReady;
    this.indexReady = new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(META_STORE_NAME, 'readonly');
      const done = this.transactionDone(transaction);
      const request = transaction.objectStore(META_STORE_NAME).getAll();
      request.onsuccess = () => {
        this.recordIndex.clear();
        this.databasePayloadBytesValue = 0;
        for (const value of request.result as Array<Record<string, unknown>>) {
          if (value.key === SUMMARY_KEY) {
            if (Number.isFinite(value.payloadBytes)) this.databasePayloadBytesValue = Number(value.payloadBytes);
            continue;
          }
          if (typeof value.key !== 'string' || !Number.isFinite(value.bytes)) continue;
          const savedAt = Number.isFinite(value.savedAt) ? Number(value.savedAt) : 0;
          const lastAccessedAt = Number.isFinite(value.lastAccessedAt) ? Number(value.lastAccessedAt) : savedAt;
          this.recordIndex.set(value.key, {
            key: value.key, bytes: Number(value.bytes), savedAt, lastAccessedAt
          });
        }
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB surface-page metadata scan failed.'));
      void done.then(resolve, reject);
    }).catch(error => {
      this.indexReady = null;
      this.recordIndex.clear();
      this.databasePayloadBytesValue = 0;
      throw error;
    });
    return this.indexReady;
  }

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database;
    this.database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        const transaction = request.transaction!;
        const pages = db.objectStoreNames.contains(STORE_NAME)
          ? transaction.objectStore(STORE_NAME)
          : db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        // Version 2 changes both the geological field and the persistent record
        // metadata. Old page payloads cannot be safely reused by the new surface.
        pages.clear();
        const metadata = db.objectStoreNames.contains(META_STORE_NAME)
          ? transaction.objectStore(META_STORE_NAME)
          : db.createObjectStore(META_STORE_NAME, { keyPath: 'key' });
        metadata.clear();
        metadata.put({ key: SUMMARY_KEY, payloadBytes: 0, records: 0 });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close(); this.database = null; this.indexReady = null;
          this.recordIndex.clear(); this.databasePayloadBytesValue = 0;
        };
        resolve(db);
        this.requestPersistentStorage();
        void this.ensureIndexLoaded(db).catch(error => { this.lastErrorValue = error instanceof Error ? error.message : String(error); });
        void this.refreshStorageEstimate();
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB surface-page database could not be opened.'));
      request.onblocked = () => reject(new Error('IndexedDB surface-page database upgrade is blocked.'));
    }).catch(error => {
      this.database = null;
      throw error;
    });
    return this.database;
  }

  private requestPersistentStorage(): void {
    if (this.persistenceRequest) return;
    this.persistenceRequest = (async () => {
      try {
        const storage = (navigator as any).storage;
        if (typeof storage?.persist === 'function') {
          this.persistentStorageGrantedValue = Boolean(await storage.persist());
        }
        await this.refreshStorageEstimate();
      } catch (error) {
        this.lastErrorValue = error instanceof Error ? error.message : String(error);
      }
    })();
  }

  private async refreshStorageEstimate(): Promise<void> {
    try {
      const estimate = await (navigator as any).storage?.estimate?.();
      if (Number.isFinite(estimate?.usage)) this.usageBytesValue = estimate.usage;
      if (Number.isFinite(estimate?.quota)) this.quotaBytesValue = estimate.quota;
    } catch {
      // Storage estimates are advisory and are not required for page persistence.
    }
  }

  private request<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB surface-page request failed.'));
    });
  }

  private transactionDone(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB surface-page transaction failed.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB surface-page transaction was aborted.'));
    });
  }
}

interface StoredTile {
  readonly schema: number;
  readonly key: string;
  readonly savedAt: number;
  readonly lastAccessedAt?: number;
  readonly byteLength?: number;
  readonly tile: SurfaceTileData;
}

function isValidTile(value: SurfaceTileData, expectedKey: string): boolean {
  if (!value || value.key !== expectedKey || !Number.isInteger(value.resolution) || value.resolution < 1 ||
      !Number.isInteger(value.gutter) || value.gutter < 0) return false;
  const texels = (value.resolution + value.gutter * 2) ** 2;
  return value.albedo instanceof Uint8Array && value.albedo.byteLength === texels * 4 &&
    value.normal instanceof Uint8Array && value.normal.byteLength === texels * 3 &&
    value.height instanceof Float32Array && value.height.byteLength === texels * 4 &&
    value.roughness instanceof Uint8Array && value.roughness.byteLength === texels &&
    value.materialId instanceof Uint8Array && value.materialId.byteLength === texels;
}
