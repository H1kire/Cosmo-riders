import test from "node:test";
import assert from "node:assert/strict";
import { resolveRegionalThermalEmissions } from "../src/rendering/materials/regional-thermal-emission.ts";
import type { ThermalReservoirSnapshot } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";

function snapshot(regionId: number, reservoirs: ThermalReservoirSnapshot["reservoirs"]): ThermalReservoirSnapshot {
  return { accountedAtGameMicros: "0", scope: { kind: "regional", regionId }, reservoirs };
}
const reservoir = (kind: "surfaceSolid" | "surfaceLiquid" | "atmosphere" | "subsurface", temperatureK: number, massKg = 1, cp = 1) =>
  ({ reservoirId: kind + temperatureK, kind, massKg, specificHeatCapacityJPerKgK: cp, temperatureK, referenceTemperatureK: 0 });

test("regional thermal snapshots map explicitly to stable geodesic tile keys", () => {
  const result = resolveRegionalThermalEmissions(
    [snapshot(7, [reservoir("surfaceSolid", 1200)])],
    [{ regionId: 7, tileKeys: ["3:root", "3:0", "3:1"] }],
  );
  assert.equal(result.mappedRegions, 1);
  assert.equal(result.emissions.size, 3);
  assert.equal(result.emissions.get("3:root"), result.emissions.get("3:0"));
  assert.ok((result.emissions.get("3:root")?.emissiveIntensity ?? 0) > 0);
});

test("regional surface temperature is heat-capacity weighted and excludes atmosphere and subsurface", () => {
  const result = resolveRegionalThermalEmissions(
    [snapshot(2, [
      reservoir("surfaceSolid", 300, 3, 2),
      reservoir("surfaceLiquid", 900, 1, 6),
      reservoir("atmosphere", 4000),
      reservoir("subsurface", 5000),
    ])],
    [{ regionId: 2, tileKeys: ["0:root"] }],
  );
  const expected = (300 * 6 + 900 * 6) / 12;
  const reference = resolveRegionalThermalEmissions(
    [snapshot(2, [reservoir("surfaceSolid", expected)])],
    [{ regionId: 2, tileKeys: ["0:root"] }],
  );
  assert.deepEqual(result.emissions.get("0:root"), reference.emissions.get("0:root"));
  assert.equal(result.ignoredReservoirs, 2);
});

test("missing bindings and regions without surface reservoirs are reported without invented temperatures", () => {
  const result = resolveRegionalThermalEmissions(
    [snapshot(1, [reservoir("atmosphere", 900)]), snapshot(2, [reservoir("surfaceSolid", 500)])],
    [{ regionId: 1, tileKeys: ["0:root"] }],
  );
  assert.equal(result.emissions.size, 0);
  assert.equal(result.regionsWithoutSurfaceReservoirs, 1);
  assert.equal(result.unmappedRegions, 1);
});

test("regional thermal mapping rejects ambiguous ownership and invalid snapshots", () => {
  const input = [snapshot(1, [reservoir("surfaceSolid", 700)])];
  assert.throws(() => resolveRegionalThermalEmissions(input, [
    { regionId: 1, tileKeys: ["0:root"] }, { regionId: 2, tileKeys: ["0:root"] },
  ]), /multiple thermal regions/);
  assert.throws(() => resolveRegionalThermalEmissions([snapshot(1, []), snapshot(1, [])], []), /Duplicate Regional thermal snapshot/);
  assert.throws(() => resolveRegionalThermalEmissions(
    [snapshot(1, [reservoir("surfaceSolid", Number.NaN)])],
    [{ regionId: 1, tileKeys: ["0:root"] }],
  ), /Invalid surface thermal reservoir/);
});
