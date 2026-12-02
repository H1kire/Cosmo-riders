import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalIndexedDbStore } from "../src/planetary-simulation/thermal-indexeddb-store.ts";
import type { ThermalPersistenceCommit } from "../src/planetary-simulation/contracts/thermal-persistence.ts";

const available = typeof globalThis.indexedDB !== "undefined";
let dbCounter = 0;
const scope = { kind: "global" } as const;
const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
const input = (token?: { ownerId: string; generation: string }): ThermalPersistenceCommit => ({
  transactionId: "lease-test-commit", scope, expectedRevision: "0",
  opening: snapshot("0"), candidate: snapshot("10"),
  batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
  ...(token ? { leaseToken: token } : {}),
});

test("cross-tab lease grants one owner and rejects a competing live owner", { skip: !available }, async () => {
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName: `lease-test-${++dbCounter}`, now: () => 1000 });
  try {
    const first = await store.acquireLease("tab-a", 5000);
    assert.ok(first);
    assert.equal(await store.acquireLease("tab-b", 5000), null);
    assert.equal(await store.renewLease({ ownerId: "tab-a", generation: first.generation }, 5000) !== null, true);
  } finally { store.close(); }
});

test("expired lease can be taken over with a higher fencing generation", { skip: !available }, async () => {
  let now = 1000;
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName: `lease-test-${++dbCounter}`, now: () => now });
  try {
    const first = await store.acquireLease("tab-a", 2000);
    assert.ok(first);
    now = 3001;
    const second = await store.acquireLease("tab-b", 2000);
    assert.ok(second);
    assert.equal(BigInt(second.generation) > BigInt(first.generation), true);
    assert.equal(await store.renewLease({ ownerId: first.ownerId, generation: first.generation }, 2000), null);
  } finally { store.close(); }
});

test("lease fencing is checked inside the same transaction as thermal commit", { skip: !available }, async () => {
  let now = 1000;
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName: `lease-test-${++dbCounter}`, now: () => now });
  try {
    assert.equal(await store.initialize(scope, snapshot("0")), true);
    const first = await store.acquireLease("tab-a", 2000);
    assert.ok(first);
    now = 3001;
    const second = await store.acquireLease("tab-b", 2000);
    assert.ok(second);
    assert.equal(await store.commit(input({ ownerId: first.ownerId, generation: first.generation })), false);
    assert.equal(await store.commit({ ...input({ ownerId: second.ownerId, generation: second.generation }), transactionId: "new-owner-commit" }), true);
    assert.equal((await store.load(scope)).head?.revision, "1");
  } finally { store.close(); }
});

test("only the matching owner and generation can release a lease", { skip: !available }, async () => {
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName: `lease-test-${++dbCounter}`, now: () => 1000 });
  try {
    const lease = await store.acquireLease("tab-a", 5000);
    assert.ok(lease);
    assert.equal(await store.releaseLease({ ownerId: "tab-b", generation: lease.generation }), false);
    assert.equal(await store.releaseLease({ ownerId: lease.ownerId, generation: lease.generation }), true);
    const next = await store.acquireLease("tab-b", 5000);
    assert.ok(next);
    assert.equal(BigInt(next.generation) > BigInt(lease.generation), true);
  } finally { store.close(); }
});


test("lease status distinguishes free, locally owned, remotely owned, and expired records", { skip: !available }, async () => {
  let now = 1000;
  const store = await PlanetaryThermalIndexedDbStore.open({ databaseName: `lease-status-test-${++dbCounter}`, now: () => now });
  try {
    assert.deepEqual(await store.getLeaseStatus("tab-a"), { state: "free", lease: null });
    const lease = await store.acquireLease("tab-a", 2000);
    assert.ok(lease);
    assert.equal((await store.getLeaseStatus("tab-a")).state, "ownedByThisTab");
    assert.equal((await store.getLeaseStatus("tab-b")).state, "ownedByAnotherTab");
    now = 3001;
    const expired = await store.getLeaseStatus("tab-b");
    assert.equal(expired.state, "expired");
    if (expired.state === "expired") assert.equal(expired.lease.generation, lease.generation);
  } finally { store.close(); }
});
