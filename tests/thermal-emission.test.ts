import test from "node:test";
import assert from "node:assert/strict";
import { thermalEmissionForSurface } from "../src/rendering/materials/thermal-emission.ts";

test("ordinary planetary temperatures produce negligible visible incandescence", () => {
  const emission = thermalEmissionForSurface(300);
  assert.ok(emission);
  assert.ok(emission.emissiveIntensity < 1e-20);
});

test("hot material follows a red-to-brighter blackbody progression", () => {
  const cool = thermalEmissionForSurface(800);
  const reference = thermalEmissionForSurface(1000);
  const hot = thermalEmissionForSurface(1500);
  assert.ok(cool && reference && hot);
  assert.ok(cool.emissive[0] > cool.emissive[1]);
  assert.ok(cool.emissive[1] > cool.emissive[2]);
  assert.ok(cool.emissiveIntensity > 0);
  assert.ok(cool.emissiveIntensity < reference.emissiveIntensity);
  assert.ok(hot.emissiveIntensity > reference.emissiveIntensity);
  assert.ok(hot.emissive[1] > cool.emissive[1]);
});

test("emissivity scales radiated intensity without changing blackbody color", () => {
  const full = thermalEmissionForSurface(1200, 1);
  const half = thermalEmissionForSurface(1200, 0.5);
  const zero = thermalEmissionForSurface(1200, 0);
  assert.ok(full && half && zero);
  assert.deepEqual(half.emissive, full.emissive);
  assert.equal(half.emissiveIntensity, full.emissiveIntensity * 0.5);
  assert.equal(zero.emissiveIntensity, 0);
});

test("thermal emission rejects invalid absolute temperatures and emissivity", () => {
  assert.equal(thermalEmissionForSurface(0), null);
  assert.equal(thermalEmissionForSurface(-1), null);
  assert.equal(thermalEmissionForSurface(Number.NaN), null);
  assert.equal(thermalEmissionForSurface(1000, -0.1), null);
  assert.equal(thermalEmissionForSurface(1000, 1.1), null);
});
