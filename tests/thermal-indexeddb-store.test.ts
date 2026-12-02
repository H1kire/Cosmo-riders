import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalIndexedDbStore, type ThermalIndexedDbFaultPoint } from "../src/planetary-simulation/thermal-indexeddb-store.ts";
import type { ThermalPersistenceCommit } from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalTransferEvent } from "../src/planetary-simulation/contracts/thermal-transfer.ts";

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
