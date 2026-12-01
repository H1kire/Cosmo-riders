import test from "node:test";
import assert from "node:assert/strict";
import { planDeterministicPlanetaryEvents } from "../src/planetary-simulation/contracts/deterministic-event-scheduler.ts";

const budget = { maxDefinitions: 8, maxSignificantEventsPerDefinition: 2 };

test("event schedule is deterministic for the same seed, scope and interval", () => {
  const input = {
    planetSeed: "18446744073709551615",
    scope: { kind: "regional" as const, regionId: 17 },
    intervalStartGameMicros: "0",
    intervalEndGameMicros: "1000",
    definitions: [
      { eventTypeId: "storm", cadenceGameMicros: "100", importance: "significant" as const },
      { eventTypeId: "minor-cloud-cycle", cadenceGameMicros: "10", importance: "background" as const },
    ],
    budget,
  };
  const first = planDeterministicPlanetaryEvents(input);
  const second = planDeterministicPlanetaryEvents(input);
  assert.deepEqual(first, second);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.plan.events.length, 2);
  assert.equal(first.plan.deferredSignificantOccurrences, "8");
  assert.equal(first.plan.backgroundAggregates.length, 1);
  assert.ok(BigInt(first.plan.backgroundAggregates[0].count) > 90n);
  assert.ok(first.plan.events.every(event =>
    BigInt(event.occurredAtGameMicros) > 0n && BigInt(event.occurredAtGameMicros) <= 1000n));
});

test("significant event cursors resume without duplicating prior occurrences", () => {
  const base = {
    planetSeed: "42",
    scope: { kind: "global" as const },
    intervalStartGameMicros: "0",
    intervalEndGameMicros: "1000",
    definitions: [{ eventTypeId: "eruption", cadenceGameMicros: "10", importance: "significant" as const }],
    budget: { maxDefinitions: 2, maxSignificantEventsPerDefinition: 3 },
  };
  const first = planDeterministicPlanetaryEvents(base);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const cursor = first.plan.cursors;
  assert.equal(cursor.length, 1);
  assert.equal(first.plan.events.length, 3);

  const resumed = planDeterministicPlanetaryEvents({ ...base, cursors: cursor });
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  const previousIds = new Set(first.plan.events.map(event => event.eventId));
  assert.ok(resumed.plan.events.every(event => !previousIds.has(event.eventId)));
  assert.ok(BigInt(resumed.plan.events[0].bucketIndex) > BigInt(first.plan.events[first.plan.events.length - 1].bucketIndex));
});

test("background events are aggregated arithmetically across long intervals", () => {
  const result = planDeterministicPlanetaryEvents({
    planetSeed: "7",
    scope: { kind: "regional", regionId: 0 },
    intervalStartGameMicros: "0",
    intervalEndGameMicros: "1000000000000000000000",
    definitions: [{ eventTypeId: "dust", cadenceGameMicros: "1", importance: "background" }],
    budget: { maxDefinitions: 1, maxSignificantEventsPerDefinition: 1 },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.events.length, 0);
  assert.ok(BigInt(result.plan.backgroundAggregates[0].count) > 10n ** 20n - 1n);
});

test("invalid definitions, duplicate streams and invalid cursors are rejected", () => {
  const base = {
    planetSeed: "1",
    scope: { kind: "global" as const },
    intervalStartGameMicros: "0",
    intervalEndGameMicros: "100",
    budget,
  };
  assert.deepEqual(planDeterministicPlanetaryEvents({
    ...base, definitions: [{ eventTypeId: "x", cadenceGameMicros: "0", importance: "significant" }],
  }), { ok: false, error: "invalidDefinition" });
  assert.deepEqual(planDeterministicPlanetaryEvents({
    ...base, definitions: [
      { eventTypeId: "x", cadenceGameMicros: "10", importance: "significant" },
      { eventTypeId: "x", cadenceGameMicros: "20", importance: "background" },
    ],
  }), { ok: false, error: "duplicateEventType" });
  assert.deepEqual(planDeterministicPlanetaryEvents({
    ...base,
    definitions: [{ eventTypeId: "x", cadenceGameMicros: "10", importance: "significant" }],
    cursors: [{ eventTypeId: "missing", nextBucketIndex: "1" }],
  }), { ok: false, error: "invalidCursor" });
});

test("planet seed and region identity produce independent deterministic streams", () => {
  const input = {
    planetSeed: "123",
    scope: { kind: "regional" as const, regionId: 1 },
    intervalStartGameMicros: "0",
    intervalEndGameMicros: "100",
    definitions: [{ eventTypeId: "storm", cadenceGameMicros: "100", importance: "significant" as const }],
    budget,
  };
  const one = planDeterministicPlanetaryEvents(input);
  const otherRegion = planDeterministicPlanetaryEvents({ ...input, scope: { kind: "regional", regionId: 2 } });
  const otherSeed = planDeterministicPlanetaryEvents({ ...input, planetSeed: "124" });
  assert.equal(one.ok, true);
  assert.equal(otherRegion.ok, true);
  assert.equal(otherSeed.ok, true);
  if (!one.ok || !otherRegion.ok || !otherSeed.ok) return;
  assert.notEqual(one.plan.events[0].eventId, otherRegion.plan.events[0].eventId);
  assert.notEqual(one.plan.events[0].eventId, otherSeed.plan.events[0].eventId);
});
