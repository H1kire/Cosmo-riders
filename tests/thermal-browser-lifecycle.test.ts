import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalApplicationLifecycle } from "../src/planetary-simulation/thermal-application-lifecycle.ts";
import type { ThermalApplicationPersistence, ThermalApplicationRuntime } from "../src/planetary-simulation/thermal-application-lifecycle.ts";
import type { ThermalReservoirSnapshot, ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import type { RecoveredThermalScope } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";
import type { ThermalLeaseRecord, ThermalLeaseStatus, ThermalQuarantineRecord } from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import { ThermalBrowserLifecycleBinding, type ThermalBrowserPageEventTarget } from "../src/planetary-simulation/thermal-browser-lifecycle.ts";

function snapshot(scope: ThermalScope, time = "0"): ThermalReservoirSnapshot {
  return { scope, accountedAtGameMicros: time, reservoirs: [] };
}

class SharedBrowserPersistence implements ThermalApplicationPersistence {
  readonly values = new Map<string, ThermalReservoirSnapshot>();
  readonly revisions = new Map<string, string>();
  readonly appliedIds = new Map<string, readonly string[]>();
  readonly cursors = new Map<string, readonly { eventTypeId: string; nextBucketIndex: string }[]>();
  lease: ThermalLeaseRecord | null = null;
  closeCount = 0;

  private key(scope: ThermalScope): string {
    return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
  }

  async listQuarantines() { return []; }

  async putQuarantine(_record: ThermalQuarantineRecord): Promise<ThermalQuarantineRecord> { throw new Error("unused"); }

  async clearQuarantine() { return false; }

  async initialize(scope: ThermalScope, value: ThermalReservoirSnapshot): Promise<boolean> {
    const key = this.key(scope);
    if (this.values.has(key)) return false;
    this.values.set(key, value);
    return true;
  }

  async loadRecovered(scope: ThermalScope): Promise<RecoveredThermalScope> {
    const key = this.key(scope);
    const value = this.values.get(key);
    if (!value) throw new Error("thermalPersistenceNotInitialized");
    return {
      snapshot: value,
      revision: this.revisions.get(key) ?? "0",
      lastSequence: "0",
      replayedEntries: 0,
      appliedEventIds: this.appliedIds.get(key) ?? [],
      eventCursors: this.cursors.get(key) ?? [],
    };
  }

  async acquireLease(ownerId: string, ttlMs: number): Promise<ThermalLeaseRecord | null> {
    if (this.lease && this.lease.expiresAtUnixMs > Date.now()) return null;
    const generation = this.lease ? (BigInt(this.lease.generation) + 1n).toString() : "1";
    this.lease = { ownerId, generation, heartbeatAtUnixMs: Date.now(), expiresAtUnixMs: Date.now() + ttlMs };
    return this.lease;
  }

  async renewLease(ttlMs: number): Promise<ThermalLeaseRecord | null> {
    if (!this.lease || this.lease.expiresAtUnixMs <= Date.now()) return null;
    this.lease = { ...this.lease, heartbeatAtUnixMs: Date.now(), expiresAtUnixMs: Date.now() + ttlMs };
    return this.lease;
  }

  async releaseLease(): Promise<boolean> {
    if (!this.lease) return false;
    this.lease = { ...this.lease, expiresAtUnixMs: Date.now() };
    return true;
  }

  async getLeaseStatus(ownerId: string): Promise<ThermalLeaseStatus> {
    if (!this.lease) return { state: "free", lease: null };
    if (this.lease.expiresAtUnixMs <= Date.now()) return { state: "expired", lease: this.lease };
    return this.lease.ownerId === ownerId
      ? { state: "ownedByThisTab", lease: this.lease }
      : { state: "ownedByAnotherTab", lease: this.lease };
  }

  close(): void { this.closeCount++; }
}

class FakePageTarget implements ThermalBrowserPageEventTarget {
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  addEventListener(type: "pagehide" | "pageshow", listener: (event: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: "pagehide" | "pageshow", listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: "pagehide" | "pageshow"): void {
    for (const listener of this.listeners.get(type) ?? []) listener(new Event(type));
  }
}

function createLifecycle(persistence: SharedBrowserPersistence, counts: { created: number; disposed: number }) {
  return new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    crossTabLease: {
      ttlMs: 120_000,
      heartbeatIntervalMs: 50_000,
      createOwnerId: () => `browser-tab-${counts.created + 1}`,
      channelFactory: null,
    },
    createRuntime() {
      counts.created++;
      return {
        async tick() { return { ok: false, error: "unused" }; },
        dispose() { counts.disposed++; },
      } as ThermalApplicationRuntime;
    },
  });
}

test("pagehide releases the session and pageshow restores latest durable Global and Regional state", async () => {
  const persistence = new SharedBrowserPersistence();
  const counts = { created: 0, disposed: 0 };
  const lifecycle = createLifecycle(persistence, counts);
  const target = new FakePageTarget();
  const binding = new ThermalBrowserLifecycleBinding({
    lifecycle, eventTarget: target,
    resolveActivation: () => ({ bodyId: "earth", activeRegionIds: [5] }),
  });

  await binding.start();
  assert.equal(binding.currentBodyId, "earth");
  assert.equal(counts.created, 1);
  assert.deepEqual(lifecycle.activePlanetIds, ["earth"]);

  persistence.values.set("global", snapshot({ kind: "global" }, "120"));
  persistence.revisions.set("global", "8");
  persistence.appliedIds.set("global", ["storm:bucket-7"]);
  persistence.cursors.set("global", [{ eventTypeId: "storm", nextBucketIndex: "8" }]);
  persistence.values.set("regional:5", snapshot({ kind: "regional", regionId: 5 }, "110"));
  persistence.revisions.set("regional:5", "6");
  persistence.appliedIds.set("regional:5", ["rain:bucket-4"]);
  persistence.cursors.set("regional:5", [{ eventTypeId: "rain", nextBucketIndex: "5" }]);

  target.dispatch("pagehide");
  await binding.whenIdle();
  assert.equal(binding.currentBodyId, null);
  assert.deepEqual(lifecycle.activePlanetIds, []);
  assert.equal(counts.disposed, 1);
  assert.equal(persistence.lease?.expiresAtUnixMs! <= Date.now(), true);

  target.dispatch("pageshow");
  await binding.whenIdle();
  assert.equal(binding.currentBodyId, "earth");
  assert.deepEqual(lifecycle.activePlanetIds, ["earth"]);
  assert.equal(binding.currentSession?.currentGlobalSnapshot.accountedAtGameMicros, "120");
  assert.equal(binding.currentSession?.getRecoveredScope({ kind: "global" })?.revision, "8");
  assert.deepEqual(binding.currentSession?.getRecoveredScope({ kind: "global" })?.appliedEventIds, ["storm:bucket-7"]);
  assert.deepEqual(binding.currentSession?.getRecoveredScope({ kind: "global" })?.eventCursors, [{ eventTypeId: "storm", nextBucketIndex: "8" }]);
  assert.equal(binding.currentSession?.getRecoveredScope({ kind: "regional", regionId: 5 })?.snapshot.accountedAtGameMicros, "110");
  assert.deepEqual(binding.currentSession?.getRecoveredScope({ kind: "regional", regionId: 5 })?.appliedEventIds, ["rain:bucket-4"]);
  assert.deepEqual(binding.currentSession?.getRecoveredScope({ kind: "regional", regionId: 5 })?.eventCursors, [{ eventTypeId: "rain", nextBucketIndex: "5" }]);
  assert.equal(counts.created, 2);

  await binding.stop();
  assert.equal(binding.currentBodyId, null);
  assert.deepEqual(lifecycle.activePlanetIds, []);
  assert.equal(counts.disposed, 2);
  assert.equal(persistence.closeCount, 2);
});

test("pagehide racing a pending activation prevents a stale session from surviving", async () => {
  const persistence = new SharedBrowserPersistence();
  const counts = { created: 0, disposed: 0 };
  const lifecycle = createLifecycle(persistence, counts);
  const target = new FakePageTarget();
  let releaseActivation!: () => void;
  const activationGate = new Promise<void>(resolve => { releaseActivation = resolve; });
  const binding = new ThermalBrowserLifecycleBinding({
    lifecycle, eventTarget: target,
    async resolveActivation() {
      await activationGate;
      return { bodyId: "mars", activeRegionIds: [] };
    },
  });

  const starting = binding.start();
  target.dispatch("pagehide");
  releaseActivation();
  await starting;
  await binding.whenIdle();
  assert.equal(binding.currentBodyId, null);
  assert.deepEqual(lifecycle.activePlanetIds, []);
  assert.equal(persistence.lease, null);
  assert.equal(counts.created, 0);
  assert.equal(counts.disposed, 0);
  await binding.stop();
});
