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


test("coordinator preserves successful scopes when one Regional CAS fails and allows an isolated retry", async () => {
  const heads = new Map<string, { time: string; revision: string }>([
    ["global", { time: "0", revision: "0" }],
    ["regional:3", { time: "0", revision: "0" }],
    ["regional:8", { time: "0", revision: "0" }],
  ]);
  const firstAttempt: string[] = [];
  const committed = new Set<string>();
  let failRegion3Once = true;
  const key = (scope: { kind: "global" | "regional"; regionId?: number }) =>
    scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
  const makeCoordinator = () => new PlanetaryThermalCoordinator(policy, {
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async readRevision(scope, opening) {
      const head = heads.get(key(scope));
      return head && head.time === opening.accountedAtGameMicros ? head.revision : null;
    },
    async prepareBatch(job) {
      return {
        intervalStartGameMicros: job.intervalStartGameMicros,
        intervalEndGameMicros: job.intervalEndGameMicros,
        events: [],
      };
    },
    async validateCandidate(_opening, candidate, job) {
      assert.equal(candidate.accountedAtGameMicros, job.intervalEndGameMicros);
    },
    async compareAndCommit({ scope, expectedRevision, candidate }) {
      const id = key(scope);
      firstAttempt.push(id);
      if (id === "regional:3" && failRegion3Once) {
        failRegion3Once = false;
        return false;
      }
      const current = heads.get(id);
      if (!current || current.revision !== expectedRevision) return false;
      heads.set(id, { time: candidate.accountedAtGameMicros, revision: (BigInt(expectedRevision) + 1n).toString() });
      committed.add(id);
      return true;
    },
  });

  const coordinator = makeCoordinator();
  const initial = await coordinator.run({
    global: snapshot("global", "0"),
    regional: [snapshot("regional", "0", 3), snapshot("regional", "0", 8)],
    activeRegionIds: [3, 8],
    targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(initial.ok, true);
  if (!initial.ok) return;
  assert.deepEqual(initial.value.results.map(item => item.status), ["committed", "rejected", "committed"]);
  assert.deepEqual([...committed].sort(), ["global", "regional:8"]);
  assert.deepEqual(heads.get("global"), { time: "10", revision: "1" });
  assert.deepEqual(heads.get("regional:8"), { time: "10", revision: "1" });
  assert.deepEqual(heads.get("regional:3"), { time: "0", revision: "0" });

  // Retry from the exact authoritative heads: successful scopes are already at target,
  // so only the rejected Regional scope receives another job.
  const retry = await coordinator.run({
    global: snapshot("global", "10"),
    regional: [snapshot("regional", "0", 3), snapshot("regional", "10", 8)],
    activeRegionIds: [3, 8],
    targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(retry.ok, true);
  if (!retry.ok) return;
  assert.deepEqual(retry.value.plan.jobs.map(job => key(job.scope)), ["regional:3"]);
  assert.deepEqual(retry.value.results.map(item => item.status), ["committed"]);
  assert.deepEqual(heads.get("regional:3"), { time: "10", revision: "1" });
  assert.deepEqual(heads.get("global"), { time: "10", revision: "1" });
  assert.deepEqual(heads.get("regional:8"), { time: "10", revision: "1" });
  assert.equal(firstAttempt.filter(item => item === "global").length, 1);
  assert.equal(firstAttempt.filter(item => item === "regional:8").length, 1);
});

test("coordinator rejects overlapping or regressing scope intervals before committing", async () => {
  const global = snapshot("global", "10");
  const regional = [snapshot("regional", "20", 4)];
  let commits = 0;
  const coordinator = new PlanetaryThermalCoordinator(policy, {
    executor: { async submit({ job, openingSnapshot }) {
      return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
    } },
    async readRevision() { return "0"; },
    async prepareBatch(job) {
      return {
        intervalStartGameMicros: job.intervalStartGameMicros,
        intervalEndGameMicros: job.intervalEndGameMicros,
        events: [],
      };
    },
    async validateCandidate() {},
    async compareAndCommit() { commits++; return true; },
  });
  const result = await coordinator.run({
    global, regional, activeRegionIds: [4], targetGameMicros: "30",
    previousRegionCursor: null,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.plan.jobs.map(job => [
    job.intervalStartGameMicros, job.intervalEndGameMicros,
  ]), [["10", "20"], ["20", "30"]]);
  assert.equal(commits, 2);
});


test("coordinator returns completed commits alongside a sibling job aborted mid-tick", async () => {
  const controller = new AbortController();
  const global = snapshot("global", "0");
  const regional = [snapshot("regional", "0", 6)];
  const commits: string[] = [];
  const coordinator = new PlanetaryThermalCoordinator(policy, {
    executor: {
      async submit({ job, openingSnapshot, signal }) {
        if (job.scope.kind === "regional") {
          await new Promise<never>((_resolve, reject) => {
            if (signal?.aborted) reject(new DOMException("aborted", "AbortError"));
            else signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async readRevision() { return "0"; },
    async prepareBatch(job) {
      return {
        intervalStartGameMicros: job.intervalStartGameMicros,
        intervalEndGameMicros: job.intervalEndGameMicros,
        events: [],
      };
    },
    async validateCandidate() {},
    async compareAndCommit({ scope }) {
      commits.push(scope.kind === "global" ? "global" : `regional:${scope.regionId}`);
      if (scope.kind === "global") controller.abort();
      return true;
    },
  });

  const result = await coordinator.run({
    global, regional, activeRegionIds: [6], targetGameMicros: "10",
    previousRegionCursor: null, signal: controller.signal,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(commits, ["global"]);
  assert.deepEqual(result.value.results.map(item => item.status), ["committed", "rejected"]);
  assert.equal(result.value.results[0]?.scopeKey, "global");
  assert.equal(result.value.results[1]?.scopeKey, "regional:6");
  assert.equal(result.value.results[1]?.status === "rejected" ? result.value.results[1].reason : "", "aborted");
});
