import test from "node:test";
import assert from "node:assert/strict";
import { isThermalWorkerResultCurrent, thermalScopeKey } from "../src/planetary-simulation/thermal-worker-protocol.ts";

test("thermal scope keys distinguish Global and Regional jobs", () => {
  assert.equal(thermalScopeKey({ kind: "global" }), "global");
  assert.equal(thermalScopeKey({ kind: "regional", regionId: 42 }), "regional:42");
});

test("worker result is current only for exact scope and revision", () => {
  const response = { scopeKey: "regional:7", snapshotRevision: "19" };
  assert.equal(isThermalWorkerResultCurrent(response, response), true);
  assert.equal(isThermalWorkerResultCurrent(response, { scopeKey: "global", snapshotRevision: "19" }), false);
  assert.equal(isThermalWorkerResultCurrent(response, { scopeKey: "regional:7", snapshotRevision: "20" }), false);
});
