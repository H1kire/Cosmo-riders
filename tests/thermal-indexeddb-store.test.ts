import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalIndexedDbStore } from "../src/planetary-simulation/thermal-indexeddb-store.ts";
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
async function createStore() {
  const store = await PlanetaryThermalIndexedDbStore.open({
    databaseName: `thermal-test-${++databaseCounter}`,
    now: () => 1234,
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
