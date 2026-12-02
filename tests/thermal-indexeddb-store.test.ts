import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalIndexedDbStore, THERMAL_INDEXEDDB_SCHEMA_VERSION, type ThermalIndexedDbFaultPoint } from "../src/planetary-simulation/thermal-indexeddb-store.ts";
import type { ThermalPersistenceCommit } from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalTransferEvent } from "../src/planetary-simulation/contracts/thermal-transfer.ts";
import { createThermalRecoveryEvidence, verifyThermalRecoveryEvidence } from "../src/planetary-simulation/thermal-recovery-evidence.ts";

const available = typeof globalThis.indexedDB !== "undefined";
let databaseCounter = 0;
const scope = { kind: "global" } as const;
const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
const transfer = (eventId: string): ThermalTransferEvent => ({
  eventId, sequence: "1", occurredAtGameMicros: "5", process: "other",
  sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1,
});
function commitInput(overrides: Partial<ThermalPersistenceCommit> = {}): ThermalPersistenceCommit {
  return {
    transactionId: "thermal-tx-1",
    scope,
    expectedRevision: "0",
    opening: snapshot("0"),
    candidate: snapshot("10"),
    batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    ...overrides,
  };
}
async function createStore(faultInjector?: (point: ThermalIndexedDbFaultPoint, transaction: IDBTransaction) => boolean, now: () => number = () => 1234) {
  const store = await PlanetaryThermalIndexedDbStore.open({
    databaseName: `thermal-test-${++databaseCounter}`,
    now,
    faultInjector,
  });
  assert.equal(await store.initialize(scope, snapshot("0")), true);
  return store;
}

test("IndexedDB store atomically commits head, journal and transaction identity", { skip: !available }, async () => {
  const store = await createStore();
  try {
    assert.equal(await store.commit(commitInput()), true);
    const loaded = await store.load(scope);
    assert.equal(loaded.head?.revision, "1");
    assert.equal(loaded.head?.snapshot.accountedAtGameMicros, "10");
    assert.equal(loaded.journal.length, 1);
    assert.equal(loaded.journal[0]?.transactionId, "thermal-tx-1");
    assert.equal(loaded.journal[0]?.sequence, "1");
  } finally {
    store.close();
  }
});

test("IndexedDB store rejects stale revisions and duplicate transaction IDs", { skip: !available }, async () => {
  const store = await createStore();
  try {
    assert.equal(await store.commit(commitInput()), true);
    assert.equal(await store.commit(commitInput({ expectedRevision: "1", opening: snapshot("10"), candidate: snapshot("20"), batch: { intervalStartGameMicros: "10", intervalEndGameMicros: "20", events: [] } })), false);
    assert.equal(await store.commit(commitInput({ transactionId: "thermal-tx-1", expectedRevision: "1", opening: snapshot("10"), candidate: snapshot("20"), batch: { intervalStartGameMicros: "10", intervalEndGameMicros: "20", events: [] } })), false);
    assert.equal((await store.load(scope)).journal.length, 1);
  } finally {
    store.close();
  }
});

test("concurrent commits against one revision allow exactly one winner", { skip: !available }, async () => {
  const store = await createStore();
  try {
    const [first, second] = await Promise.all([
      store.commit(commitInput({ transactionId: "race-a" })),
      store.commit(commitInput({ transactionId: "race-b" })),
    ]);
    assert.equal([first, second].filter(Boolean).length, 1);
    const loaded = await store.load(scope);
    assert.equal(loaded.head?.revision, "1");
    assert.equal(loaded.journal.length, 1);
  } finally {
    store.close();
  }
});

test("aborted commit leaves head and journal unchanged", { skip: !available }, async () => {
  const store = await createStore();
  try {
    const controller = new AbortController();
    const pending = store.commit(commitInput({ transactionId: "interrupted", signal: controller.signal }));
    controller.abort();
    assert.equal(await pending, false);
    const loaded = await store.load(scope);
    assert.equal(loaded.head?.revision, "0");
    assert.equal(loaded.head?.snapshot.accountedAtGameMicros, "0");
    assert.equal(loaded.journal.length, 0);
  } finally {
    store.close();
  }
});

test("checkpoint atomically advances recovery anchor and prunes covered journal", { skip: !available }, async () => {
  const store = await createStore();
  try {
    assert.equal(await store.commit(commitInput()), true);
    assert.equal(await store.checkpoint({ scope, expectedRevision: "1", expectedSequence: "1", createdAtUnixMs: 2000 }), true);
    const loaded = await store.load(scope);
    assert.equal(loaded.checkpoint?.revision, "1");
    assert.equal(loaded.checkpoint?.checkpointSequence, "1");
    assert.equal(loaded.journal.length, 0);
  } finally {
    store.close();
  }
});


test("source event identities are atomic, unique across commits, and retained by checkpoints", { skip: !available }, async () => {
  const store = await createStore();
  try {
    const firstBatch = {
      intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [transfer("storm-event-1:0")],
      sourceEventIds: ["storm-event-1"],
      nextEventCursors: [{ eventTypeId: "storm", nextBucketIndex: "12" }],
    };
    assert.equal(await store.commit(commitInput({ batch: firstBatch })), true);

    const duplicateBatch = {
      intervalStartGameMicros: "10", intervalEndGameMicros: "20", events: [transfer("storm-event-1:0")],
      sourceEventIds: ["storm-event-1"],
    };
    assert.equal(await store.commit(commitInput({
      transactionId: "second-transaction", expectedRevision: "1",
      opening: snapshot("10"), candidate: snapshot("20"), batch: duplicateBatch,
    })), false);

    assert.equal(await store.checkpoint({
      scope, expectedRevision: "1", expectedSequence: "1", createdAtUnixMs: 3000,
    }), true);
    const loaded = await store.load(scope);
    assert.deepEqual(loaded.checkpoint?.appliedEventIds, ["storm-event-1"]);
    assert.deepEqual(loaded.checkpoint?.eventCursors, [{ eventTypeId: "storm", nextBucketIndex: "12" }]);
    assert.equal(loaded.journal.length, 0);

    assert.equal(await store.commit(commitInput({
      transactionId: "after-checkpoint", expectedRevision: "1",
      opening: snapshot("10"), candidate: snapshot("20"), batch: duplicateBatch,
    })), false);
  } finally {
    store.close();
  }
});


test("fault injection rolls back every partial commit write and releases transaction identity", { skip: !available }, async () => {
  const points: ThermalIndexedDbFaultPoint[] = [
    "commit.afterJournalWrite",
    "commit.afterTransactionIdentityWrite",
    "commit.afterHeadWrite",
  ];
  for (const target of points) {
    let armed = true;
    const store = await createStore(point => {
      if (armed && point === target) { armed = false; return true; }
      return false;
    });
    try {
      await assert.rejects(
        () => store.commit(commitInput()),
        error => error instanceof Error && error.message.includes("transactionFailed"),
      );
      const afterCrash = await store.load(scope);
      assert.equal(afterCrash.head?.revision, "0", target);
      assert.equal(afterCrash.head?.snapshot.accountedAtGameMicros, "0", target);
      assert.equal(afterCrash.journal.length, 0, target);
      assert.equal(await store.commit(commitInput()), true, target);
      const recovered = await store.load(scope);
      assert.equal(recovered.head?.revision, "1", target);
      assert.equal(recovered.journal.length, 1, target);
    } finally {
      store.close();
    }
  }
});

test("fault injection during checkpoint compaction preserves the old checkpoint and complete journal", { skip: !available }, async () => {
  for (const target of ["checkpoint.afterCheckpointWrite", "checkpoint.afterFirstJournalDelete"] as const) {
    let armed = false;
    const store = await createStore(point => {
      if (armed && point === target) { armed = false; return true; }
      return false;
    });
    try {
      assert.equal(await store.commit(commitInput()), true);
      armed = true;
      await assert.rejects(
        () => store.checkpoint({ scope, expectedRevision: "1", expectedSequence: "1", createdAtUnixMs: 2000 }),
        error => error instanceof Error && error.message.includes("transactionFailed"),
      );
      const afterCrash = await store.load(scope);
      assert.equal(afterCrash.head?.revision, "1", target);
      assert.equal(afterCrash.checkpoint?.revision, "0", target);
      assert.equal(afterCrash.journal.length, 1, target);
      assert.equal(afterCrash.journal[0]?.sequence, "1", target);
      assert.equal(await store.checkpoint({ scope, expectedRevision: "1", expectedSequence: "1", createdAtUnixMs: 3000 }), true, target);
      const recovered = await store.load(scope);
      assert.equal(recovered.checkpoint?.revision, "1", target);
      assert.equal(recovered.journal.length, 0, target);
    } finally {
      store.close();
    }
  }
});

test("expired lease fencing rejects a stale tab commit after ownership takeover", { skip: !available }, async () => {
  let now = 1000;
  const store = await createStore(undefined, () => now);
  try {
    const oldLease = await store.acquireLease("tab-old", 1000);
    assert.ok(oldLease);
    now = 2001;
    const newLease = await store.acquireLease("tab-new", 1000);
    assert.ok(newLease);
    assert.equal(newLease.generation, (BigInt(oldLease.generation) + 1n).toString());
    assert.equal(await store.commit(commitInput({
      transactionId: "stale-tab-commit",
      leaseToken: { ownerId: oldLease.ownerId, generation: oldLease.generation },
    })), false);
    const afterStaleAttempt = await store.load(scope);
    assert.equal(afterStaleAttempt.head?.revision, "0");
    assert.equal(afterStaleAttempt.journal.length, 0);
    assert.equal(await store.commit(commitInput({
      transactionId: "new-owner-commit",
      leaseToken: { ownerId: newLease.ownerId, generation: newLease.generation },
    })), true);
    const committed = await store.load(scope);
    assert.equal(committed.head?.revision, "1");
    assert.equal(committed.journal.length, 1);
    assert.equal(committed.journal[0]?.transactionId, "new-owner-commit");
  } finally {
    store.close();
  }
});



test("IndexedDB v5 to current schema migration preserves records and writes the migration ledger", { skip: !available }, async () => {
  const databaseName = `thermal-v5-migration-${++databaseCounter}`;
  const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName, 5);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("thermalHeads", { keyPath: "scopeKey" });
      db.createObjectStore("thermalCheckpoints", { keyPath: "scopeKey" });
      const journal = db.createObjectStore("thermalJournal", { keyPath: ["scopeKey", "sequence"] });
      journal.createIndex("byScope", "scopeKey", { unique: false });
      db.createObjectStore("thermalTransactions", { keyPath: "transactionId" });
      db.createObjectStore("thermalLeases", { keyPath: "key" });
      db.createObjectStore("thermalQuarantines", { keyPath: "scopeKey" });
      db.createObjectStore("thermalRepairAudits", { keyPath: "repairId" });
      db.createObjectStore("thermalRepairBackups", { keyPath: "repairId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const seed = legacy.transaction(["thermalHeads", "thermalCheckpoints"], "readwrite");
  seed.objectStore("thermalHeads").put({
    scope, scopeKey: "global", revision: "7", snapshot: snapshot("700"), lastSequence: "9",
  });
  seed.objectStore("thermalCheckpoints").put({
    scope, scopeKey: "global", revision: "7", snapshot: snapshot("700"),
    checkpointSequence: "9", createdAtUnixMs: 6000, appliedEventIds: [], eventCursors: [],
  });
  await new Promise<void>((resolve, reject) => {
    seed.oncomplete = () => resolve();
    seed.onabort = () => reject(seed.error);
    seed.onerror = () => reject(seed.error);
  });
  legacy.close();

  const migrated = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 9000 });
  try {
    assert.equal(THERMAL_INDEXEDDB_SCHEMA_VERSION, 7);
    assert.equal(migrated["database"].version, THERMAL_INDEXEDDB_SCHEMA_VERSION);
    const metadataTransaction = migrated["database"].transaction(["thermalSchemaMetadata"], "readonly");
    const metadata = await new Promise<any>((resolve, reject) => {
      const request = metadataTransaction.objectStore("thermalSchemaMetadata").get("current");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    assert.deepEqual(metadata, {
      key: "current", schemaVersion: THERMAL_INDEXEDDB_SCHEMA_VERSION,
      upgradedAtUnixMs: 9000, previousVersion: 5,
    });
    const loaded = await migrated.load(scope);
    assert.equal(loaded.head?.revision, "7");
    assert.equal(loaded.head?.snapshot.accountedAtGameMicros, "700");
    assert.equal(loaded.checkpoint?.checkpointSequence, "9");
    const bundle = await createThermalRecoveryEvidence(scope, await migrated.readEvidence(scope), 9000);
    assert.equal(await migrated.putRecoveryEvidence({
      evidenceId: "v5-upgrade-evidence", scope, capturedAtUnixMs: 9000,
      digestHex: bundle.integrity.digestHex, bundle,
    }), true);
    assert.ok(await migrated.readRecoveryEvidence("v5-upgrade-evidence"));
  } finally {
    migrated.close();
  }
});

test("IndexedDB aborted schema upgrade rolls back stores and preserves legacy data for retry", { skip: !available }, async () => {
  const databaseName = `thermal-migration-rollback-${++databaseCounter}`;
  const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName, 5);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("thermalHeads", { keyPath: "scopeKey" });
      db.createObjectStore("thermalCheckpoints", { keyPath: "scopeKey" });
      db.createObjectStore("thermalJournal", { keyPath: ["scopeKey", "sequence"] });
      db.createObjectStore("thermalTransactions", { keyPath: "transactionId" });
      db.createObjectStore("thermalLeases", { keyPath: "key" });
      db.createObjectStore("thermalQuarantines", { keyPath: "scopeKey" });
      db.createObjectStore("thermalRepairAudits", { keyPath: "repairId" });
      db.createObjectStore("thermalRepairBackups", { keyPath: "repairId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const seed = legacy.transaction(["thermalHeads"], "readwrite");
  seed.objectStore("thermalHeads").put({
    scope, scopeKey: "global", revision: "12", snapshot: snapshot("1200"), lastSequence: "15",
  });
  await new Promise<void>((resolve, reject) => {
    seed.oncomplete = () => resolve();
    seed.onabort = () => reject(seed.error);
    seed.onerror = () => reject(seed.error);
  });
  legacy.close();

  await assert.rejects(
    () => PlanetaryThermalIndexedDbStore.open({
      databaseName, now: () => 15000,
      faultInjector: point => point === "migration.beforeLedgerWrite",
    }),
    error => error instanceof Error && "code" in error && error.code === "migrationAborted",
  );

  const rolledBack = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.equal(rolledBack.version, 5);
  assert.equal(rolledBack.objectStoreNames.contains("thermalSchemaMetadata"), false);
  const read = rolledBack.transaction(["thermalHeads"], "readonly");
  const legacyHead = await new Promise<any>((resolve, reject) => {
    const request = read.objectStore("thermalHeads").get("global");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.equal(legacyHead.revision, "12");
  rolledBack.close();

  const recovered = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 16000 });
  try {
    assert.equal(recovered["database"].version, THERMAL_INDEXEDDB_SCHEMA_VERSION);
    const loaded = await recovered.load(scope);
    assert.equal(loaded.head?.revision, "12");
    assert.equal(loaded.head?.snapshot.accountedAtGameMicros, "1200");
  } finally {
    recovered.close();
  }
});

test("IndexedDB migration ledger is validated on reopen and is not rewritten without a version change", { skip: !available }, async () => {
  const databaseName = `thermal-ledger-reopen-${++databaseCounter}`;
  const first = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 12000 });
  first.close();
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const read = raw.transaction(["thermalSchemaMetadata"], "readonly");
  const before = await new Promise<any>((resolve, reject) => {
    const request = read.objectStore("thermalSchemaMetadata").get("current");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  raw.close();

  const reopened = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 99000 });
  reopened.close();
  const verify = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const check = verify.transaction(["thermalSchemaMetadata"], "readonly");
  const after = await new Promise<any>((resolve, reject) => {
    const request = check.objectStore("thermalSchemaMetadata").get("current");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  verify.close();
  assert.deepEqual(after, before);
  assert.equal(after.upgradedAtUnixMs, 12000);
});

test("IndexedDB refuses a corrupt migration ledger and unsupported future schema", { skip: !available }, async () => {
  const corruptName = `thermal-ledger-corrupt-${++databaseCounter}`;
  const initial = await PlanetaryThermalIndexedDbStore.open({ databaseName: corruptName });
  initial.close();
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(corruptName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = raw.transaction(["thermalSchemaMetadata"], "readwrite");
  tx.objectStore("thermalSchemaMetadata").put({
    key: "current", schemaVersion: THERMAL_INDEXEDDB_SCHEMA_VERSION - 1,
    upgradedAtUnixMs: 1, previousVersion: 5,
  });
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
  raw.close();
  await assert.rejects(
    () => PlanetaryThermalIndexedDbStore.open({ databaseName: corruptName }),
    error => error instanceof Error && "code" in error && error.code === "incompatibleSchema",
  );

  const futureName = `thermal-ledger-future-${++databaseCounter}`;
  const future = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(futureName, THERMAL_INDEXEDDB_SCHEMA_VERSION + 1);
    request.onupgradeneeded = () => request.result.createObjectStore("futureLayout");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  future.close();
  await assert.rejects(
    () => PlanetaryThermalIndexedDbStore.open({ databaseName: futureName }),
    error => error instanceof Error && "code" in error && error.code === "incompatibleSchema",
  );
  await assert.rejects(
    () => PlanetaryThermalIndexedDbStore.open({ databaseName: `thermal-ledger-option-${++databaseCounter}`, databaseVersion: 6 }),
    error => error instanceof Error && "code" in error && error.code === "invalidInput",
  );
});

test("IndexedDB archive rejects a bundle whose payload was changed after sealing", { skip: !available }, async () => {
  const store = await createStore();
  try {
    const bundle = await createThermalRecoveryEvidence(scope, await store.readEvidence(scope), 9100);
    const corrupted = {
      ...bundle,
      records: {
        ...bundle.records,
        head: { ...(bundle.records.head as object), revision: "tampered" },
      },
    };
    await assert.rejects(() => store.putRecoveryEvidence({
      evidenceId: "tampered-before-write", scope, capturedAtUnixMs: 9100,
      digestHex: bundle.integrity.digestHex, bundle: corrupted,
    }), /Invalid recovery evidence archive record/);
  } finally {
    store.close();
  }
});

test("recovery evidence archive survives store restart and is idempotent by evidence id and digest", { skip: !available }, async () => {
  const databaseName = `thermal-evidence-archive-${++databaseCounter}`;
  const regional = { kind: "regional", regionId: 44 } as const;
  const regionalSnapshot = { scope: regional, accountedAtGameMicros: "0", reservoirs: [] };
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 7000 });
  let bundle;
  try {
    assert.equal(await store.initialize(regional, regionalSnapshot), true);
    const records = await store.readEvidence(regional);
    bundle = await createThermalRecoveryEvidence(regional, records, 7000);
    const entry = {
      evidenceId: "archive-evidence-1", scope: regional, capturedAtUnixMs: 7000,
      digestHex: bundle.integrity.digestHex, bundle,
    };
    assert.equal(await store.putRecoveryEvidence(entry), true);
    assert.equal(await store.putRecoveryEvidence(entry), true);
    assert.equal((await store.listRecoveryEvidence(regional)).length, 1);
    assert.equal(await verifyThermalRecoveryEvidence((await store.readRecoveryEvidence(entry.evidenceId))!.bundle), true);
    const otherScope = { kind: "regional", regionId: 45 } as const;
    const otherBundle = await createThermalRecoveryEvidence(otherScope, {
      head: null, checkpoint: null, journal: [], quarantine: null,
    }, 7000);
    assert.equal(await store.putRecoveryEvidence({
      evidenceId: entry.evidenceId, scope: otherScope, capturedAtUnixMs: 7000,
      digestHex: otherBundle.integrity.digestHex, bundle: otherBundle,
    }), false);
  } finally {
    store.close();
  }
  const reopened = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 7100 });
  try {
    const restored = await reopened.readRecoveryEvidence("archive-evidence-1");
    assert.ok(restored);
    assert.equal(restored.digestHex, bundle!.integrity.digestHex);
    assert.equal(await verifyThermalRecoveryEvidence(restored.bundle), true);
    assert.equal((await reopened.listRecoveryEvidence(regional)).length, 1);
  } finally {
    reopened.close();
  }
});

test("recovery evidence archive transaction rolls back an interrupted write", { skip: !available }, async () => {
  const regional = { kind: "regional", regionId: 46 } as const;
  const regionalSnapshot = { scope: regional, accountedAtGameMicros: "0", reservoirs: [] };
  let armed = true;
  const databaseName = `thermal-evidence-fault-${++databaseCounter}`;
  const store = await PlanetaryThermalIndexedDbStore.open({
    databaseName, now: () => 8000,
    faultInjector: point => armed && point === "evidence.afterArchiveWrite",
  });
  try {
    assert.equal(await store.initialize(regional, regionalSnapshot), true);
    const bundle = await createThermalRecoveryEvidence(regional, await store.readEvidence(regional), 8000);
    const entry = {
      evidenceId: "archive-crash-1", scope: regional, capturedAtUnixMs: 8000,
      digestHex: bundle.integrity.digestHex, bundle,
    };
    await assert.rejects(() => store.putRecoveryEvidence(entry));
    assert.equal(await store.readRecoveryEvidence(entry.evidenceId), null);
    armed = false;
    assert.equal(await store.putRecoveryEvidence(entry), true);
    assert.ok(await store.readRecoveryEvidence(entry.evidenceId));
  } finally {
    store.close();
  }
});

test("controlled repair atomically restores Head, stores backup and audit, and clears Regional quarantine", { skip: !available }, async () => {
  const databaseName = `thermal-repair-${++databaseCounter}`;
  const regional = { kind: "regional", regionId: 9 } as const;
  const regionalSnapshot = (time: string) => ({ scope: regional, accountedAtGameMicros: time, reservoirs: [] });
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 4000 });
  try {
    assert.equal(await store.initialize(regional, regionalSnapshot("0")), true);
    assert.equal(await store.commit({
      transactionId: "repair-seed", scope: regional, expectedRevision: "0",
      opening: regionalSnapshot("0"), candidate: regionalSnapshot("10"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    }), true);
    const lease = await store.acquireLease("repair-owner", 5000);
    assert.ok(lease);
    await store.putQuarantine({
      schemaVersion: 1, scope: regional,
      reason: "thermalPersistenceRecoveryFailed:authoritativeHeadMismatch", detectedAtUnixMs: 3000,
    }, { ownerId: lease.ownerId, generation: lease.generation });
    await store.releaseLease({ ownerId: lease.ownerId, generation: lease.generation });
    const before = await store.readEvidence(regional);
    const oldHead = before.head as { revision: string; snapshot: ReturnType<typeof regionalSnapshot>; lastSequence: string };
    const lease2 = await store.acquireLease("repair-owner", 5000);
    assert.ok(lease2);
    const { createThermalRecoveryEvidence } = await import("../src/planetary-simulation/thermal-recovery-evidence.ts");
    const backup = await createThermalRecoveryEvidence(regional, before, 4000);
    const restoredSnapshot = regionalSnapshot("10");
    const audit = {
      schemaVersion: 1 as const, repairId: "repair-atomic-1", scope: regional,
      startedAtUnixMs: 4000, completedAtUnixMs: 4001,
      diagnosticStatus: "authoritativeHeadMismatch" as const,
      sourceDigestHex: "a".repeat(64), backupDigestHex: backup.integrity.digestHex,
      priorHead: { revision: oldHead.revision, snapshot: oldHead.snapshot, lastSequence: oldHead.lastSequence },
      restoredHead: { revision: "1", snapshot: restoredSnapshot, lastSequence: "1" },
      leaseOwnerId: lease2.ownerId, leaseGeneration: lease2.generation, outcome: "committed" as const,
    };
    const repaired = await store.repairAuthoritativeHead({
      scope: regional, expectedRecords: before,
      restoredHead: { scope: regional, revision: "1", snapshot: restoredSnapshot },
      lastSequence: "1", audit, backup,
      leaseToken: { ownerId: lease2.ownerId, generation: lease2.generation },
    });
    assert.equal(repaired, true);
    const after = await store.readEvidence(regional);
    assert.equal((after.head as { revision: string }).revision, "1");
    assert.equal(after.quarantine, null);
    assert.deepEqual(after.checkpoint, before.checkpoint);
    assert.deepEqual(after.journal, before.journal);
    assert.equal((await store.listRepairAudits(regional)).length, 1);
    assert.equal((await store.readRepairBackup("repair-atomic-1"))?.integrity.digestHex, backup.integrity.digestHex);
  } finally {
    store.close();
  }
});

test("controlled repair fault injection rolls back Head, quarantine, backup and audit together", { skip: !available }, async () => {
  let armed = false;
  const regional = { kind: "regional", regionId: 10 } as const;
  const regionalSnapshot = (time: string) => ({ scope: regional, accountedAtGameMicros: time, reservoirs: [] });
  const store = await PlanetaryThermalIndexedDbStore.open({
    databaseName: `thermal-repair-fault-${++databaseCounter}`,
    now: () => 5000,
    faultInjector: point => armed && point === "repair.afterAuditWrite",
  });
  try {
    assert.equal(await store.initialize(regional, regionalSnapshot("0")), true);
    const lease = await store.acquireLease("repair-fault-owner", 5000);
    assert.ok(lease);
    await store.putQuarantine({
      schemaVersion: 1, scope: regional, reason: "test:repair-fault", detectedAtUnixMs: 4900,
    }, { ownerId: lease.ownerId, generation: lease.generation });
    const before = await store.readEvidence(regional);
    const { createThermalRecoveryEvidence } = await import("../src/planetary-simulation/thermal-recovery-evidence.ts");
    const backup = await createThermalRecoveryEvidence(regional, before, 5000);
    const audit = {
      schemaVersion: 1 as const, repairId: "repair-fault-1", scope: regional,
      startedAtUnixMs: 5000, completedAtUnixMs: 5001,
      diagnosticStatus: "missingHead" as const,
      sourceDigestHex: "b".repeat(64), backupDigestHex: backup.integrity.digestHex,
      priorHead: null,
      restoredHead: { revision: "0", snapshot: regionalSnapshot("0"), lastSequence: "0" },
      leaseOwnerId: lease.ownerId, leaseGeneration: lease.generation, outcome: "committed" as const,
    };
    armed = true;
    await assert.rejects(() => store.repairAuthoritativeHead({
      scope: regional, expectedRecords: before,
      restoredHead: { scope: regional, revision: "0", snapshot: regionalSnapshot("0") },
      lastSequence: "0", audit, backup,
      leaseToken: { ownerId: lease.ownerId, generation: lease.generation },
    }));
    armed = false;
    assert.deepEqual(await store.readEvidence(regional), before);
    assert.equal((await store.listRepairAudits(regional)).length, 0);
    assert.equal(await store.readRepairBackup("repair-fault-1"), null);
  } finally {
    store.close();
  }
});

test("recovery evidence archive rejects malformed persisted records without leaking TypeErrors", { skip: !available }, async () => {
  const databaseName = `thermal-evidence-corruption-${++databaseCounter}`;
  const initial = await PlanetaryThermalIndexedDbStore.open({ databaseName });
  assert.equal(await initial.initialize(scope, snapshot("0")), true);
  initial.close();

  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const transaction = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
  const archive = transaction.objectStore("thermalRecoveryEvidence");
  archive.put({
    evidenceId: "malformed-read", scope, scopeKey: "global",
    capturedAtUnixMs: 1, digestHex: "0".repeat(64), bundle: null,
  });
  archive.put({
    evidenceId: "malformed-list", scope, scopeKey: "global",
    capturedAtUnixMs: 2, digestHex: "0".repeat(64), bundle: { scope },
  });
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
  raw.close();

  const reopened = await PlanetaryThermalIndexedDbStore.open({ databaseName });
  try {
    await assert.rejects(
      () => reopened.readRecoveryEvidence("malformed-read"),
      error => error instanceof Error && error.message === "Corrupt recovery evidence archive metadata",
    );
    await assert.rejects(
      () => reopened.listRecoveryEvidence(scope),
      error => error instanceof Error && error.message === "Corrupt recovery evidence archive metadata",
    );
  } finally {
    reopened.close();
  }
});

test("prunes only expired evidence while pinning quarantined scopes and bounding each run", { skip: !available }, async () => {
  const databaseName = `thermal-evidence-retention-${++databaseCounter}`;
  const regional = { kind: "regional", regionId: 7 } as const;
  const regionalSnapshot = { scope: regional, accountedAtGameMicros: "0", reservoirs: [] };
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 1000 });
  const addEvidence = async (evidenceId: string, targetScope: typeof scope | typeof regional, timestamp: number) => {
    const bundle = await createThermalRecoveryEvidence(targetScope, {
      head: null, checkpoint: null, journal: [], quarantine: null,
    }, timestamp);
    assert.equal(await store.putRecoveryEvidence({
      evidenceId, scope: targetScope, capturedAtUnixMs: timestamp,
      digestHex: bundle.integrity.digestHex, bundle,
    }), true);
  };
  try {
    assert.equal(await store.initialize(scope, snapshot("0")), true);
    assert.equal(await store.initialize(regional, regionalSnapshot), true);
    await addEvidence("global-oldest", scope, 10);
    await addEvidence("global-middle", scope, 20);
    await addEvidence("global-newest", scope, 30);
    await addEvidence("regional-old", regional, 10);
    await addEvidence("regional-new", regional, 20);

    const lease = await store.acquireLease("retention-test", 5000);
    assert.ok(lease);
    await store.putQuarantine({
      schemaVersion: 1, scope: regional, reason: "test:retention-pin", detectedAtUnixMs: 40,
    }, { ownerId: lease.ownerId, generation: lease.generation });

    const policy = {
      maxEntries: 3, maxBytes: Number.MAX_SAFE_INTEGER,
      minRetainedPerScope: 1, olderThanUnixMs: 25, maxDeletesPerRun: 1,
    };
    const first = await store.pruneRecoveryEvidence(policy);
    assert.deepEqual(first.deletedEvidenceIds, ["global-oldest"]);
    assert.equal(first.remainingEntries, 4);
    assert.equal(first.overBudget, true);
    assert.deepEqual(first.protectedQuarantinedScopes, ["regional:7"]);

    const second = await store.pruneRecoveryEvidence(policy);
    assert.deepEqual(second.deletedEvidenceIds, ["global-middle"]);
    assert.equal(second.remainingEntries, 3);
    assert.equal(second.overBudget, false);

    assert.equal(await store.readRecoveryEvidence("global-oldest"), null);
    assert.equal(await store.readRecoveryEvidence("global-middle"), null);
    assert.ok(await store.readRecoveryEvidence("global-newest"));
    assert.ok(await store.readRecoveryEvidence("regional-old"));
    assert.ok(await store.readRecoveryEvidence("regional-new"));
    await assert.rejects(() => store.pruneRecoveryEvidence({
      ...policy, maxDeletesPerRun: 1001,
    }));
  } finally {
    store.close();
  }
});

test("IndexedDB migration repairs required indexes and preserves legacy journal and evidence records", { skip: !available }, async () => {
  const databaseName = `thermal-layout-repair-${++databaseCounter}`;
  const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName, 5);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("thermalHeads", { keyPath: "scopeKey" });
      db.createObjectStore("thermalCheckpoints", { keyPath: "scopeKey" });
      db.createObjectStore("thermalJournal", { keyPath: ["scopeKey", "sequence"] });
      db.createObjectStore("thermalRecoveryEvidence", { keyPath: "evidenceId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const seed = legacy.transaction(
    ["thermalHeads", "thermalJournal", "thermalRecoveryEvidence"], "readwrite",
  );
  seed.objectStore("thermalHeads").put({
    scope, scopeKey: "global", revision: "4", snapshot: snapshot("400"), lastSequence: "2",
  });
  seed.objectStore("thermalJournal").put({
    scope, scopeKey: "global", sequence: "2", transactionId: "legacy-journal",
    revision: "4", opening: snapshot("300"), candidate: snapshot("400"),
    batch: { intervalStartGameMicros: "300", intervalEndGameMicros: "400", events: [] },
    committedAtUnixMs: 450,
  });
  seed.objectStore("thermalRecoveryEvidence").put({
    evidenceId: "legacy-evidence", scope, scopeKey: "global",
    capturedAtUnixMs: 460, digestHex: "c".repeat(64), bundle: { legacy: true },
  });
  await new Promise<void>((resolve, reject) => {
    seed.oncomplete = () => resolve();
    seed.onabort = () => reject(seed.error);
    seed.onerror = () => reject(seed.error);
  });
  legacy.close();

  const migrated = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 500 });
  try {
    const loaded = await migrated.load(scope);
    assert.equal(loaded.head?.revision, "4");
    assert.equal(loaded.head?.snapshot.accountedAtGameMicros, "400");
    assert.equal(loaded.journal.length, 1);
    assert.equal(loaded.journal[0]?.transactionId, "legacy-journal");

    const database = migrated["database"];
    const verify = database.transaction(
      ["thermalJournal", "thermalRecoveryEvidence"], "readonly",
    );
    assert.equal(verify.objectStore("thermalJournal").indexNames.contains("byScope"), true);
    assert.equal(verify.objectStore("thermalRecoveryEvidence").indexNames.contains("byScope"), true);
    const evidence = await new Promise<unknown>((resolve, reject) => {
      const request = verify.objectStore("thermalRecoveryEvidence").get("legacy-evidence");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    assert.ok(evidence);
  } finally {
    migrated.close();
  }
});

test("IndexedDB refuses a migration with an incompatible legacy object-store key path", { skip: !available }, async () => {
  const databaseName = `thermal-layout-invalid-${++databaseCounter}`;
  const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(databaseName, 5);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("thermalHeads", { keyPath: "wrongKey" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  legacy.close();
  await assert.rejects(
    () => PlanetaryThermalIndexedDbStore.open({ databaseName }),
    error => error instanceof Error && "code" in error && error.code === "incompatibleSchema",
  );
});

test("IndexedDB integrity audit validates commit and checkpoint chains across persistence stores", { skip: !available }, async () => {
  const store = await createStore();
  try {
    let report = await store.verifyDataIntegrity();
    assert.equal(report.valid, true);
    assert.equal(report.scopesExamined, 1);
    assert.equal(report.headsExamined, 1);
    assert.equal(report.checkpointsExamined, 1);

    assert.equal(await store.commit(commitInput()), true);
    report = await store.verifyDataIntegrity();
    assert.equal(report.valid, true);
    assert.equal(report.journalEntriesExamined, 1);
    assert.equal(report.transactionIdentitiesExamined, 1);

    assert.equal(await store.checkpoint({
      scope, expectedRevision: "1", expectedSequence: "1", createdAtUnixMs: 2000,
    }), true);
    report = await store.verifyDataIntegrity();
    assert.equal(report.valid, true);
    assert.equal(report.journalEntriesExamined, 0);
    assert.equal(report.transactionIdentitiesExamined, 1);
  } finally {
    store.close();
  }
});

test("IndexedDB integrity audit reports journal transaction identity corruption without mutating data", { skip: !available }, async () => {
  const store = await createStore();
  try {
    assert.equal(await store.commit(commitInput()), true);
    const database = store["database"];
    const transaction = database.transaction(["thermalTransactions"], "readwrite");
    const identities = transaction.objectStore("thermalTransactions");
    const current = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const request = identities.get("thermal-tx-1");
      request.onsuccess = () => request.result ? resolve(request.result) : reject(new Error("identity missing"));
      request.onerror = () => reject(request.error);
    });
    identities.put({ ...current, sequence: "9" });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });

    const report = await store.verifyDataIntegrity();
    assert.equal(report.valid, false);
    assert.ok(report.issues.includes("journal-identity-mismatch:thermal-tx-1"));
    const loaded = await store.load(scope);
    assert.equal(loaded.head?.revision, "1");
    assert.equal(loaded.journal.length, 1);
  } finally {
    store.close();
  }
});

test("scope-filtered integrity scans isolate Global and Regional transaction identities", { skip: !available }, async () => {
  const databaseName = `thermal-scope-integrity-${++databaseCounter}`;
  const globalScope = { kind: "global" } as const;
  const regionalA = { kind: "regional", regionId: 11 } as const;
  const regionalB = { kind: "regional", regionId: 22 } as const;
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName });
  try {
    assert.equal(await store.initialize(globalScope, {
      scope: globalScope, accountedAtGameMicros: "0", reservoirs: [],
    }), true);
    assert.equal(await store.initialize(regionalA, {
      scope: regionalA, accountedAtGameMicros: "0", reservoirs: [],
    }), true);
    assert.equal(await store.initialize(regionalB, {
      scope: regionalB, accountedAtGameMicros: "0", reservoirs: [],
    }), true);

    const transaction = store["database"].transaction(["thermalTransactions"], "readwrite");
    transaction.objectStore("thermalTransactions").put({
      transactionId: "orphan-only-in-regional-b",
      scopeKey: "regional:22",
      sequence: "1",
    });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });

    const globalReport = await store.verifyDataIntegrity(globalScope);
    const regionalAReport = await store.verifyDataIntegrity(regionalA);
    const regionalBReport = await store.verifyDataIntegrity(regionalB);
    assert.equal(globalReport.valid, true);
    assert.equal(regionalAReport.valid, true);
    assert.equal(globalReport.transactionIdentitiesExamined, 0);
    assert.equal(regionalAReport.transactionIdentitiesExamined, 0);
    assert.equal(regionalBReport.valid, false);
    assert.equal(regionalBReport.transactionIdentitiesExamined, 1);
    assert.deepEqual(regionalBReport.issues, [
      "orphan-transaction-identity:orphan-only-in-regional-b",
    ]);
  } finally {
    store.close();
  }
});
