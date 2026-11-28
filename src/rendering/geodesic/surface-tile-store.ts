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
  };
}

const DATABASE_NAME = 'cosmo-riders-surface-pages';
const DATABASE_VERSION = 1;
const STORE_NAME = 'pages';
const RECORD_SCHEMA = 1;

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

  get available(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  get diagnostics() {
    return { reads: this.readsValue, hits: this.hitsValue, writes: this.writesValue, errors: this.errorsValue,
      lastError: this.lastErrorValue, usageBytes: this.usageBytesValue, quotaBytes: this.quotaBytesValue,
      persistentStorageGranted: this.persistentStorageGrantedValue };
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
      const record = await this.request<StoredTile | undefined>(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key));
      if (!record || record.schema !== RECORD_SCHEMA || record.key !== key || !isValidTile(record.tile, key)) return null;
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
    try {
      const db = await this.open();
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put({ schema: RECORD_SCHEMA, key: tile.key, savedAt: Date.now(), tile } satisfies StoredTile);
      await this.transactionDone(transaction);
      this.writesValue++;
      this.lastErrorValue = null;
      void this.refreshStorageEstimate();
    } catch (error) {
      this.errorsValue++;
      this.lastErrorValue = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database;
    this.database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); this.database = null; };
        resolve(db);
        this.requestPersistentStorage();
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
