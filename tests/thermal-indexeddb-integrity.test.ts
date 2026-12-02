import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalIndexedDbStore } from "../src/planetary-simulation/thermal-indexeddb-store.ts";

const available = typeof globalThis.indexedDB !== "undefined";
let counter = 0;
const scope = { kind: "global" } as const;
const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });

async function createStore() {
  const store = await PlanetaryThermalIndexedDbStore.open({
    databaseName: `thermal-identity-integrity-${++counter}`,
  });
  assert.equal(await store.initialize(scope, snapshot("0")), true);
  return store;
}

async function complete(transaction: IDBTransaction): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("transaction failed"));
  });
}

test("integrity audit rejects an orphan transaction identity beyond the checkpoint", { skip: !available }, async () => {
  const store = await createStore();
  try {
    const database = store["database"] as unknown as IDBDatabase;
    const transaction = database.transaction(["thermalTransactions"], "readwrite");
    transaction.objectStore("thermalTransactions").put({
      transactionId: "orphan-future-reservation",
      scopeKey: "global",
      sequence: "9",
    });
    await complete(transaction);

    const report = await store.verifyDataIntegrity();
    assert.equal(report.valid, false);
    assert.ok(report.issues.includes("orphan-transaction-identity:orphan-future-reservation"));
    assert.deepEqual(report.diagnostics, [{
      code: "orphan-transaction-identity",
      category: "referential-integrity",
      severity: "error",
      recoveryHint: "Preserve the raw evidence and inspect linked records before any repair.",
    }]);

    // The audit is strictly read-only: the corrupt reservation remains available for diagnosis.
    const verify = database.transaction(["thermalTransactions"], "readonly");
    const stored = await new Promise<unknown>((resolve, reject) => {
      const request = verify.objectStore("thermalTransactions").get("orphan-future-reservation");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await complete(verify);
    assert.ok(stored);
  } finally {
    store.close();
  }
});

test("integrity audit accepts compacted transaction identities covered by the checkpoint", { skip: !available }, async () => {
  const store = await createStore();
  try {
    assert.equal(await store.commit({
      transactionId: "compacted-transaction",
      scope,
      expectedRevision: "0",
      opening: snapshot("0"),
      candidate: snapshot("10"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    }), true);
    assert.equal(await store.checkpoint({
      scope,
      expectedRevision: "1",
      expectedSequence: "1",
      createdAtUnixMs: 2000,
    }), true);

    const report = await store.verifyDataIntegrity();
    assert.equal(report.valid, true);
    assert.equal(report.journalEntriesExamined, 0);
    assert.equal(report.transactionIdentitiesExamined, 1);
    assert.deepEqual(report.issues, []);
    assert.deepEqual(report.diagnostics, []);
  } finally {
    store.close();
  }
});
