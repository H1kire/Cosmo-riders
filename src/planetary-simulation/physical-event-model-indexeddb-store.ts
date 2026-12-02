import type {
  PlanetaryPhysicalEventModelConfiguration,
  PlanetaryPhysicalEventModelConfigurationStore,
} from "./contracts/physical-event-model-persistence";

export interface PhysicalEventModelIndexedDbOptions {
  readonly indexedDBFactory?: IDBFactory;
  readonly databaseName?: string;
  readonly now?: () => number;
}

export class PhysicalEventModelIndexedDbError extends Error {
  constructor(message: string, readonly code: "unavailable" | "openFailed" | "transactionFailed" | "invalidInput") {
    super(message);
    this.name = "PhysicalEventModelIndexedDbError";
  }
}

const STORE = "planetaryPhysicalEventConfigurations";
const DECIMAL = /^(0|[1-9][0-9]*)$/;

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

/** Per-planet durable configuration store. Runtime resolver functions are never serialized. */
export class PlanetaryPhysicalEventModelIndexedDbStore implements PlanetaryPhysicalEventModelConfigurationStore {
  private constructor(
    private readonly bodyId: string,
    private readonly database: IDBDatabase,
    private readonly now: () => number,
  ) {}

  static async open(
    bodyId: string,
    options: PhysicalEventModelIndexedDbOptions = {},
  ): Promise<PlanetaryPhysicalEventModelIndexedDbStore> {
    if (!bodyId.trim()) throw new PhysicalEventModelIndexedDbError("Body ID is required", "invalidInput");
    const factory = options.indexedDBFactory ?? globalThis.indexedDB;
    if (!factory) throw new PhysicalEventModelIndexedDbError("IndexedDB is unavailable", "unavailable");
    const request = factory.open(
      options.databaseName ?? `cosmo-riders-planetary-models:${encodeURIComponent(bodyId)}`,
      1,
    );
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: "bodyId" });
      }
    };
    let database: IDBDatabase;
    try {
      database = await requestValue(request);
    } catch (error) {
      throw new PhysicalEventModelIndexedDbError(String(error), "openFailed");
    }
    database.onversionchange = () => database.close();
    return new PlanetaryPhysicalEventModelIndexedDbStore(bodyId, database, options.now ?? Date.now);
  }

  async load(bodyId: string): Promise<PlanetaryPhysicalEventModelConfiguration | null> {
    this.assertBody(bodyId);
    const transaction = this.database.transaction([STORE], "readonly");
    const done = transactionDone(transaction);
    const value = await requestValue(
      transaction.objectStore(STORE).get(this.bodyId),
    ) as PlanetaryPhysicalEventModelConfiguration | undefined;
    await done;
    return value ?? null;
  }

  async save(
    bodyId: string,
    expectedRevision: string | null,
    next: Omit<PlanetaryPhysicalEventModelConfiguration, "revision" | "updatedAtUnixMs">,
  ): Promise<PlanetaryPhysicalEventModelConfiguration | null> {
    this.assertBody(bodyId);
    if (next.bodyId !== this.bodyId || next.schemaVersion !== 1
        || (expectedRevision !== null && !DECIMAL.test(expectedRevision))) {
      throw new PhysicalEventModelIndexedDbError("Invalid physical model configuration", "invalidInput");
    }
    const transaction = this.database.transaction([STORE], "readwrite");
    const done = transactionDone(transaction);
    const store = transaction.objectStore(STORE);
    const request = store.get(this.bodyId);
    let saved: PlanetaryPhysicalEventModelConfiguration | null = null;
    let conflict = false;
    let invalidInput = false;
    request.onsuccess = () => {
      const current = request.result as PlanetaryPhysicalEventModelConfiguration | undefined;
      if (current && !DECIMAL.test(current.revision)) {
        invalidInput = true;
        transaction.abort();
        return;
      }
      if ((current?.revision ?? null) !== expectedRevision) {
        conflict = true;
        transaction.abort();
        return;
      }
      const timestamp = this.now();
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
        invalidInput = true;
        transaction.abort();
        return;
      }
      const revision = (BigInt(current?.revision ?? "0") + 1n).toString();
      saved = { ...next, revision, updatedAtUnixMs: timestamp };
      store.put(saved);
    };
    try {
      await done;
      return saved;
    } catch (error) {
      if (conflict) return null;
      if (invalidInput) throw new PhysicalEventModelIndexedDbError("Invalid stored revision or clock value", "invalidInput");
      throw new PhysicalEventModelIndexedDbError(String(error), "transactionFailed");
    }
  }

  close(): void {
    this.database.close();
  }

  private assertBody(bodyId: string): void {
    if (bodyId !== this.bodyId) {
      throw new PhysicalEventModelIndexedDbError("Store belongs to another planet", "invalidInput");
    }
  }
}
