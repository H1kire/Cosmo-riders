import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalCoordinator } from "../src/planetary-simulation/thermal-coordinator.ts";
import type { ThermalReservoirSnapshot } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";

const snapshot = (kind: "global" | "regional", time: string, regionId = 0): ThermalReservoirSnapshot => ({
  accountedAtGameMicros: time,
  scope: kind === "global" ? { kind: "global" } : { kind: "regional", regionId },
  reservoirs: [],
});

const policy = {
  maxStepGameMicros: "10", maxRegionsPerTick: 2, maxEventsPerJob: 8, maxReservoirsPerJob: 4,
};

test("coordinator plans, validates and compare-and-commits jobs in scheduler order", async () => {
  const global = snapshot("global", "0");
  const regional = [snapshot("regional", "0", 3), snapshot("regional", "0", 8)];
  const commits: string[] = [];
  const coordinator = new PlanetaryThermalCoordinator(policy, {
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async readRevision(_scope, opening) { assert.equal(opening.accountedAtGameMicros, "0"); return "4"; },
    async prepareBatch(job) {
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    async validateCandidate(_opening, candidate, job) {
      assert.equal(candidate.accountedAtGameMicros, job.intervalEndGameMicros);
    },
    async compareAndCommit({ scope, expectedRevision }) {
      assert.equal(expectedRevision, "4");
      commits.push(scope.kind === "global" ? "global" : "regional:" + scope.regionId);
      return true;
    },
  });

  const result = await coordinator.run({
    global, regional, activeRegionIds: [3, 8], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.results.map(x => x.scopeKey), ["global", "regional:3", "regional:8"]);
  assert.deepEqual(result.value.results.map(x => x.status), ["committed", "committed", "committed"]);
  assert.deepEqual(commits, ["global", "regional:3", "regional:8"]);
});

test("coordinator refuses persistence when authoritative revision compare-and-swap fails", async () => {
  const global = snapshot("global", "0");
  const coordinator = new PlanetaryThermalCoordinator(policy, {
    executor: { async submit({ job, openingSnapshot }) { return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros }; } },
    async readRevision(_scope, opening) { assert.equal(opening.accountedAtGameMicros, "0"); return "9"; },
    async prepareBatch(job) { return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] }; },
    async validateCandidate() {},
    async compareAndCommit() { return false; },
  });
  const result = await coordinator.run({
    global, regional: [], activeRegionIds: [], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.results[0].status, "rejected");
  assert.match(result.value.results[0].status === "rejected" ? result.value.results[0].reason : "", /authoritativeRevisionChanged/);
});

test("coordinator rejects an opening snapshot that is no longer authoritative", async () => {
  const global = snapshot("global", "0");
  let submitted = false;
  const coordinator = new PlanetaryThermalCoordinator(policy, {
    executor: { async submit() { submitted = true; return global; } },
    async readRevision() { return null; },
    async prepareBatch(job) { return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] }; },
    async validateCandidate() {},
    async compareAndCommit() { return true; },
  });
  const result = await coordinator.run({
    global, regional: [], activeRegionIds: [], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(submitted, false);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.results[0].status, "rejected");
  assert.match(result.value.results[0].status === "rejected" ? result.value.results[0].reason : "", /openingSnapshotStale/);
});
