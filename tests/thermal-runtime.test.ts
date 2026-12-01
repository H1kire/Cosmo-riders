import test from "node:test";
import assert from "node:assert/strict";
import { createPlanetaryThermalRuntime } from "../src/planetary-simulation/thermal-runtime.ts";
import type { ThermalReservoirSnapshot } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";

const globalSnapshot: ThermalReservoirSnapshot = {
  accountedAtGameMicros: "0", scope: { kind: "global" }, reservoirs: [],
};
const policy = {
  maxStepGameMicros: "10", maxRegionsPerTick: 2, maxEventsPerJob: 8, maxReservoirsPerJob: 4,
};

test("runtime composes scheduler, executor, validator and atomic persistence in order", async () => {
  const order: string[] = [];
  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async readRevision() { order.push("revision"); return "7"; },
      async compareAndCommit({ expectedRevision, candidate }) {
        order.push("cas");
        assert.equal(expectedRevision, "7");
        assert.equal(candidate.accountedAtGameMicros, "10");
        return true;
      },
    },
    async prepareBatch(job) {
      order.push("prepare");
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    executor: {
      async submit({ job, openingSnapshot }) {
        order.push("rust-executor");
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate(_opening, candidate) {
      order.push("rust-validator");
      assert.equal(candidate.accountedAtGameMicros, "10");
    },
  });

  const result = await runtime.tick({
    global: globalSnapshot, regional: [], activeRegionIds: [], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.results.map(item => item.status), ["committed"]);
  assert.deepEqual(order, ["revision", "prepare", "rust-executor", "rust-validator", "cas"]);
  runtime.dispose();
  assert.equal(runtime.isDisposed, true);
});

test("runtime refuses ticks after disposal", async () => {
  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async readRevision() { return "1"; },
      async compareAndCommit() { return true; },
    },
    async prepareBatch(job) {
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    executor: { async submit({ job, openingSnapshot }) { return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros }; } },
    async validateCandidate() {},
  });
  runtime.dispose();
  const result = await runtime.tick({
    global: globalSnapshot, regional: [], activeRegionIds: [], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.deepEqual(result, { ok: false, error: "runtimeDisposed" });
});
