import test from "node:test";
import assert from "node:assert/strict";
import {
  PlanetaryThermalApplicationLifecycle,
  type ThermalApplicationPersistence,
  type ThermalApplicationRuntime,
} from "../src/planetary-simulation/thermal-application-lifecycle.ts";
import type { ThermalReservoirSnapshot, ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import type { RecoveredThermalScope } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";

function snapshot(scope: ThermalScope, time = "0"): ThermalReservoirSnapshot {
  return { scope, accountedAtGameMicros: time, reservoirs: [] };
}

class FakePersistence implements ThermalApplicationPersistence {
  readonly values = new Map<string, ThermalReservoirSnapshot>();
  closed = 0;
  private key(scope: ThermalScope): string {
    return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
  }
  async initialize(scope: ThermalScope, value: ThermalReservoirSnapshot): Promise<boolean> {
    const key = this.key(scope);
    if (this.values.has(key)) return false;
    this.values.set(key, value);
    return true;
  }
  async loadRecovered(scope: ThermalScope): Promise<RecoveredThermalScope> {
    const value = this.values.get(this.key(scope));
    if (!value) throw new Error("thermalPersistenceNotInitialized");
    return { snapshot: value, revision: "0", lastSequence: "0", replayedEntries: 0 };
  }
  close(): void { this.closed++; }
}

test("application lifecycle loads Global at activation and Regional lazily on demand", async () => {
  const persistence = new FakePersistence();
  let runtimeDisposed = 0;
  let receivedRegions: readonly number[] = [];
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        async tick(input) {
          receivedRegions = input.activeRegionIds;
          return {
            ok: true,
            value: {
              plan: { nextRegionCursor: 7 },
              results: [
                { scopeKey: "global", status: "committed", expectedRevision: "0", snapshot: snapshot({ kind: "global" }, "10") },
                { scopeKey: "regional:7", status: "committed", expectedRevision: "0", snapshot: snapshot({ kind: "regional", regionId: 7 }, "10") },
              ],
            },
          } as Awaited<ReturnType<ThermalApplicationRuntime["tick"]>>;
        },
        dispose() { runtimeDisposed++; },
      };
    },
  });

  const session = await lifecycle.activate({ bodyId: "earth", activeRegionIds: [] });
  assert.deepEqual(session.loadedRegionalIds, []);
  assert.equal(persistence.values.has("global"), true);
  assert.equal(persistence.values.has("regional:7"), false);

  const result = await session.tick({ activeRegionIds: [7], targetGameMicros: "10" });
  assert.equal(result.ok, true);
  assert.deepEqual(receivedRegions, [7]);
  assert.deepEqual(session.loadedRegionalIds, [7]);
  assert.equal(session.currentGlobalSnapshot.accountedAtGameMicros, "10");

  await session.close();
  assert.equal(runtimeDisposed, 1);
  assert.equal(persistence.closed, 1);
  assert.deepEqual(lifecycle.activePlanetIds, []);
});

test("lifecycle prevents duplicate runtimes for one planet, including concurrent activation", async () => {
  const persistence = new FakePersistence();
  let releaseOpen!: () => void;
  const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { await openGate; return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} }; },
  });
  const first = lifecycle.activate({ bodyId: "mars", activeRegionIds: [] });
  await assert.rejects(
    () => lifecycle.activate({ bodyId: "mars", activeRegionIds: [] }),
    /thermalRuntimeAlreadyActiveForPlanet/,
  );
  releaseOpen();
  const session = await first;
  await assert.rejects(
    () => lifecycle.activate({ bodyId: "mars", activeRegionIds: [] }),
    /thermalRuntimeAlreadyActiveForPlanet/,
  );
  await lifecycle.deactivate("mars");
  assert.equal(session.isClosed, true);
});

test("deactivation aborts and waits for an in-flight tick before releasing persistence", async () => {
  const persistence = new FakePersistence();
  let runtimeDisposed = 0;
  let tickAborted = false;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        tick(input) {
          return new Promise(resolve => {
            input.signal?.addEventListener("abort", () => {
              tickAborted = true;
              resolve({ ok: false, error: "aborted" });
            }, { once: true });
          }) as ReturnType<ThermalApplicationRuntime["tick"]>;
        },
        dispose() { runtimeDisposed++; },
      };
    },
  });
  const session = await lifecycle.activate({ bodyId: "venus", activeRegionIds: [] });
  const ticking = session.tick({ activeRegionIds: [], targetGameMicros: "10" });
  await Promise.resolve();
  const closing = session.close();
  assert.equal(persistence.closed, 0);
  await closing;
  await ticking;
  assert.equal(tickAborted, true);
  assert.equal(runtimeDisposed, 1);
  assert.equal(persistence.closed, 1);
});
