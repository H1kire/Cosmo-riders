import test from "node:test";
import assert from "node:assert/strict";
import {
  PlanetaryThermalApplicationLifecycle,
  ThermalRecoveryPolicyError,
  type ThermalApplicationPersistence,
  type ThermalApplicationRuntime,
  type PlanetaryThermalApplicationLifecycleOptions,
} from "../src/planetary-simulation/thermal-application-lifecycle.ts";
import type { ThermalReservoirSnapshot, ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import type { RecoveredThermalScope } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";
import type { ThermalLeaseRecord, ThermalLeaseStatus, ThermalQuarantineRecord, ThermalRecoveryEvidenceRetentionPolicy, ThermalRecoveryEvidenceRetentionReport } from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import { ThermalLeaseCoordinator, type ThermalLeaseChannel, type ThermalLeaseChannelFactory } from "../src/planetary-simulation/thermal-lease-coordination.ts";
import type { ThermalRecoveryDiagnosticReport } from "../src/planetary-simulation/thermal-recovery-diagnostics.ts";
import type { ThermalRecoveryEvidenceBundle } from "../src/planetary-simulation/thermal-recovery-evidence.ts";

function snapshot(scope: ThermalScope, time = "0"): ThermalReservoirSnapshot {
  return { scope, accountedAtGameMicros: time, reservoirs: [] };
}

class FakePersistence implements ThermalApplicationPersistence {
  readonly values = new Map<string, ThermalReservoirSnapshot>();
  closed = 0;
  lease: ThermalLeaseRecord | null = null;
  failRenewal = false;
  renewals = 0;
  revisions = new Map<string, string>();
  failures = new Map<string, string>();
  appliedIds = new Map<string, readonly string[]>();
  cursors = new Map<string, readonly { eventTypeId: string; nextBucketIndex: string }[]>();
  quarantines = new Map<number, ThermalQuarantineRecord>();
  retentionCalls = 0;
  retentionGate: Promise<ThermalRecoveryEvidenceRetentionReport> | null = null;
  retentionFailure: string | null = null;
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
    const key = this.key(scope);
    const failure = this.failures.get(key);
    if (failure) throw new Error(failure);
    const value = this.values.get(key);
    if (!value) throw new Error("thermalPersistenceNotInitialized");
    return { snapshot: value, revision: this.revisions.get(key) ?? "0", lastSequence: "0", replayedEntries: 0, appliedEventIds: this.appliedIds.get(key) ?? [], eventCursors: this.cursors.get(key) ?? [] };
  }
  async listQuarantines(): Promise<readonly ThermalQuarantineRecord[]> {
    return [...this.quarantines.values()].sort((a, b) => a.scope.regionId - b.scope.regionId);
  }
  async putQuarantine(record: ThermalQuarantineRecord): Promise<ThermalQuarantineRecord> {
    this.quarantines.set(record.scope.regionId, record);
    return record;
  }
  async clearQuarantine(expected: ThermalQuarantineRecord): Promise<boolean> {
    const current = this.quarantines.get(expected.scope.regionId);
    if (!current || current.reason !== expected.reason || current.detectedAtUnixMs !== expected.detectedAtUnixMs) return false;
    this.quarantines.delete(expected.scope.regionId);
    return true;
  }
  async acquireLease(ownerId: string, ttlMs: number): Promise<ThermalLeaseRecord | null> {
    if (this.lease) return null;
    this.lease = { ownerId, generation: "1", heartbeatAtUnixMs: Date.now(), expiresAtUnixMs: Date.now() + ttlMs };
    return this.lease;
  }
  async getLeaseStatus(ownerId: string): Promise<ThermalLeaseStatus> {
    if (!this.lease) return { state: "free", lease: null };
    if (this.lease.expiresAtUnixMs <= Date.now()) return { state: "expired", lease: this.lease };
    return this.lease.ownerId === ownerId ? { state: "ownedByThisTab", lease: this.lease } : { state: "ownedByAnotherTab", lease: this.lease };
  }
  async renewLease(ttlMs: number): Promise<ThermalLeaseRecord | null> {
    this.renewals++;
    if (!this.lease || this.failRenewal) return null;
    this.lease = { ...this.lease, heartbeatAtUnixMs: Date.now(), expiresAtUnixMs: Date.now() + ttlMs };
    return this.lease;
  }
  async releaseLease(): Promise<boolean> {
    if (!this.lease) return false;
    this.lease = null;
    return true;
  }
  async pruneRecoveryEvidence(_policy: ThermalRecoveryEvidenceRetentionPolicy): Promise<ThermalRecoveryEvidenceRetentionReport> {
    this.retentionCalls++;
    if (this.retentionFailure) throw new Error(this.retentionFailure);
    return this.retentionGate ?? {
      examinedEntries: 0, remainingEntries: 0, estimatedBytesBefore: 0, estimatedBytesAfter: 0,
      deletedEvidenceIds: [], protectedQuarantinedScopes: [], overBudget: false,
    };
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
          persistence.values.set("global", snapshot({ kind: "global" }, "10"));
          for (const id of input.activeRegionIds) persistence.values.set(`regional:${id}`, snapshot({ kind: "regional", regionId: id }, "10"));
          return {
            ok: true,
            value: {
              plan: { nextRegionCursor: 7 },
              results: [
                { scopeKey: "global", status: "committed", expectedRevision: "0", snapshot: snapshot({ kind: "global" }, "10") },
                { scopeKey: "regional:7", status: "committed", expectedRevision: "0", snapshot: snapshot({ kind: "regional", regionId: 7 }, "10") },
              ],
            },
          } as unknown as Awaited<ReturnType<ThermalApplicationRuntime["tick"]>>;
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

test("activation refuses a corrupt Global scope without initializing over stored data", async () => {
  const persistence = new FakePersistence();
  const existingGlobal = snapshot({ kind: "global" }, "123");
  persistence.values.set("global", existingGlobal);
  persistence.failures.set("global", "thermalPersistenceRecoveryFailed:invalidCheckpoint");
  let runtimeCreated = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope, "0")); },
    createRuntime() {
      runtimeCreated++;
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });

  await assert.rejects(
    () => lifecycle.activate({ bodyId: "global-corruption", activeRegionIds: [2] }),
    /thermalPersistenceRecoveryFailed:invalidCheckpoint/,
  );
  assert.equal(runtimeCreated, 0);
  assert.equal(persistence.values.get("global")?.accountedAtGameMicros, "123");
  assert.equal(persistence.values.has("regional:2"), false);
  assert.equal(persistence.closed, 1);
});

test("activation quarantines only corrupt Regional scopes and requires explicit successful retry", async () => {
  const persistence = new FakePersistence();
  persistence.values.set("regional:5", snapshot({ kind: "regional", regionId: 5 }, "77"));
  persistence.failures.set("regional:5", "thermalPersistenceRecoveryFailed:revisionChainMismatch");
  let runtimeTicks = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        async tick() {
          runtimeTicks++;
          return { ok: false, error: "unused" };
        },
        dispose() {},
      };
    },
  });

  const session = await lifecycle.activate({ bodyId: "quarantine-test", activeRegionIds: [5, 6] });
  assert.deepEqual(session.quarantinedRegionalIds, [5]);
  assert.equal(session.getRegionalQuarantineReason(5), "thermalPersistenceRecoveryFailed:revisionChainMismatch");
  assert.deepEqual(session.loadedRegionalIds, [6]);
  await assert.rejects(
    () => session.tick({ activeRegionIds: [5], targetGameMicros: "10" }),
    /thermalRegionalScopeQuarantined:5/,
  );
  assert.equal(runtimeTicks, 0);

  assert.equal(await session.retryQuarantinedRegion(5), false);
  assert.deepEqual(session.quarantinedRegionalIds, [5]);
  assert.equal((await persistence.listQuarantines()).length, 1);
  persistence.failures.delete("regional:5");
  assert.equal(await session.retryQuarantinedRegion(5), true);
  assert.deepEqual(session.quarantinedRegionalIds, []);
  assert.deepEqual(await persistence.listQuarantines(), []);
  assert.deepEqual(session.loadedRegionalIds, [5, 6]);
  await session.tick({ activeRegionIds: [5], targetGameMicros: "10" });
  assert.equal(runtimeTicks, 1);
  await session.close();
});

test("durable Regional quarantine survives lifecycle restart until explicit verified recovery", async () => {
  const persistence = new FakePersistence();
  persistence.values.set("regional:12", snapshot({ kind: "regional", regionId: 12 }, "42"));
  const quarantine = {
    schemaVersion: 1 as const,
    scope: { kind: "regional" as const, regionId: 12 },
    reason: "thermalPersistenceRecoveryFailed:revisionChainMismatch",
    detectedAtUnixMs: 123456,
  };
  persistence.quarantines.set(12, quarantine);
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} }; },
  });

  const session = await lifecycle.activate({ bodyId: "restart-quarantine", activeRegionIds: [12] });
  assert.deepEqual(session.quarantinedRegionalIds, [12]);
  assert.equal(session.getRegionalQuarantineReason(12), quarantine.reason);
  assert.deepEqual(session.loadedRegionalIds, []);
  await assert.rejects(() => session.tick({ activeRegionIds: [12], targetGameMicros: "50" }), /thermalRegionalScopeQuarantined:12/);
  assert.deepEqual(await persistence.listQuarantines(), [quarantine]);

  assert.equal(await session.retryQuarantinedRegion(12), true);
  assert.deepEqual(session.quarantinedRegionalIds, []);
  assert.deepEqual(await persistence.listQuarantines(), []);
  assert.equal((await persistence.loadRecovered({ kind: "regional", regionId: 12 })).snapshot.accountedAtGameMicros, "42");
  await session.close();
});
test("quarantine retry never initializes a missing Regional scope", async () => {
  const persistence = new FakePersistence();
  const record = {
    schemaVersion: 1 as const,
    scope: { kind: "regional" as const, regionId: 14 },
    reason: "thermalPersistenceRecoveryFailed:invalidCheckpoint",
    detectedAtUnixMs: 123457,
  };
  persistence.quarantines.set(14, record);
  let regionalInitializations = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) {
      if (scope.kind === "regional") regionalInitializations++;
      return Promise.resolve(snapshot(scope));
    },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} }; },
  });
  const session = await lifecycle.activate({ bodyId: "missing-quarantine-data", activeRegionIds: [14] });
  assert.equal(regionalInitializations, 0);
  assert.equal(await session.retryQuarantinedRegion(14), false);
  assert.equal(regionalInitializations, 0);
  assert.deepEqual(session.quarantinedRegionalIds, [14]);
  assert.equal(persistence.values.has("regional:14"), false);
  assert.equal((await persistence.listQuarantines()).length, 1);
  await session.close();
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
  let markTickStarted!: () => void;
  const runtimeTickStarted = new Promise<void>(resolve => { markTickStarted = resolve; });
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        tick(input) {
          markTickStarted();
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
  await runtimeTickStarted;
  const closing = session.close();
  assert.equal(persistence.closed, 0);
  await closing;
  await ticking;
  assert.equal(tickAborted, true);
  assert.equal(runtimeDisposed, 1);
  assert.equal(persistence.closed, 1);
});


test("activation performs bounded offline catch-up and resumes from committed snapshots", async () => {
  const persistence = new FakePersistence();
  let runtimeTicks = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        async tick(input) {
          runtimeTicks++;
          const advance = (value: ThermalReservoirSnapshot) => ({
            ...value,
            accountedAtGameMicros: (BigInt(value.accountedAtGameMicros) + 10n).toString(),
          });
          const committed = [
            { scopeKey: "global", status: "committed" as const, expectedRevision: "0", snapshot: advance(input.global) },
            ...input.regional.map(value => ({
              scopeKey: `regional:${value.scope.kind === "regional" ? value.scope.regionId : -1}`,
              status: "committed" as const,
              expectedRevision: "0",
              snapshot: advance(value),
            })),
          ];
          for (const item of committed) persistence.values.set(item.scopeKey, item.snapshot);
          return {
            ok: true as const,
            value: { plan: { nextRegionCursor: null }, results: committed },
          } as unknown as Awaited<ReturnType<ThermalApplicationRuntime["tick"]>>;
        },
        dispose() {},
      };
    },
  });

  const session = await lifecycle.activate({
    bodyId: "jupiter",
    activeRegionIds: [4],
    currentGameMicros: "25",
    catchUpBudget: { maxSteps: 2, maxWallClockMs: 1000 },
  });
  assert.equal(session.catchUpResult?.status, "budget-exhausted");
  assert.equal(session.catchUpResult?.steps, 2);
  assert.equal(session.currentGlobalSnapshot.accountedAtGameMicros, "20");
  assert.equal(session.loadedRegionalIds.includes(4), true);

  const resumed = await session.catchUp({
    targetGameMicros: "25",
    activeRegionIds: [4],
    budget: { maxSteps: 4, maxWallClockMs: 1000 },
  });
  assert.equal(resumed.status, "complete");
  assert.equal(session.currentGlobalSnapshot.accountedAtGameMicros, "30");
  assert.equal(runtimeTicks, 3);
  await session.close();
});

test("offline catch-up stops on a rejected scope without discarding successful scope progress", async () => {
  const persistence = new FakePersistence();
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        async tick(input) {
          persistence.values.set("global", snapshot({ kind: "global" }, "10"));
          return {
            ok: true as const,
            value: {
              plan: { nextRegionCursor: null },
              results: [
                { scopeKey: "global", status: "committed" as const, expectedRevision: "0", snapshot: snapshot({ kind: "global" }, "10") },
                { scopeKey: "regional:9", status: "rejected" as const, reason: "testConflict" },
              ],
            },
          } as unknown as Awaited<ReturnType<ThermalApplicationRuntime["tick"]>>;
        },
        dispose() {},
      };
    },
  });
  const session = await lifecycle.activate({ bodyId: "saturn", activeRegionIds: [9] });
  const result = await session.catchUp({
    targetGameMicros: "20", activeRegionIds: [9],
    budget: { maxSteps: 3, maxWallClockMs: 1000 },
  });
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /regional:9:testConflict/);
  assert.equal(session.currentGlobalSnapshot.accountedAtGameMicros, "10");
  assert.deepEqual(result.remainingScopes, ["global", "regional:9"]);
  await session.close();
});


import type {
  PlanetaryPhysicalEventModelConfiguration,
  PlanetaryPhysicalEventModelConfigurationStore,
} from "../src/planetary-simulation/contracts/physical-event-model-persistence.ts";
import { PlanetaryPhysicalEventModelPersistence } from "../src/planetary-simulation/physical-event-model-persistence.ts";
import { PlanetaryPhysicalEventModelRegistry } from "../src/planetary-simulation/physical-event-model-registry.ts";
import type { PhysicalEventModelConfigurationSelection } from "../src/planetary-simulation/physical-event-model-persistence.ts";
import type { ThermalScheduledJob } from "../src/planetary-simulation/contracts/thermal-scheduler.ts";

class FakePhysicalModelConfigurationStore implements PlanetaryPhysicalEventModelConfigurationStore {
  value: PlanetaryPhysicalEventModelConfiguration | null = null;
  closed = 0;

  async load(bodyId: string) {
    return this.value?.bodyId === bodyId ? structuredClone(this.value) : null;
  }

  async save(
    bodyId: string,
    expectedRevision: string | null,
    next: Omit<PlanetaryPhysicalEventModelConfiguration, "revision" | "updatedAtUnixMs">,
  ) {
    if (next.bodyId !== bodyId || (this.value?.revision ?? null) !== expectedRevision) return null;
    this.value = structuredClone({
      ...next,
      revision: (BigInt(this.value?.revision ?? "0") + 1n).toString(),
      updatedAtUnixMs: 100,
    });
    return structuredClone(this.value);
  }

  close() { this.closed++; }
}

function physicalModelRegistry(seed = "42") {
  const registry = new PlanetaryPhysicalEventModelRegistry(seed, {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8,
    maxTransferEvents: 16,
  });
  assert.deepEqual(registry.register({
    descriptor: {
      modelId: "test-weather",
      version: "1.0.0",
      supportedScopes: ["global", "regional"],
      parameters: [],
      events: [{
        eventTypeId: "test-storm",
        cadenceGameMicros: "1000",
        importance: "significant",
        supportedScopes: ["global", "regional"],
        parameterKeys: [],
      }],
    },
    parameterValues: {},
    resolveEffects: () => [],
  }), { ok: true });
  assert.deepEqual(registry.register({
    descriptor: {
      modelId: "test-weather",
      version: "2.0.0",
      supportedScopes: ["global", "regional"],
      parameters: [],
      events: [{
        eventTypeId: "test-storm-v2",
        cadenceGameMicros: "500",
        importance: "significant",
        supportedScopes: ["global", "regional"],
        parameterKeys: [],
      }],
    },
    parameterValues: {},
    resolveEffects: () => [],
  }), { ok: true });
  return registry;
}

const initialPhysicalSelections: readonly PhysicalEventModelConfigurationSelection[] = [
  { scope: { kind: "global" }, selections: [{ modelId: "test-weather", version: "1.0.0" }] },
  { scope: { kind: "regional", regionId: 5 }, selections: [{ modelId: "test-weather", version: "1.0.0" }] },
];

test("application lifecycle restores pinned physical models and supplies them to the thermal runtime", async () => {
  const thermalPersistence = new FakePersistence();
  const modelStore = new FakePhysicalModelConfigurationStore();
  let receivedProvider: Parameters<NonNullable<PlanetaryThermalApplicationLifecycleOptions["createRuntime"]>>[1];
  let runtimeCreated = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return thermalPersistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    physicalEventModels: {
      createRegistry: () => physicalModelRegistry(),
      async initialSelections() { return initialPhysicalSelections; },
      async openConfiguration(bodyId, registry) {
        return new PlanetaryPhysicalEventModelPersistence(bodyId, modelStore, registry);
      },
    },
    createRuntime(_persistence, provider) {
      runtimeCreated++;
      receivedProvider = provider;
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });

  const session = await lifecycle.activate({ bodyId: "earth", activeRegionIds: [5] });
  assert.equal(runtimeCreated, 1);
  assert.equal(modelStore.value?.revision, "1");
  assert.equal(modelStore.value?.planetSeed, "42");
  const loadedConfiguration = await session.loadPhysicalEventModelConfiguration();
  assert.equal(loadedConfiguration.ok, true);
  if (loadedConfiguration.ok) assert.equal(loadedConfiguration.configuration.revision, "1");
  assert.equal(typeof receivedProvider, "function");

  const resolved = await receivedProvider!(
    { scope: { kind: "global" } } as ThermalScheduledJob,
    snapshot({ kind: "global" }),
  );
  assert.equal(resolved?.planetSeed, "42");
  assert.equal(resolved?.definitions[0]?.eventTypeId, "test-storm");

  const updatedSelections: readonly PhysicalEventModelConfigurationSelection[] = [
    { scope: { kind: "global" }, selections: [{ modelId: "test-weather", version: "2.0.0" }] },
    { scope: { kind: "regional", regionId: 5 }, selections: [{ modelId: "test-weather", version: "2.0.0" }] },
  ];
  const updated = await session.updatePhysicalEventModels("1", updatedSelections);
  assert.equal(updated.ok, true);
  if (updated.ok) assert.equal(updated.configuration.revision, "2");

  // The provider resolves from durable selections per job; the next job sees v2.
  const nextJobModel = await receivedProvider!(
    { scope: { kind: "global" } } as ThermalScheduledJob,
    snapshot({ kind: "global" }),
  );
  assert.equal(nextJobModel?.definitions[0]?.eventTypeId, "test-storm-v2");

  await session.close();
  assert.equal(modelStore.closed, 1);
  assert.equal(thermalPersistence.closed, 1);

  // A new application lifecycle restores the persisted v2 selection without first-run defaults.
  const reactivatedPersistence = new FakePersistence();
  let reactivatedProvider: Parameters<NonNullable<PlanetaryThermalApplicationLifecycleOptions["createRuntime"]>>[1];
  const reactivatedLifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return reactivatedPersistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    physicalEventModels: {
      createRegistry: () => physicalModelRegistry(),
      async initialSelections() { throw new Error("firstRunSelectionsMustNotBeRequested"); },
      async openConfiguration(bodyId, registry) {
        return new PlanetaryPhysicalEventModelPersistence(bodyId, modelStore, registry);
      },
    },
    createRuntime(_persistence, provider) {
      reactivatedProvider = provider;
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });
  const reactivatedSession = await reactivatedLifecycle.activate({ bodyId: "earth", activeRegionIds: [5] });
  const restoredModel = await reactivatedProvider!(
    { scope: { kind: "global" } } as ThermalScheduledJob,
    snapshot({ kind: "global" }),
  );
  assert.equal(restoredModel?.definitions[0]?.eventTypeId, "test-storm-v2");
  assert.equal(modelStore.value?.revision, "2");
  await reactivatedSession.close();
  assert.equal(modelStore.closed, 2);
  assert.equal(reactivatedPersistence.closed, 1);
});

test("application lifecycle blocks activation when a pinned physical model version is unavailable", async () => {
  const thermalPersistence = new FakePersistence();
  const modelStore = new FakePhysicalModelConfigurationStore();
  const writerRegistry = physicalModelRegistry();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", modelStore, writerRegistry);
  assert.equal((await writer.save(null, initialPhysicalSelections)).ok, true);

  let runtimeCreated = false;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return thermalPersistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    physicalEventModels: {
      createRegistry: () => new PlanetaryPhysicalEventModelRegistry("42", {
        scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
        maxSourceEvents: 8, maxTransferEvents: 16,
      }),
      async initialSelections() { return initialPhysicalSelections; },
      async openConfiguration(bodyId, registry) {
        return new PlanetaryPhysicalEventModelPersistence(bodyId, modelStore, registry);
      },
    },
    createRuntime() {
      runtimeCreated = true;
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });

  await assert.rejects(
    () => lifecycle.activate({ bodyId: "earth", activeRegionIds: [5] }),
    /physicalEventModelConfigurationRejected:unavailableModelVersion/,
  );
  assert.equal(runtimeCreated, false);
  assert.equal(thermalPersistence.values.has("global"), false);
  assert.equal(modelStore.closed, 1);
  assert.equal(thermalPersistence.closed, 1);
});


test("lifecycle persists default model selections before lazily activating a new Regional scope", async () => {
  const thermalPersistence = new FakePersistence();
  const modelStore = new FakePhysicalModelConfigurationStore();
  let providerResolvedRegion: number | null = null;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return thermalPersistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    physicalEventModels: {
      createRegistry: () => physicalModelRegistry(),
      async initialSelections() { return initialPhysicalSelections; },
      async defaultRegionalSelections() {
        return [{ modelId: "test-weather", version: "1.0.0" }];
      },
      async openConfiguration(bodyId, registry) {
        return new PlanetaryPhysicalEventModelPersistence(bodyId, modelStore, registry);
      },
    },
    createRuntime(_persistence, provider) {
      return {
        async tick() {
          const model = await provider!(
            { scope: { kind: "regional", regionId: 6 } } as ThermalScheduledJob,
            snapshot({ kind: "regional", regionId: 6 }),
          );
          assert.equal(model?.definitions[0]?.eventTypeId, "test-storm");
          providerResolvedRegion = 6;
          return {
            ok: true as const,
            value: { plan: { nextRegionCursor: null }, results: [] },
          } as unknown as Awaited<ReturnType<ThermalApplicationRuntime["tick"]>>;
        },
        dispose() {},
      };
    },
  });

  const session = await lifecycle.activate({ bodyId: "earth", activeRegionIds: [5] });
  const result = await session.tick({ activeRegionIds: [6], targetGameMicros: "10" });
  assert.equal(result.ok, true);
  assert.equal(providerResolvedRegion, 6);
  assert.equal(modelStore.value?.revision, "2");
  assert.equal(modelStore.value?.scopeBindings.some(binding =>
    binding.scope.kind === "regional" && binding.scope.regionId === 6), true);
  await session.close();
});


test("session configuration updates cannot remove Global or already-loaded Regional bindings", async () => {
  const thermalPersistence = new FakePersistence();
  const modelStore = new FakePhysicalModelConfigurationStore();
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return thermalPersistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    physicalEventModels: {
      createRegistry: () => physicalModelRegistry(),
      async initialSelections() { return initialPhysicalSelections; },
      async openConfiguration(bodyId, registry) {
        return new PlanetaryPhysicalEventModelPersistence(bodyId, modelStore, registry);
      },
    },
    createRuntime() {
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });
  const session = await lifecycle.activate({ bodyId: "earth", activeRegionIds: [5] });
  assert.deepEqual(await session.updatePhysicalEventModels("1", [{
    scope: { kind: "global" },
    selections: [{ modelId: "test-weather", version: "1.0.0" }],
  }]), { ok: false, error: "scopeMismatch", detail: "activeScopeBindingRequired" });
  assert.equal(modelStore.value?.revision, "1");
  await session.close();
});

test("cross-tab lifecycle ownership rejects a second tab and allows it after the first closes", async () => {
  const persistence = new FakePersistence();
  const firstLifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    crossTabLease: { ttlMs: 120_000, heartbeatIntervalMs: 50_000, createOwnerId: () => "tab-one" },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} }; },
  });
  const secondLifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    crossTabLease: { ttlMs: 120_000, heartbeatIntervalMs: 50_000, createOwnerId: () => "tab-two" },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} }; },
  });
  const first = await firstLifecycle.activate({ bodyId: "earth", activeRegionIds: [] });
  await assert.rejects(() => secondLifecycle.activate({ bodyId: "earth", activeRegionIds: [] }), /thermalPlanetAlreadyOwnedByAnotherTab/);
  assert.equal(persistence.lease?.ownerId, "tab-one");
  await first.close();
  const second = await secondLifecycle.activate({ bodyId: "earth", activeRegionIds: [] });
  assert.equal(persistence.lease?.ownerId, "tab-two");
  await second.close();
});

test("lease heartbeat loss aborts the session and releases runtime resources", async () => {
  const persistence = new FakePersistence();
  let runtimeDisposed = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    crossTabLease: { ttlMs: 1_000, heartbeatIntervalMs: 100, createOwnerId: () => "heartbeat-tab" },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() { runtimeDisposed++; } }; },
  });
  const session = await lifecycle.activate({ bodyId: "mars", activeRegionIds: [] });
  persistence.failRenewal = true;
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(session.isClosed, true);
  assert.equal(runtimeDisposed, 1);
  assert.equal(persistence.lease, null);
});

test("activation heartbeat protects the lease while slow initial state loads are pending", async () => {
  const persistence = new FakePersistence();
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    async createInitialSnapshot(scope) {
      await new Promise(resolve => setTimeout(resolve, 260));
      return snapshot(scope);
    },
    crossTabLease: { ttlMs: 1_000, heartbeatIntervalMs: 100, createOwnerId: () => "slow-activation-tab" },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} }; },
  });
  const session = await lifecycle.activate({ bodyId: "saturn", activeRegionIds: [] });
  assert.ok(persistence.renewals >= 1);
  await session.close();
});


class LifecycleFakeChannel implements ThermalLeaseChannel {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  peer: LifecycleFakeChannel | null = null;
  closed = false;
  postMessage(message: unknown): void { this.peer?.onmessage?.({ data: structuredClone(message) } as MessageEvent<unknown>); }
  close(): void { this.closed = true; }
}

test("foreign lease notice is verified against IndexedDB before closing stale session", async () => {
  const persistence = new FakePersistence();
  const firstChannel = new LifecycleFakeChannel();
  const secondChannel = new LifecycleFakeChannel();
  firstChannel.peer = secondChannel;
  secondChannel.peer = firstChannel;
  const factory: ThermalLeaseChannelFactory = () => firstChannel;
  let runtimeDisposed = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    crossTabLease: { ttlMs: 120_000, heartbeatIntervalMs: 50_000, createOwnerId: () => "tab-a", channelFactory: factory },
    createRuntime() { return { async tick() { return { ok: false, error: "unused" }; }, dispose() { runtimeDisposed++; } }; },
  });
  const session = await lifecycle.activate({ bodyId: "earth", activeRegionIds: [] });
  persistence.lease = { ownerId: "tab-b", generation: "2", heartbeatAtUnixMs: Date.now(), expiresAtUnixMs: Date.now() + 120_000 };
  const remote = new ThermalLeaseCoordinator("earth", "tab-b", { channelFactory: () => secondChannel });
  remote.publish("acquired", { ownerId: "tab-b", generation: "2" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(session.isClosed, true);
  assert.equal(runtimeDisposed, 1);
  assert.equal(persistence.closed, 1);
  remote.close();
});


test("activation and every tick restore snapshots, revisions, event IDs and cursors from authoritative recovery", async () => {
  const persistence = new FakePersistence();
  let runtimeOpeningTime = "";
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return {
        async tick(input) {
          runtimeOpeningTime = input.global.accountedAtGameMicros;
          return { ok: true, value: { plan: { nextRegionCursor: null }, results: [] } } as unknown as Awaited<ReturnType<ThermalApplicationRuntime["tick"]>>;
        },
        dispose() {},
      };
    },
  });
  const session = await lifecycle.activate({ bodyId: "earth", activeRegionIds: [4] });
  persistence.values.set("global", snapshot({ kind: "global" }, "42"));
  persistence.revisions.set("global", "9");
  persistence.appliedIds.set("global", ["storm:bucket-3"]);
  persistence.cursors.set("global", [{ eventTypeId: "storm", nextBucketIndex: "4" }]);
  persistence.values.set("regional:4", snapshot({ kind: "regional", regionId: 4 }, "40"));
  persistence.revisions.set("regional:4", "6");
  persistence.appliedIds.set("regional:4", ["rain:bucket-2"]);
  persistence.cursors.set("regional:4", [{ eventTypeId: "rain", nextBucketIndex: "3" }]);
  const result = await session.tick({ activeRegionIds: [4], targetGameMicros: "50" });
  assert.equal(result.ok, true);
  assert.equal(runtimeOpeningTime, "42");
  assert.equal(session.currentGlobalSnapshot.accountedAtGameMicros, "42");
  assert.equal(session.getRecoveredScope({ kind: "global" })?.revision, "9");
  assert.deepEqual(session.getRecoveredScope({ kind: "global" })?.appliedEventIds, ["storm:bucket-3"]);
  assert.deepEqual(session.getRecoveredScope({ kind: "global" })?.eventCursors, [{ eventTypeId: "storm", nextBucketIndex: "4" }]);
  assert.equal(session.getRecoveredScope({ kind: "regional", regionId: 4 })?.revision, "6");
  assert.deepEqual(session.getRecoveredScope({ kind: "regional", regionId: 4 })?.appliedEventIds, ["rain:bucket-2"]);
  assert.deepEqual(session.getRecoveredScope({ kind: "regional", regionId: 4 })?.eventCursors, [{ eventTypeId: "rain", nextBucketIndex: "3" }]);
  await session.close();
});

test("tick rejects a changed authoritative lease generation before invoking runtime", async () => {
  const persistence = new FakePersistence();
  let runtimeTicks = 0;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    createRuntime() {
      return { async tick() { runtimeTicks++; return { ok: false, error: "should-not-run" }; }, dispose() {} };
    },
  });
  const session = await lifecycle.activate({ bodyId: "mars", activeRegionIds: [] });
  persistence.lease = { ownerId: "new-owner", generation: "2", heartbeatAtUnixMs: Date.now(), expiresAtUnixMs: Date.now() + 120_000 };
  await assert.rejects(() => session.tick({ activeRegionIds: [], targetGameMicros: "10" }), /thermalLeaseOwnershipLost/);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(runtimeTicks, 0);
  assert.equal(session.isClosed, true);
});
 
test("lifecycle applies the recovery policy and exposes sealed Regional evidence", async () => {
  const persistence = new FakePersistence();
  const scope: ThermalScope = { kind: "regional", regionId: 23 };
  persistence.values.set("regional:23", snapshot(scope, "77"));
  persistence.failures.set("regional:23", "thermalPersistenceRecoveryFailed:revisionChainMismatch");
  const evidence = {
    integrity: { digestHex: "a".repeat(64) },
  } as ThermalRecoveryEvidenceBundle;
  Object.assign(persistence, {
    async inspectRecovery(requestedScope: ThermalScope): Promise<ThermalRecoveryDiagnosticReport> {
      return {
        scope: requestedScope,
        status: "corruptJournal",
        inspectedAtUnixMs: 100,
        checkpoint: { present: true, revision: "1", sequence: "1" },
        journal: { entryCount: 1, replayedEntries: null },
        authoritativeHead: { present: true, revision: "2", accountedAtGameMicros: "77" },
        recoveredHead: null,
        failure: { source: "journal", code: "revisionChainMismatch" },
      };
    },
    async exportRecoveryEvidence(): Promise<ThermalRecoveryEvidenceBundle> { return evidence; },
  });
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(requestedScope) { return Promise.resolve(snapshot(requestedScope)); },
    createRuntime() {
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });

  const session = await lifecycle.activate({ bodyId: "policy-regional", activeRegionIds: [23] });
  assert.deepEqual(session.quarantinedRegionalIds, [23]);
  assert.equal(session.getRecoveryEvidence(scope)?.integrity.digestHex, "a".repeat(64));
  assert.match(session.getRegionalQuarantineReason(23) ?? "", /sha256:[a]{64}/);
  await session.close();
});

test("Global recovery policy blocks activation and returns forensic evidence", async () => {
  const persistence = new FakePersistence();
  const scope: ThermalScope = { kind: "global" };
  persistence.values.set("global", snapshot(scope, "91"));
  persistence.failures.set("global", "thermalPersistenceRecoveryFailed:invalidCheckpoint");
  const evidence = {
    integrity: { digestHex: "b".repeat(64) },
  } as ThermalRecoveryEvidenceBundle;
  Object.assign(persistence, {
    async inspectRecovery(requestedScope: ThermalScope): Promise<ThermalRecoveryDiagnosticReport> {
      return {
        scope: requestedScope,
        status: "corruptCheckpoint",
        inspectedAtUnixMs: 101,
        checkpoint: { present: true, revision: "2", sequence: "2" },
        journal: { entryCount: 0, replayedEntries: 0 },
        authoritativeHead: { present: true, revision: "3", accountedAtGameMicros: "91" },
        recoveredHead: null,
        failure: { source: "checkpoint", code: "invalidCheckpoint" },
      };
    },
    async exportRecoveryEvidence(): Promise<ThermalRecoveryEvidenceBundle> { return evidence; },
  });
  let runtimeCreated = false;
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(requestedScope) { return Promise.resolve(snapshot(requestedScope)); },
    createRuntime() {
      runtimeCreated = true;
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });

  await assert.rejects(
    () => lifecycle.activate({ bodyId: "policy-global", activeRegionIds: [] }),
    error => error instanceof ThermalRecoveryPolicyError
      && error.decision.action === "block"
      && error.evidence?.integrity.digestHex === "b".repeat(64),
  );
  assert.equal(runtimeCreated, false);
  assert.equal(persistence.values.get("global")?.accountedAtGameMicros, "91");
});

test("idle evidence maintenance is coalesced, excluded from ticks, and awaited during close", async () => {
  const persistence = new FakePersistence();
  let markPruneStarted!: () => void;
  const pruneStarted = new Promise<void>(resolve => { markPruneStarted = resolve; });
  let releasePrune!: (report: ThermalRecoveryEvidenceRetentionReport) => void;
  persistence.retentionGate = new Promise(resolve => { releasePrune = resolve; });
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    recoveryEvidenceMaintenance: {
      intervalMs: 60_000,
      policy: {
        maxEntries: 100, maxBytes: 1_000_000, minRetainedPerScope: 1,
        olderThanUnixMs: 1, maxDeletesPerRun: 4,
      },
    },
    createRuntime() {
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });
  const session = await lifecycle.activate({ bodyId: "maintenance-idle", activeRegionIds: [] });
  const originalPrune = persistence.pruneRecoveryEvidence.bind(persistence);
  persistence.pruneRecoveryEvidence = async policy => {
    markPruneStarted();
    return originalPrune(policy);
  };

  const first = session.runRecoveryEvidenceMaintenance();
  await pruneStarted;
  const second = session.runRecoveryEvidenceMaintenance();
  await assert.rejects(
    () => session.tick({ activeRegionIds: [], targetGameMicros: "10" }),
    /thermalTickDuringEvidenceMaintenance/,
  );
  assert.equal(persistence.retentionCalls, 1);

  let closeFinished = false;
  const closing = session.close().then(() => { closeFinished = true; });
  await Promise.resolve();
  assert.equal(closeFinished, false);
  assert.equal(persistence.closed, 0);

  const report: ThermalRecoveryEvidenceRetentionReport = {
    examinedEntries: 2, remainingEntries: 1, estimatedBytesBefore: 20, estimatedBytesAfter: 10,
    deletedEvidenceIds: ["old-evidence"], protectedQuarantinedScopes: [], overBudget: false,
  };
  releasePrune(report);
  assert.deepEqual(await first, { status: "completed", report });
  assert.deepEqual(await second, { status: "completed", report });
  await closing;
  assert.equal(persistence.closed, 1);
  assert.equal(session.isClosed, true);
});

test("evidence maintenance diagnostics retain bounded failure history and reset after success", async () => {
  const persistence = new FakePersistence();
  const lifecycle = new PlanetaryThermalApplicationLifecycle({
    async openPersistence() { return persistence; },
    createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
    recoveryEvidenceMaintenance: {
      intervalMs: 60_000,
      policy: {
        maxEntries: 50, maxBytes: 500_000, minRetainedPerScope: 1,
        olderThanUnixMs: 1, maxDeletesPerRun: 3,
      },
    },
    createRuntime() {
      return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
    },
  });
  const session = await lifecycle.activate({ bodyId: "maintenance-diagnostics", activeRegionIds: [] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    persistence.retentionFailure = "indexedDbQuotaExceeded";
    assert.deepEqual(await session.runRecoveryEvidenceMaintenance(), {
      status: "failed", reason: "indexedDbQuotaExceeded",
    });
    let diagnostics = session.recoveryEvidenceMaintenanceDiagnostics;
    assert.equal(diagnostics.totalRuns, 1);
    assert.equal(diagnostics.failedRuns, 1);
    assert.equal(diagnostics.consecutiveFailures, 1);
    assert.equal(diagnostics.history[0]?.result.status, "failed");
    assert.equal(diagnostics.nextEligibleAtUnixMs, now + 60_000);

    // A successful retry must respect the configured backoff window.
    now += 60_001;
    // Keep the independent session lease valid while advancing the maintenance clock.
    assert.ok(await persistence.renewLease(120_000));
    persistence.retentionFailure = null;
    persistence.retentionGate = Promise.resolve({
      examinedEntries: 1, remainingEntries: 1, estimatedBytesBefore: 12, estimatedBytesAfter: 12,
      deletedEvidenceIds: ["kept-evidence"], protectedQuarantinedScopes: ["regional:4"], overBudget: false,
    });
    const success = await session.runRecoveryEvidenceMaintenance();
    assert.equal(success.status, "completed");
    diagnostics = session.recoveryEvidenceMaintenanceDiagnostics;
    assert.equal(diagnostics.totalRuns, 2);
    assert.equal(diagnostics.completedRuns, 1);
    assert.equal(diagnostics.consecutiveFailures, 0);
    assert.equal(diagnostics.nextEligibleAtUnixMs, null);
    assert.ok(diagnostics.lastSuccessAtUnixMs !== null);
    assert.equal(diagnostics.history.length, 2);
    const exposed = diagnostics.history[1]?.result;
    if (exposed?.status === "completed") (exposed.report.deletedEvidenceIds as string[]).splice(0, 1);
    const freshDiagnostics = session.recoveryEvidenceMaintenanceDiagnostics;
    const retained = freshDiagnostics.history[1]?.result;
    assert.equal(retained?.status, "completed");
    if (retained?.status === "completed") assert.deepEqual(retained.report.deletedEvidenceIds, ["kept-evidence"]);
  } finally {
    Date.now = originalNow;
    await session.close();
  }
});

test("evidence maintenance applies exponential backoff and a single half-open circuit probe", async () => {
  const persistence = new FakePersistence();
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  try {
    const lifecycle = new PlanetaryThermalApplicationLifecycle({
      async openPersistence() { return persistence; },
      createInitialSnapshot(scope) { return Promise.resolve(snapshot(scope)); },
      recoveryEvidenceMaintenance: {
        intervalMs: 1_000,
        failureThreshold: 2,
        maxBackoffMs: 10_000,
        circuitCooldownMs: 5_000,
        policy: {
          maxEntries: 50, maxBytes: 500_000, minRetainedPerScope: 1,
          olderThanUnixMs: 1, maxDeletesPerRun: 3,
        },
      },
      createRuntime() {
        return { async tick() { return { ok: false, error: "unused" }; }, dispose() {} };
      },
    });
    const session = await lifecycle.activate({ bodyId: "maintenance-circuit-breaker", activeRegionIds: [] });
    persistence.retentionFailure = "temporaryStorageFailure";
    assert.deepEqual(await session.runRecoveryEvidenceMaintenance(), {
      status: "failed", reason: "temporaryStorageFailure",
    });
    let diagnostics = session.recoveryEvidenceMaintenanceDiagnostics;
    assert.equal(diagnostics.consecutiveFailures, 1);
    assert.equal(diagnostics.circuitState, "closed");
    assert.equal(diagnostics.nextEligibleAtUnixMs, now + 1_000);
    assert.deepEqual(await session.runRecoveryEvidenceMaintenance(), {
      status: "skipped", reason: "backoff",
    });

    now += 1_001;
    assert.deepEqual(await session.runRecoveryEvidenceMaintenance(), {
      status: "failed", reason: "temporaryStorageFailure",
    });
    diagnostics = session.recoveryEvidenceMaintenanceDiagnostics;
    assert.equal(diagnostics.circuitState, "open");
    assert.equal(diagnostics.circuitOpenUntilUnixMs, now + 5_000);
    assert.deepEqual(await session.runRecoveryEvidenceMaintenance(), {
      status: "skipped", reason: "circuit-open",
    });

    now += 5_001;
    persistence.retentionFailure = null;
    persistence.retentionGate = Promise.resolve({
      examinedEntries: 1, remainingEntries: 1, estimatedBytesBefore: 10, estimatedBytesAfter: 10,
      deletedEvidenceIds: [], protectedQuarantinedScopes: [], overBudget: false,
    });
    const probe = await session.runRecoveryEvidenceMaintenance();
    assert.equal(probe.status, "completed");
    diagnostics = session.recoveryEvidenceMaintenanceDiagnostics;
    assert.equal(diagnostics.circuitState, "closed");
    assert.equal(diagnostics.circuitOpenUntilUnixMs, null);
    assert.equal(diagnostics.nextEligibleAtUnixMs, null);
    assert.equal(diagnostics.consecutiveFailures, 0);
    await session.close();
  } finally {
    Date.now = originalNow;
  }
});
