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

  get available(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  get diagnostics() {
    return { reads: this.readsValue, hits: this.hitsValue, writes: this.writesValue, errors: this.errorsValue };
  }

  async get(key: string): Promise<SurfaceTileData | null> {
    if (!this.available) return null;
    this.readsValue++;
    try {
      const db = await this.open();
      const record = await this.request<StoredTile | undefined>(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key));
      if (!record || record.schema !== RECORD_SCHEMA || record.key !== key || !isValidTile(record.tile, key)) return null;
      this.hitsValue++;
      return record.tile;
    } catch {
      this.errorsValue++;
      return null;
    }
  }

  async put(tile: SurfaceTileData): Promise<void> {
    if (!this.available || !isValidTile(tile, tile.key)) return;
    try {
      const db = await this.open();
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put({ schema: RECORD_SCHEMA, key: tile.key, savedAt: Date.now(), tile } satisfies StoredTile);
      await this.transactionDone(transaction);
      this.writesValue++;
    } catch (error) {
      this.errorsValue++;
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
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB surface-page database could not be opened.'));
      request.onblocked = () => reject(new Error('IndexedDB surface-page database upgrade is blocked.'));
    }).catch(error => {
      this.database = null;
      throw error;
    });
    return this.database;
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
