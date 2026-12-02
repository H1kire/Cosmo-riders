import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalPersistenceRuntimeAdapter } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";
import { createPlanetaryThermalRuntime } from "../src/planetary-simulation/thermal-runtime.ts";
import type {
  PlanetaryThermalPersistenceStore,
  ThermalPersistenceCheckpoint,
  ThermalPersistenceCommit,
  ThermalPersistenceHead,
  ThermalPersistenceJournalEntry,
} from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalReservoirSnapshot, ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";

const scope: ThermalScope = { kind: "global" };
const snapshot = (time: string): ThermalReservoirSnapshot => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
const batch = (start: string, end: string) => ({ intervalStartGameMicros: start, intervalEndGameMicros: end, events: [] });

class MemoryStore implements PlanetaryThermalPersistenceStore {
  head: ThermalPersistenceHead | null = null;
  checkpointValue: ThermalPersistenceCheckpoint | null = null;
  journal: ThermalPersistenceJournalEntry[] = [];

  async initialize(target: ThermalScope, initial: ThermalReservoirSnapshot, revision = "0"): Promise<boolean> {
    if (this.head) return false;
    this.head = { scope: target, revision, snapshot: initial };
    this.checkpointValue = { ...this.head, checkpointSequence: "0", createdAtUnixMs: 1, appliedEventIds: [], eventCursors: [] };
    return true;
  }

  async load(_scope?: ThermalScope) {
    return { head: this.head, checkpoint: this.checkpointValue, journal: [...this.journal] };
  }

  async commit(input: ThermalPersistenceCommit): Promise<boolean> {
    if (!this.head || input.expectedRevision !== this.head.revision
        || JSON.stringify(input.opening) !== JSON.stringify(this.head.snapshot)
        || this.journal.some(entry => entry.transactionId === input.transactionId)) return false;
    const known = new Set(this.checkpointValue?.appliedEventIds ?? []);
    for (const entry of this.journal) {
      for (const id of entry.appliedEventIds ?? entry.batch.sourceEventIds ?? []) known.add(id);
    }
    const sourceIds = input.batch.sourceEventIds ?? [];
    if (sourceIds.some(id => known.has(id)) || new Set(sourceIds).size !== sourceIds.length) return false;
    const nextRevision = (BigInt(this.head.revision) + 1n).toString();
    const sequence = (BigInt(this.checkpointValue?.checkpointSequence ?? "0")
      + BigInt(this.journal.length) + 1n).toString();
    this.journal.push({
      transactionId: input.transactionId, sequence, scope: input.scope,
      previousRevision: this.head.revision, nextRevision, batch: input.batch,
      snapshot: input.candidate, committedAtUnixMs: 2, appliedEventIds: sourceIds,
    });
    this.head = { scope: input.scope, revision: nextRevision, snapshot: input.candidate };
    return true;
  }

  async checkpoint(input: { scope: ThermalScope; expectedRevision: string; expectedSequence: string; createdAtUnixMs: number }): Promise<boolean> {
    if (!this.head || this.head.revision !== input.expectedRevision) return false;
    const applied = new Set(this.checkpointValue?.appliedEventIds ?? []);
    for (const entry of this.journal) {
      if (BigInt(entry.sequence) <= BigInt(input.expectedSequence)) {
        for (const id of entry.appliedEventIds ?? entry.batch.sourceEventIds ?? []) applied.add(id);
      }
    }
    const cursorEntries = this.journal
      .filter(entry => BigInt(entry.sequence) <= BigInt(input.expectedSequence) && entry.batch.nextEventCursors !== undefined)
      .sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : 0);
    const latestCursors = cursorEntries.length > 0
      ? cursorEntries[cursorEntries.length - 1].batch.nextEventCursors!
      : this.checkpointValue?.eventCursors ?? [];
    this.checkpointValue = { ...this.head, checkpointSequence: input.expectedSequence, createdAtUnixMs: input.createdAtUnixMs, appliedEventIds: [...applied].sort(), eventCursors: latestCursors };
    this.journal = this.journal.filter(entry => BigInt(entry.sequence) > BigInt(input.expectedSequence));
    return true;
  }
}

test("runtime persistence adapter initializes and validates checkpoint-journal recovery", async () => {
  const store = new MemoryStore();
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, { createTransactionId: () => "tx-1", now: () => 99 });
  assert.equal(await adapter.initialize(scope, snapshot("0")), true);
  assert.equal(await adapter.readRevision(scope, snapshot("0")), "0");
  const recovered = await adapter.loadRecovered(scope);
  assert.equal(recovered.lastSequence, "0");
  assert.equal(recovered.replayedEntries, 0);
  assert.deepEqual(recovered.appliedEventIds, []);
  assert.deepEqual(recovered.eventCursors, []);
});

test("adapter commits batch with snapshot and returns recovered authoritative head", async () => {
  const store = new MemoryStore();
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, { createTransactionId: () => "tx-2" });
  await adapter.initialize(scope, snapshot("0"));
  assert.equal(await adapter.compareAndCommit({
    scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("10"), batch: batch("0", "10"),
  }), true);
  const recovered = await adapter.loadRecovered(scope);
  assert.equal(recovered.revision, "1");
  assert.equal(recovered.snapshot.accountedAtGameMicros, "10");
  assert.equal(recovered.lastSequence, "1");
  assert.equal(recovered.replayedEntries, 1);
});

test("adapter rejects stale opening and does not publish corrupted head", async () => {
  const store = new MemoryStore();
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, { createTransactionId: () => "tx-3" });
  await adapter.initialize(scope, snapshot("0"));
  assert.equal(await adapter.readRevision(scope, snapshot("5")), null);
  store.head = { scope, revision: "8", snapshot: snapshot("8") };
  await assert.rejects(() => adapter.loadRecovered(scope), /thermalPersistenceHeadDoesNotMatchJournal/);
});

test("adapter checkpoints recovered revision and sequence", async () => {
  const store = new MemoryStore();
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, { createTransactionId: () => "tx-4", now: () => 123 });
  await adapter.initialize(scope, snapshot("0"));
  await adapter.compareAndCommit({
    scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("10"), batch: batch("0", "10"),
  });
  assert.equal(await adapter.createCheckpoint(scope), true);
  const loaded = await store.load(scope);
  assert.equal(loaded.checkpoint?.revision, "1");
  assert.equal(loaded.checkpoint?.checkpointSequence, "1");
  assert.equal(loaded.journal.length, 0);
});

test("composed thermal runtime persists a validated tick through the IndexedDB adapter contract", async () => {
  const store = new MemoryStore();
  const persistence = new PlanetaryThermalPersistenceRuntimeAdapter(store, { createTransactionId: () => "runtime-tick-1" });
  await persistence.initialize(scope, snapshot("0"));
  const runtime = createPlanetaryThermalRuntime({
    policy: { maxStepGameMicros: "10", maxRegionsPerTick: 1, maxEventsPerJob: 4, maxReservoirsPerJob: 2 },
    persistence,
    async prepareBatch(job) { return batch(job.intervalStartGameMicros, job.intervalEndGameMicros); },
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate(_opening, candidate) {
      assert.equal(candidate.accountedAtGameMicros, "10");
    },
  });
  const result = await runtime.tick({
    global: snapshot("0"), regional: [], activeRegionIds: [],
    targetGameMicros: "10", previousRegionCursor: null,
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.results[0]?.status, "committed");
  const recovered = await persistence.loadRecovered(scope);
  assert.equal(recovered.revision, "1");
  assert.equal(recovered.snapshot.accountedAtGameMicros, "10");
  runtime.dispose();
});


test("adapter restores source event identities and preserves them through checkpoint compaction", async () => {
  const store = new MemoryStore();
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, { createTransactionId: () => "event-tx" });
  await adapter.initialize(scope, snapshot("0"));
  const eventBatch = {
    intervalStartGameMicros: "0", intervalEndGameMicros: "10",
    events: [{ eventId: "volcanic-event-7:0", sequence: "1", occurredAtGameMicros: "5", process: "other" as const, sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1 }],
    sourceEventIds: ["volcanic-event-7"],
    nextEventCursors: [{ eventTypeId: "volcanic", nextBucketIndex: "9" }],
  };
  assert.equal(await adapter.compareAndCommit({
    scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("10"), batch: eventBatch,
  }), true);
  assert.deepEqual((await adapter.loadRecovered(scope)).appliedEventIds, ["volcanic-event-7"]);
  assert.deepEqual((await adapter.loadRecovered(scope)).eventCursors, [{ eventTypeId: "volcanic", nextBucketIndex: "9" }]);
  assert.equal(await adapter.createCheckpoint(scope), true);
  assert.deepEqual((await adapter.loadRecovered(scope)).appliedEventIds, ["volcanic-event-7"]);
  assert.deepEqual((await adapter.loadRecovered(scope)).eventCursors, [{ eventTypeId: "volcanic", nextBucketIndex: "9" }]);
  assert.equal(await adapter.compareAndCommit({
    scope, expectedRevision: "1", opening: snapshot("10"), candidate: snapshot("20"),
    batch: {
      intervalStartGameMicros: "10", intervalEndGameMicros: "20",
      events: [{ eventId: "volcanic-event-7:0", sequence: "1", occurredAtGameMicros: "15", process: "other", sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1 }],
      sourceEventIds: ["volcanic-event-7"],
    },
  }), false);
});


test("multi-scope runtime commits each scope's event identity and cursor with its own recovered snapshot", async () => {
  const scopes: ThermalScope[] = [
    { kind: "global" },
    { kind: "regional", regionId: 2 },
    { kind: "regional", regionId: 9 },
  ];
  const adapters = new Map<string, PlanetaryThermalPersistenceRuntimeAdapter>();
  const key = (target: ThermalScope) => target.kind === "global" ? "global" : `regional:${target.regionId}`;
  for (const target of scopes) {
    const store = new MemoryStore();
    const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
      createTransactionId: () => `tx-${key(target)}`,
    });
    await adapter.initialize(target, { scope: target, accountedAtGameMicros: "0", reservoirs: [] });
    adapters.set(key(target), adapter);
  }
  const persistence = {
    async loadRecovered(target: ThermalScope) {
      const adapter = adapters.get(key(target));
      assert.ok(adapter);
      return adapter.loadRecovered(target);
    },
    async readRevision(target: ThermalScope, opening: ThermalReservoirSnapshot) {
      const adapter = adapters.get(key(target));
      assert.ok(adapter);
      return adapter.readRevision(target, opening);
    },
    async compareAndCommit(input: Parameters<PlanetaryThermalPersistenceRuntimeAdapter["compareAndCommit"]>[0]) {
      const adapter = adapters.get(key(input.scope));
      assert.ok(adapter);
      return adapter.compareAndCommit(input);
    },
  };
  const runtime = createPlanetaryThermalRuntime({
    policy: { maxStepGameMicros: "10", maxRegionsPerTick: 2, maxEventsPerJob: 4, maxReservoirsPerJob: 2 },
    persistence,
    async prepareBatch(job) {
      return batch(job.intervalStartGameMicros, job.intervalEndGameMicros);
    },
    eventModelForScope(job) {
      const id = key(job.scope);
      return {
        planetSeed: "44",
        definitions: [{ eventTypeId: `event-${id}`, cadenceGameMicros: "1", importance: "significant" }],
        schedulingBudget: { maxDefinitions: 1, maxSignificantEventsPerDefinition: 1 },
        maxSourceEvents: 1,
        maxTransferEvents: 1,
        resolveEffects() {
          return [{
            process: "other",
            sourceReservoirId: "reservoir-a",
            destinationReservoirId: "reservoir-b",
            energyJ: 1,
          }];
        },
      };
    },
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate() {},
  });

  try {
    const opening = (target: ThermalScope): ThermalReservoirSnapshot => ({
      scope: target, accountedAtGameMicros: "0", reservoirs: [],
    });
    const result = await runtime.tick({
      global: opening(scopes[0]!),
      regional: [opening(scopes[1]!), opening(scopes[2]!)],
      activeRegionIds: [2, 9],
      targetGameMicros: "10",
      previousRegionCursor: null,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value.results.map(item => item.status), ["committed", "committed", "committed"]);

    const recovered = await Promise.all(scopes.map(async target => {
      const adapter = adapters.get(key(target))!;
      return adapter.loadRecovered(target);
    }));
    assert.deepEqual(recovered.map(item => item.revision), ["1", "1", "1"]);
    assert.deepEqual(recovered.map(item => item.snapshot.accountedAtGameMicros), ["10", "10", "10"]);
    for (const item of recovered) {
      assert.equal(item.appliedEventIds.length, 1);
      assert.equal(item.eventCursors.length, 1);
    }
    assert.equal(new Set(recovered.map(item => item.appliedEventIds[0])).size, 3);
  } finally {
    runtime.dispose();
    for (const adapter of adapters.values()) adapter.close();
  }
});
