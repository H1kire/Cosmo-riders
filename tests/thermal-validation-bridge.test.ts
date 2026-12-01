import test from "node:test";
import assert from "node:assert/strict";
import { ThermalSnapshotValidationError } from "../src/wasm/planetary/thermal-validation-types.ts";

test("Rust thermal validation errors preserve structured paths and codes", () => {
  const error = new ThermalSnapshotValidationError([
    { path: "reservoirs[0].massKg", code: "massInvalid", message: "Reservoir mass must be finite and greater than zero." },
  ]);
  assert.equal(error.name, "ThermalSnapshotValidationError");
  assert.match(error.message, /reservoirs\[0\]\.massKg \[massInvalid\]/);
});
