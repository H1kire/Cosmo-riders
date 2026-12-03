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

import { baseGeoTiles, childrenOf } from "../src/rendering/geodesic/icosphere.ts";
import { resolveRegionalThermalLeafBindings } from "../src/rendering/materials/regional-thermal-emission.ts";

test("regional ownership follows a parent binding through LOD split and merge", () => {
  const parent = baseGeoTiles()[3];
  const children = childrenOf(parent);
  const split = resolveRegionalThermalLeafBindings(
    children,
    [{ regionId: 12, tileKeys: [parent.id.key] }],
  );
  assert.deepEqual(split, [{ regionId: 12, tileKeys: children.map(child => child.id.key) }]);

  const merged = resolveRegionalThermalLeafBindings(
    [parent],
    [{ regionId: 12, tileKeys: children.map(child => child.id.key) }],
  );
  assert.deepEqual(merged, [{ regionId: 12, tileKeys: [parent.id.key] }]);
});

test("LOD merge does not invent a single region for mixed or partially covered children", () => {
  const parent = baseGeoTiles()[4];
  const children = childrenOf(parent);
  const mixed = resolveRegionalThermalLeafBindings(
    [parent],
    [
      { regionId: 1, tileKeys: [children[0].id.key, children[1].id.key] },
      { regionId: 2, tileKeys: [children[2].id.key, children[3].id.key] },
    ],
  );
  assert.deepEqual(mixed, []);

  const partial = resolveRegionalThermalLeafBindings(
    [parent],
    [{ regionId: 1, tileKeys: children.slice(0, 3).map(child => child.id.key) }],
  );
  assert.deepEqual(partial, []);
});

test("regional LOD binding rejects conflicting ancestor and descendant ownership", () => {
  const parent = baseGeoTiles()[5];
  const child = childrenOf(parent)[0];
  assert.throws(() => resolveRegionalThermalLeafBindings(
    [child],
    [
      { regionId: 1, tileKeys: [parent.id.key] },
      { regionId: 2, tileKeys: [child.id.key] },
    ],
  ), /Conflicting thermal ownership/);
});
