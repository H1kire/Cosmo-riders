import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalLeaseRecord, ThermalLeaseStatus, ThermalLeaseToken, ThermalQuarantineRecord, ThermalRecoveryEvidenceRetentionPolicy, ThermalRecoveryEvidenceRetentionReport } from "./contracts/thermal-persistence";
import { ThermalLeaseCoordinator, type ThermalLeaseChannelFactory, type ThermalLeaseNotice } from "./thermal-lease-coordination";
import { PlanetaryThermalPersistenceRuntimeAdapter, type RecoveredThermalScope, type ThermalPersistenceRuntimeAdapterOptions } from "./thermal-persistence-runtime-adapter";
import type { PlanetaryThermalEventModel, PlanetaryThermalRuntime, PlanetaryThermalTickInput } from "./thermal-runtime";
import type { ThermalScheduledJob } from "./contracts/thermal-scheduler";
import type { PhysicalEventModelConfigurationSelection, PhysicalEventModelConfigurationResult } from "./physical-event-model-persistence";
import { PlanetaryPhysicalEventModelPersistence } from "./physical-event-model-persistence";
import { PlanetaryPhysicalEventModelRegistry } from "./physical-event-model-registry";
import { decideThermalRecoveryPolicy, type ThermalRecoveryPolicyDecision } from "./thermal-recovery-policy";
import type { ThermalRecoveryDiagnosticReport } from "./thermal-recovery-diagnostics";
import type { ThermalRecoveryEvidenceBundle } from "./thermal-recovery-evidence";

export interface ThermalApplicationPersistence {
  initialize(scope: ThermalScope, snapshot: ThermalReservoirSnapshot): Promise<boolean>;
  loadRecovered(scope: ThermalScope): Promise<RecoveredThermalScope>;
  acquireLease(ownerId: string, ttlMs: number): Promise<ThermalLeaseRecord | null>;
  renewLease(ttlMs: number): Promise<ThermalLeaseRecord | null>;
  releaseLease(): Promise<boolean>;
  getLeaseStatus(ownerId: string): Promise<ThermalLeaseStatus>;
  listQuarantines(): Promise<readonly ThermalQuarantineRecord[]>;
  putQuarantine(record: ThermalQuarantineRecord): Promise<ThermalQuarantineRecord>;
  clearQuarantine(expected: ThermalQuarantineRecord): Promise<boolean>;
  inspectRecovery?(scope: ThermalScope): Promise<ThermalRecoveryDiagnosticReport>;
  exportRecoveryEvidence?(scope: ThermalScope): Promise<ThermalRecoveryEvidenceBundle>;
  readRecoveryEvidence?(evidenceId: string): Promise<ThermalRecoveryEvidenceBundle | null>;
  listRecoveryEvidence?(scope?: ThermalScope): Promise<readonly {
    readonly evidenceId: string;
    readonly scope: ThermalScope;
    readonly capturedAtUnixMs: number;
    readonly digestHex: string;
  }[]>;
  pruneRecoveryEvidence?(policy: ThermalRecoveryEvidenceRetentionPolicy): Promise<ThermalRecoveryEvidenceRetentionReport>;
  close(): void;
}

export interface ThermalApplicationRuntime {
  tick(input: PlanetaryThermalTickInput): ReturnType<PlanetaryThermalRuntime["tick"]>;
  dispose(): void;
}

export interface PlanetaryThermalApplicationLifecycleOptions {
  readonly openPersistence: (bodyId: string) => Promise<ThermalApplicationPersistence>;
  readonly createRuntime: (
    persistence: ThermalApplicationPersistence,
    eventModelForScope?: (
      job: ThermalScheduledJob,
      opening: ThermalReservoirSnapshot,
    ) => Promise<PlanetaryThermalEventModel | null>,
  ) => ThermalApplicationRuntime;
  readonly physicalEventModels?: {
    readonly createRegistry: (bodyId: string) => PlanetaryPhysicalEventModelRegistry;
    readonly initialSelections: (bodyId: string) => Promise<readonly PhysicalEventModelConfigurationSelection[]>;
    /** Optional explicit model selection for Regional scopes first activated after planet startup. */
    readonly defaultRegionalSelections?: (bodyId: string, regionId: number) => Promise<readonly { readonly modelId: string; readonly version: string }[]>;
    readonly openConfiguration?: (
      bodyId: string,
      registry: PlanetaryPhysicalEventModelRegistry,
    ) => Promise<PlanetaryPhysicalEventModelPersistence>;
  };
  readonly createInitialSnapshot: (scope: ThermalScope) => Promise<ThermalReservoirSnapshot>;
  readonly crossTabLease?: {
    readonly ttlMs?: number;
    readonly heartbeatIntervalMs?: number;
    readonly createOwnerId?: (bodyId: string) => string;
    readonly channelFactory?: ThermalLeaseChannelFactory | null;
  };
  /** Opt-in idle maintenance; archive pruning never runs inside a simulation tick. */
  readonly recoveryEvidenceMaintenance?: {
    readonly intervalMs: number;
    readonly policy: ThermalRecoveryEvidenceRetentionPolicy;
    /** Consecutive failed passes required to open the circuit. Defaults to 3. */
    readonly failureThreshold?: number;
    /** Upper bound for exponential retry delay. Defaults to 15 minutes. */
    readonly maxBackoffMs?: number;
    /** Minimum open-circuit cooldown before one half-open probe. Defaults to 60 seconds. */
    readonly circuitCooldownMs?: number;
  };
}

export interface PlanetaryThermalCatchUpBudget {
  readonly maxSteps: number;
  readonly maxWallClockMs: number;
}

export interface PlanetaryThermalActivation {
  readonly bodyId: string;
  readonly activeRegionIds: readonly number[];
  /** Current authoritative game time; if supplied, bounded offline catch-up runs before activation completes. */
  readonly currentGameMicros?: string;
  readonly catchUpBudget?: PlanetaryThermalCatchUpBudget;
}

export interface PlanetaryThermalCatchUpResult {
  readonly status: "complete" | "budget-exhausted" | "blocked";
  readonly steps: number;
  readonly elapsedWallClockMs: number;
  readonly targetGameMicros: string;
  readonly remainingScopes: readonly string[];
  readonly reason?: string;
}

/** Opens an isolated IndexedDB database for one planet; scope keys are body-local. */
export function openPlanetaryThermalPersistenceForBody(
  bodyId: string,
  options: Omit<ThermalPersistenceRuntimeAdapterOptions, "databaseName">,
): Promise<PlanetaryThermalPersistenceRuntimeAdapter> {
  validateBodyId(bodyId);
  return PlanetaryThermalPersistenceRuntimeAdapter.open({
    ...options,
    databaseName: `cosmo-riders-planetary-thermal:${encodeURIComponent(bodyId)}`,
  });
}

interface ResolvedThermalLeaseOptions {
  readonly ttlMs: number;
  readonly heartbeatIntervalMs: number;
  readonly createOwnerId: (bodyId: string) => string;
}

function resolveLeaseOptions(input: PlanetaryThermalApplicationLifecycleOptions["crossTabLease"]): ResolvedThermalLeaseOptions {
  const ttlMs = input?.ttlMs ?? 15_000;
  const heartbeatIntervalMs = input?.heartbeatIntervalMs ?? 5_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000
      || !Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 100
      || heartbeatIntervalMs * 2 >= ttlMs) {
    throw new Error("thermalLeaseTimingConfigurationInvalid");
  }
  return {
    ttlMs,
    heartbeatIntervalMs,
    createOwnerId: input?.createOwnerId ?? (() => {
      const randomId = globalThis.crypto?.randomUUID?.();
      return randomId ?? `thermal-tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }),
  };
}

function validateBodyId(bodyId: string): void {
  if (!bodyId.trim()) throw new Error("thermalBodyIdRequired");
}

export class ThermalRecoveryPolicyError extends Error {
  constructor(
    readonly decision: ThermalRecoveryPolicyDecision,
    readonly report: ThermalRecoveryDiagnosticReport,
    readonly evidence: ThermalRecoveryEvidenceBundle | null,
  ) {
    super(`thermalRecoveryPolicyBlocked:${decision.reason}`);
    this.name = "ThermalRecoveryPolicyError";
  }
}

async function inspectAndDecideRecovery(
  persistence: ThermalApplicationPersistence,
  scope: ThermalScope,
  existingQuarantine: ThermalQuarantineRecord | null = null,
): Promise<{
  readonly decision: ThermalRecoveryPolicyDecision;
  readonly report: ThermalRecoveryDiagnosticReport;
  readonly evidence: ThermalRecoveryEvidenceBundle | null;
} | null> {
  if (!persistence.inspectRecovery) return null;
  const report = await persistence.inspectRecovery(scope);
  const decision = decideThermalRecoveryPolicy({ report, existingQuarantine });
  let evidence: ThermalRecoveryEvidenceBundle | null = null;
  if (decision.evidenceRequired && persistence.exportRecoveryEvidence) {
    try { evidence = await persistence.exportRecoveryEvidence(scope); } catch { /* retain the block/quarantine decision */ }
  }
  return { decision, report, evidence };
}

function isThermalScopeCorruption(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.startsWith("thermalPersistenceRecoveryFailed:")
    || error.message === "thermalPersistenceHeadDoesNotMatchJournal"
    || error.message === "thermalAuthoritativeRecoveryResultInvalid";
}

function validateRegionIds(ids: readonly number[]): void {
  if (new Set(ids).size !== ids.length
      || ids.some(id => !Number.isSafeInteger(id) || id < 0 || id > 0xffff_ffff)) {
    throw new Error("thermalActiveRegionIdsInvalid");
  }
}

/**
 * Owns one live thermal session per planet. Regional state is loaded lazily
 * when it becomes active; deactivation aborts in-flight work and releases
 * both the bounded Worker runtime and the host persistence connection.
 */
export class PlanetaryThermalApplicationLifecycle {
  private readonly sessions = new Map<string, PlanetaryThermalApplicationSession>();
  private readonly activating = new Set<string>();
  private disposed = false;

  constructor(private readonly options: PlanetaryThermalApplicationLifecycleOptions) {}

  async activate(input: PlanetaryThermalActivation): Promise<PlanetaryThermalApplicationSession> {
    if (this.disposed) throw new Error("thermalApplicationLifecycleDisposed");
    validateBodyId(input.bodyId);
    validateRegionIds(input.activeRegionIds);
    if (this.sessions.has(input.bodyId) || this.activating.has(input.bodyId)) throw new Error("thermalRuntimeAlreadyActiveForPlanet");
    this.activating.add(input.bodyId);

    let persistence: ThermalApplicationPersistence | null = null;
    let leaseAcquired = false;
    let acquiredLeaseToken: ThermalLeaseToken | null = null;
    let leaseCoordinator: ThermalLeaseCoordinator | null = null;
    let unsubscribeLeaseNotices: (() => void) | null = null;
    let activationHeartbeat: ReturnType<typeof setInterval> | null = null;
    let activationHeartbeatInFlight = false;
    let activationLeaseLost = false;
    const leaseOptions = resolveLeaseOptions(this.options.crossTabLease);
    let runtime: ThermalApplicationRuntime | null = null;
    let session: PlanetaryThermalApplicationSession | null = null;
    const quarantinedRegions = new Map<number, ThermalQuarantineRecord>();
    const recoveryEvidence = new Map<string, ThermalRecoveryEvidenceBundle>();
    let modelConfiguration: PlanetaryPhysicalEventModelPersistence | null = null;
    let modelProvider: ((job: ThermalScheduledJob, opening: ThermalReservoirSnapshot) => Promise<PlanetaryThermalEventModel | null>) | undefined;
    let ensureModelScope: ((scope: ThermalScope) => Promise<void>) | null = null;
    try {
      persistence = await this.options.openPersistence(input.bodyId);
      const ownerId = leaseOptions.createOwnerId(input.bodyId);
      if (!ownerId.trim()) throw new Error("thermalLeaseOwnerIdInvalid");
      const lease = await persistence.acquireLease(ownerId, leaseOptions.ttlMs);
      if (!lease) throw new Error("thermalPlanetAlreadyOwnedByAnotherTab");
      leaseAcquired = true;
      const leaseToken: ThermalLeaseToken = { ownerId: lease.ownerId, generation: lease.generation };
      for (const record of await persistence.listQuarantines()) {
        if (record.schemaVersion !== 1 || record.scope.kind !== "regional"
            || !Number.isSafeInteger(record.scope.regionId) || record.scope.regionId < 0) {
          throw new Error("thermalQuarantineMetadataInvalid");
        }
        quarantinedRegions.set(record.scope.regionId, record);
      }
      acquiredLeaseToken = leaseToken;
      leaseCoordinator = new ThermalLeaseCoordinator(input.bodyId, ownerId, {
        channelFactory: this.options.crossTabLease?.channelFactory,
      });
      leaseCoordinator.publish("acquired", leaseToken);
      const assertActivationLease = () => {
        if (activationLeaseLost) throw new Error("thermalPlanetLeaseLostDuringActivation");
      };
      unsubscribeLeaseNotices = leaseCoordinator.subscribe(notice => {
        if (notice.ownerId === ownerId) return;
        void persistence!.getLeaseStatus(ownerId).then(status => {
          if (status.state !== "ownedByThisTab"
              || status.lease.ownerId !== ownerId
              || status.lease.generation !== leaseToken.generation) {
            activationLeaseLost = true;
            void session?.handleLeaseLoss();
          }
        }).catch(() => {
          activationLeaseLost = true;
          void session?.handleLeaseLoss();
        });
      });
      activationHeartbeat = setInterval(() => {
        if (activationHeartbeatInFlight || activationLeaseLost) return;
        activationHeartbeatInFlight = true;
        void persistence!.renewLease(leaseOptions.ttlMs).then(renewed => {
          if (!renewed) {
            activationLeaseLost = true;
            leaseCoordinator?.publish("lost", leaseToken);
          } else {
            leaseCoordinator?.publish("renewed", leaseToken);
          }
        }).catch(() => {
          activationLeaseLost = true;
          leaseCoordinator?.publish("lost", leaseToken);
        }).finally(() => {
          activationHeartbeatInFlight = false;
        });
      }, leaseOptions.heartbeatIntervalMs);
      if (this.options.physicalEventModels) {
        const modelOptions = this.options.physicalEventModels;
        const registry = modelOptions.createRegistry(input.bodyId);
        modelConfiguration = await (modelOptions.openConfiguration
          ? modelOptions.openConfiguration(input.bodyId, registry)
          : PlanetaryPhysicalEventModelPersistence.open(input.bodyId, registry));
        assertActivationLease();
        let restored = await modelConfiguration.loadAndValidate();
        assertActivationLease();
        if (restored.ok === false && restored.error === "invalidConfiguration"
            && restored.detail === "configurationNotFound") {
          const initialSelections = await modelOptions.initialSelections(input.bodyId);
          assertActivationLease();
          const saved = await modelConfiguration.save(null, initialSelections);
          // A second tab may have initialized the same planet after our first read.
          // On CAS conflict, validate and adopt that durable configuration instead.
          if (saved.ok === false && saved.error !== "revisionConflict") {
            throw new Error(`physicalEventModelInitialConfigurationRejected:${saved.error}`);
          }
          restored = await modelConfiguration.loadAndValidate();
          assertActivationLease();
        }
        if (restored.ok === false) {
          throw new Error(`physicalEventModelConfigurationRejected:${restored.error}${restored.detail ? `:${restored.detail}` : ""}`);
        }
        const ensureScope = async (scope: ThermalScope): Promise<void> => {
          const current = await modelConfiguration!.selectionsForScope(scope);
          assertActivationLease();
          if (current.ok) return;
          if (scope.kind !== "regional" || !modelOptions.defaultRegionalSelections) {
            throw new Error(`physicalEventModelScopeConfigurationMissing:${scope.kind === "global" ? "global" : `regional:${scope.regionId}`}`);
          }
          const configuration = await modelConfiguration!.loadAndValidate();
          assertActivationLease();
          if (configuration.ok === false) {
            throw new Error(`physicalEventModelConfigurationRejected:${configuration.error}`);
          }
          const defaults = await modelOptions.defaultRegionalSelections(input.bodyId, scope.regionId);
          assertActivationLease();
          const saved = await modelConfiguration!.save(configuration.configuration.revision, [
            ...configuration.configuration.scopeBindings.map(binding => ({
              scope: binding.scope,
              selections: binding.selections,
            })),
            { scope, selections: defaults },
          ]);
          assertActivationLease();
          if (saved.ok === false) throw new Error(`physicalEventModelRegionalBindingRejected:${saved.error}`);
        };
        ensureModelScope = ensureScope;
        const requiredScopes: ThermalScope[] = [
          { kind: "global" },
          ...input.activeRegionIds.filter(regionId => !quarantinedRegions.has(regionId)).map(regionId => ({ kind: "regional" as const, regionId })),
        ];
        for (const scope of requiredScopes) {
          await ensureScope(scope);
          assertActivationLease();
        }
        modelProvider = async (job) => {
          const selected = await modelConfiguration!.selectionsForScope(job.scope);
          if (selected.ok === false) {
            throw new Error(`physicalEventModelScopeConfigurationMissing:${selected.detail ?? selected.error}`);
          }
          const resolved = registry.resolveForScope(job.scope, selected.selections.map(selection => ({
            ...selection,
            scope: job.scope,
          })));
          if (resolved.ok === false) {
            throw new Error(`physicalEventModelRegistryRejected:${resolved.error}${resolved.detail ? `:${resolved.detail}` : ""}`);
          }
          return resolved.model;
        };
      }
      assertActivationLease();
      const globalScope: ThermalScope = { kind: "global" };
      let global: ThermalReservoirSnapshot;
      try {
        global = await this.loadOrInitialize(persistence, globalScope);
      } catch (error) {
        const inspected = await inspectAndDecideRecovery(persistence, globalScope);
        if (inspected) {
          if (inspected.evidence) recoveryEvidence.set("global", inspected.evidence);
          if (inspected.decision.action !== "allow") {
            throw new ThermalRecoveryPolicyError(inspected.decision, inspected.report, inspected.evidence);
          }
        }
        throw error;
      }
      assertActivationLease();
      const regions = new Map<number, ThermalReservoirSnapshot>();
      for (const id of input.activeRegionIds) {
        if (quarantinedRegions.has(id)) continue;
        const scope = { kind: "regional" as const, regionId: id };
        try {
          regions.set(id, await this.loadOrInitialize(persistence, scope));
        } catch (error) {
          const inspected = await inspectAndDecideRecovery(persistence, scope);
          if (inspected) {
            if (inspected.evidence) recoveryEvidence.set(`regional:${id}`, inspected.evidence);
            if (inspected.decision.action === "quarantine") {
              const failureCode = inspected.report.failure?.code ?? "recoveryCorruption";
              const digest = inspected.evidence?.integrity.digestHex ?? "evidence-unavailable";
              const record: ThermalQuarantineRecord = {
                schemaVersion: 1,
                scope,
                reason: `thermalRecoveryPolicy:${failureCode}:sha256:${digest}`,
                detectedAtUnixMs: Date.now(),
              };
              quarantinedRegions.set(id, await persistence.putQuarantine(record));
              continue;
            }
            if (inspected.decision.action === "remain-quarantined") continue;
            if (inspected.decision.action === "block") {
              throw new ThermalRecoveryPolicyError(inspected.decision, inspected.report, inspected.evidence);
            }
            throw error;
          }
          if (!isThermalScopeCorruption(error)) throw error;
          const record: ThermalQuarantineRecord = {
            schemaVersion: 1,
            scope,
            reason: error instanceof Error ? error.message : String(error),
            detectedAtUnixMs: Date.now(),
          };
          quarantinedRegions.set(id, await persistence.putQuarantine(record));
        }
        assertActivationLease();
      }
      assertActivationLease();
      if (this.disposed) throw new Error("thermalApplicationLifecycleDisposed");
      if (activationHeartbeat !== null) { clearInterval(activationHeartbeat); activationHeartbeat = null; }
      runtime = this.options.createRuntime(persistence, modelProvider);
      session = new PlanetaryThermalApplicationSession(
        input.bodyId, persistence, runtime, global, regions,
        async (scope) => {
          if (modelConfiguration && scope.kind === "regional") {
            if (!ensureModelScope) throw new Error("physicalEventModelScopeResolverUnavailable");
            await ensureModelScope(scope);
          }
          return this.loadOrInitialize(persistence!, scope);
        },
        quarantinedRegions,
        recoveryEvidence,
        () => this.sessions.delete(input.bodyId),
        leaseOptions,
        modelConfiguration,
        leaseToken,
        leaseCoordinator,
        () => { unsubscribeLeaseNotices?.(); unsubscribeLeaseNotices = null; },
        this.options.recoveryEvidenceMaintenance,
      );
      this.sessions.set(input.bodyId, session);
      await session.refreshAuthoritativeState(input.activeRegionIds);
      if (input.currentGameMicros !== undefined) {
        const healthyRegionIds = input.activeRegionIds.filter(id => !quarantinedRegions.has(id));
        const catchUp = await session.catchUp({
          targetGameMicros: input.currentGameMicros,
          activeRegionIds: healthyRegionIds,
          budget: input.catchUpBudget ?? { maxSteps: 8, maxWallClockMs: 12 },
        });
        const quarantinedIds = input.activeRegionIds.filter(id => quarantinedRegions.has(id)).sort((a, b) => a - b);
        session.setLastCatchUpResult(quarantinedIds.length > 0 ? {
          ...catchUp,
          status: "blocked",
          remainingScopes: [...catchUp.remainingScopes, ...quarantinedIds.map(id => `regional:${id}`)],
          reason: `thermalRegionalScopesQuarantined:${quarantinedIds.join(",")}` ,
        } : catchUp);
      }
      return session;
    } catch (error) {
      if (activationHeartbeat !== null) { clearInterval(activationHeartbeat); activationHeartbeat = null; }
      unsubscribeLeaseNotices?.();
      this.sessions.delete(input.bodyId);
      if (session) {
        await session.close();
      } else {
        runtime?.dispose();
        try {
          if (leaseAcquired) {
            const released = await persistence?.releaseLease();
            if (released && acquiredLeaseToken) leaseCoordinator?.publish("released", acquiredLeaseToken);
            else if (acquiredLeaseToken) leaseCoordinator?.publish("lost", acquiredLeaseToken);
          }
        } finally {
          leaseCoordinator?.close();
          persistence?.close();
          modelConfiguration?.close();
        }
      }
      throw error;
    } finally {
      this.activating.delete(input.bodyId);
    }
  }

  async deactivate(bodyId: string): Promise<boolean> {
    const session = this.sessions.get(bodyId);
    if (!session) return false;
    await session.close();
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.all([...this.sessions.values()].map(session => session.close()));
  }

  get activePlanetIds(): readonly string[] {
    return [...this.sessions.keys()].sort();
  }

  private async loadOrInitialize(
    persistence: ThermalApplicationPersistence,
    scope: ThermalScope,
  ): Promise<ThermalReservoirSnapshot> {
    try {
      return (await persistence.loadRecovered(scope)).snapshot;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "thermalPersistenceNotInitialized") throw error;
      const initial = await this.options.createInitialSnapshot(scope);
      if (!sameScope(initial.scope, scope)) throw new Error("thermalInitialSnapshotScopeMismatch");
      if (!await persistence.initialize(scope, initial)) {
        // Another tab may have initialized the scope after our first read.
        return (await persistence.loadRecovered(scope)).snapshot;
      }
      return (await persistence.loadRecovered(scope)).snapshot;
    }
  }
}

function scopeKey(scope: ThermalScope): string {
  return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
}

function sameScope(a: ThermalScope, b: ThermalScope): boolean {
  return a.kind === b.kind && (a.kind === "global"
    || (b.kind === "regional" && a.regionId === b.regionId));
}

export type ThermalEvidenceMaintenanceResult =
  | { readonly status: "completed"; readonly report: ThermalRecoveryEvidenceRetentionReport }
  | { readonly status: "skipped"; readonly reason: "closed" | "tick-running" | "unsupported" | "backoff" | "circuit-open" }
  | { readonly status: "lease-lost" }
  | { readonly status: "failed"; readonly reason: string };

export interface ThermalEvidenceMaintenanceDiagnostic {
  readonly runId: number;
  readonly startedAtUnixMs: number;
  readonly finishedAtUnixMs: number;
  readonly durationMs: number;
  readonly result: ThermalEvidenceMaintenanceResult;
}

export interface ThermalEvidenceMaintenanceDiagnostics {
  readonly totalRuns: number;
  readonly completedRuns: number;
  readonly skippedRuns: number;
  readonly failedRuns: number;
  readonly leaseLosses: number;
  readonly consecutiveFailures: number;
  readonly lastSuccessAtUnixMs: number | null;
  readonly nextEligibleAtUnixMs: number | null;
  readonly circuitState: "closed" | "open" | "half-open";
  readonly circuitOpenUntilUnixMs: number | null;
  readonly history: readonly ThermalEvidenceMaintenanceDiagnostic[];
}

export class PlanetaryThermalApplicationSession {
  private closed = false;
  private ticking = false;
  private activeAbort: AbortController | null = null;
  private activeTickFinished: Promise<void> | null = null;
  private finishActiveTick: (() => void) | null = null;
  private regionCursor: number | null = null;
  private lastCatchUpResult: PlanetaryThermalCatchUpResult | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closing: Promise<void> | null = null;
  private heartbeatInFlight = false;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private maintenanceInFlight: Promise<ThermalEvidenceMaintenanceResult> | null = null;
  private maintenanceRunId = 0;
  private maintenanceCompletedRuns = 0;
  private maintenanceSkippedRuns = 0;
  private maintenanceFailedRuns = 0;
  private maintenanceLeaseLosses = 0;
  private maintenanceConsecutiveFailures = 0;
  private maintenanceLastSuccessAtUnixMs: number | null = null;
  private maintenanceNextEligibleAtUnixMs: number | null = null;
  private maintenanceCircuitState: "closed" | "open" | "half-open" = "closed";
  private maintenanceCircuitOpenUntilUnixMs: number | null = null;
  private readonly maintenanceHistory: ThermalEvidenceMaintenanceDiagnostic[] = [];
  private readonly leaseToken: ThermalLeaseToken;
  private readonly leaseCoordinator: ThermalLeaseCoordinator;
  private readonly unsubscribeLeaseNotices: () => void;
  private readonly recoveredScopes = new Map<string, RecoveredThermalScope>();
  private readonly recoveryEvidence: Map<string, ThermalRecoveryEvidenceBundle>;

  constructor(
    readonly bodyId: string,
    private readonly persistence: ThermalApplicationPersistence,
    private readonly runtime: ThermalApplicationRuntime,
    private globalSnapshot: ThermalReservoirSnapshot,
    private readonly regionalSnapshots: Map<number, ThermalReservoirSnapshot>,
    private readonly loadRegion: (scope: ThermalScope) => Promise<ThermalReservoirSnapshot>,
    private readonly quarantinedRegions: Map<number, ThermalQuarantineRecord>,
    recoveryEvidence: Map<string, ThermalRecoveryEvidenceBundle>,
    private readonly onClose: () => void,
    private readonly leaseOptions: ResolvedThermalLeaseOptions,
    private readonly modelConfiguration: PlanetaryPhysicalEventModelPersistence | null,
    leaseToken: ThermalLeaseToken,
    leaseCoordinator: ThermalLeaseCoordinator,
    unsubscribeLeaseNotices: () => void,
    private readonly recoveryEvidenceMaintenance?: PlanetaryThermalApplicationLifecycleOptions["recoveryEvidenceMaintenance"],
  ) {
    this.recoveryEvidence = recoveryEvidence;
    this.leaseToken = leaseToken;
    this.leaseCoordinator = leaseCoordinator;
    this.unsubscribeLeaseNotices = unsubscribeLeaseNotices;
    this.leaseCoordinator.subscribe(notice => { void this.verifyLeaseAfterNotice(notice); });
    this.heartbeatTimer = setInterval(() => { void this.renewLeaseHeartbeat(); }, leaseOptions.heartbeatIntervalMs);
    if (recoveryEvidenceMaintenance) {
      if (!Number.isSafeInteger(recoveryEvidenceMaintenance.intervalMs) || recoveryEvidenceMaintenance.intervalMs < 1_000
          || (recoveryEvidenceMaintenance.failureThreshold !== undefined
            && (!Number.isSafeInteger(recoveryEvidenceMaintenance.failureThreshold) || recoveryEvidenceMaintenance.failureThreshold < 1))
          || (recoveryEvidenceMaintenance.maxBackoffMs !== undefined
            && (!Number.isSafeInteger(recoveryEvidenceMaintenance.maxBackoffMs) || recoveryEvidenceMaintenance.maxBackoffMs < recoveryEvidenceMaintenance.intervalMs))
          || (recoveryEvidenceMaintenance.circuitCooldownMs !== undefined
            && (!Number.isSafeInteger(recoveryEvidenceMaintenance.circuitCooldownMs) || recoveryEvidenceMaintenance.circuitCooldownMs < 1_000))) {
        throw new Error("thermalEvidenceMaintenanceConfigurationInvalid");
      }
      this.maintenanceTimer = setInterval(() => { void this.runRecoveryEvidenceMaintenance(); }, recoveryEvidenceMaintenance.intervalMs);
    }
  }

  private async renewLeaseHeartbeat(): Promise<void> {
    if (this.closed || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    let renewed = false;
    try {
      const lease = await this.persistence.renewLease(this.leaseOptions.ttlMs);
      renewed = lease !== null;
      if (lease) this.leaseCoordinator.publish("renewed", this.leaseToken);
    } catch {
      // Losing certainty about ownership is treated as losing the lease.
    } finally {
      this.heartbeatInFlight = false;
    }
    if (!renewed) {
      this.leaseCoordinator.publish("lost", this.leaseToken);
      await this.close();
    }
  }

  private async verifyLeaseAfterNotice(notice: ThermalLeaseNotice): Promise<void> {
    if (this.closed || notice.ownerId === this.leaseToken.ownerId) return;
    try {
      const status = await this.persistence.getLeaseStatus(this.leaseToken.ownerId);
      if (status.state !== "ownedByThisTab"
          || status.lease.ownerId !== this.leaseToken.ownerId
          || status.lease.generation !== this.leaseToken.generation) {
        await this.handleLeaseLoss();
      }
    } catch {
      await this.handleLeaseLoss();
    }
  }

  getRecoveryEvidence(scope: ThermalScope): ThermalRecoveryEvidenceBundle | null {
    return this.recoveryEvidence.get(scopeKey(scope)) ?? null;
  }

  /** Durable archive index; remains available after the in-memory session is recreated. */
  async listArchivedRecoveryEvidence(scope?: ThermalScope): Promise<readonly {
    readonly evidenceId: string;
    readonly scope: ThermalScope;
    readonly capturedAtUnixMs: number;
    readonly digestHex: string;
  }[]> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (!this.persistence.listRecoveryEvidence) throw new Error("thermalPersistenceEvidenceArchiveUnsupported");
    return this.persistence.listRecoveryEvidence(scope);
  }

  /** Loads a durable evidence bundle and verifies its digest in the persistence adapter. */
  async readArchivedRecoveryEvidence(evidenceId: string): Promise<ThermalRecoveryEvidenceBundle | null> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (!this.persistence.readRecoveryEvidence) throw new Error("thermalPersistenceEvidenceArchiveUnsupported");
    return this.persistence.readRecoveryEvidence(evidenceId);
  }

  async handleLeaseLoss(): Promise<void> {
    if (this.closed) return;
    this.leaseCoordinator.publish("lost", this.leaseToken);
    await this.close();
  }

  async loadPhysicalEventModelConfiguration(): Promise<PhysicalEventModelConfigurationResult> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (!this.modelConfiguration) return { ok: false, error: "invalidConfiguration", detail: "physicalEventModelsNotConfigured" };
    return this.modelConfiguration.loadAndValidate();
  }

  async updatePhysicalEventModels(
    expectedRevision: string,
    selections: readonly PhysicalEventModelConfigurationSelection[],
  ): Promise<PhysicalEventModelConfigurationResult> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (this.ticking) throw new Error("thermalModelConfigurationUpdateDuringTick");
    if (!this.modelConfiguration) return { ok: false, error: "invalidConfiguration", detail: "physicalEventModelsNotConfigured" };
    const hasScope = (scope: ThermalScope) => selections.some(binding => sameScope(binding.scope, scope));
    if (!hasScope({ kind: "global" })
        || [...this.regionalSnapshots.keys()].some(regionId => !hasScope({ kind: "regional", regionId }))) {
      return { ok: false, error: "scopeMismatch", detail: "activeScopeBindingRequired" };
    }
    return this.modelConfiguration.save(expectedRevision, selections);
  }

  /**
   * Runs one bounded archive-retention pass only while the session is idle.
   * Calls are coalesced; lease ownership is revalidated before destructive work.
   */
  async runRecoveryEvidenceMaintenance(): Promise<ThermalEvidenceMaintenanceResult> {
    if (this.maintenanceInFlight) return this.maintenanceInFlight;
    const startedAtUnixMs = Date.now();
    const runId = ++this.maintenanceRunId;
    const record = (result: ThermalEvidenceMaintenanceResult): ThermalEvidenceMaintenanceResult => {
      const finishedAtUnixMs = Date.now();
      if (result.status === "completed") {
        this.maintenanceCompletedRuns++;
        this.maintenanceConsecutiveFailures = 0;
        this.maintenanceLastSuccessAtUnixMs = finishedAtUnixMs;
        this.maintenanceNextEligibleAtUnixMs = null;
        this.maintenanceCircuitState = "closed";
        this.maintenanceCircuitOpenUntilUnixMs = null;
      } else if (result.status === "skipped") {
        this.maintenanceSkippedRuns++;
      } else if (result.status === "lease-lost") {
        this.maintenanceLeaseLosses++;
        this.maintenanceConsecutiveFailures++;
      } else {
        this.maintenanceFailedRuns++;
        this.maintenanceConsecutiveFailures++;
        const config = this.recoveryEvidenceMaintenance;
        if (config) {
          const maxBackoffMs = config.maxBackoffMs ?? Math.max(config.intervalMs, 15 * 60_000);
          const exponent = Math.min(this.maintenanceConsecutiveFailures - 1, 30);
          const delayMs = Math.min(config.intervalMs * (2 ** exponent), maxBackoffMs);
          this.maintenanceNextEligibleAtUnixMs = finishedAtUnixMs + delayMs;
          const failureThreshold = config.failureThreshold ?? 3;
          if (this.maintenanceConsecutiveFailures >= failureThreshold) {
            const cooldownMs = config.circuitCooldownMs ?? 60_000;
            this.maintenanceCircuitState = "open";
            this.maintenanceCircuitOpenUntilUnixMs = finishedAtUnixMs + Math.max(delayMs, cooldownMs);
            this.maintenanceNextEligibleAtUnixMs = this.maintenanceCircuitOpenUntilUnixMs;
          }
        }
      }
      this.maintenanceHistory.push({
        runId, startedAtUnixMs, finishedAtUnixMs,
        durationMs: Math.max(0, finishedAtUnixMs - startedAtUnixMs),
        result,
      });
      if (this.maintenanceHistory.length > 32) this.maintenanceHistory.shift();
      return result;
    };
    if (this.closed) return record({ status: "skipped", reason: "closed" });
    if (this.ticking) return record({ status: "skipped", reason: "tick-running" });
    if (!this.recoveryEvidenceMaintenance || !this.persistence.pruneRecoveryEvidence) {
      return record({ status: "skipped", reason: "unsupported" });
    }
    const now = Date.now();
    if (this.maintenanceCircuitState === "open") {
      if (this.maintenanceCircuitOpenUntilUnixMs === null || now < this.maintenanceCircuitOpenUntilUnixMs) {
        return record({ status: "skipped", reason: "circuit-open" });
      }
      this.maintenanceCircuitState = "half-open";
    }
    if (this.maintenanceNextEligibleAtUnixMs !== null && now < this.maintenanceNextEligibleAtUnixMs) {
      return record({ status: "skipped", reason: "backoff" });
    }
    const task = (async (): Promise<ThermalEvidenceMaintenanceResult> => {
      try {
        const lease = await this.persistence.getLeaseStatus(this.leaseToken.ownerId);
        if (lease.state !== "ownedByThisTab"
            || lease.lease.ownerId !== this.leaseToken.ownerId
            || lease.lease.generation !== this.leaseToken.generation) {
          this.leaseCoordinator.publish("lost", this.leaseToken);
          // Defer close until this maintenance promise settles; close awaits it.
          setTimeout(() => { void this.close(); }, 0);
          return { status: "lease-lost" };
        }
        if (this.closed) return { status: "skipped", reason: "closed" };
        if (this.ticking) return { status: "skipped", reason: "tick-running" };
        const report = await this.persistence.pruneRecoveryEvidence(this.recoveryEvidenceMaintenance.policy);
        return { status: "completed", report };
      } catch (error) {
        return {
          status: "failed",
          reason: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512),
        };
      }
    })();
    const tracked = task.then(record);
    this.maintenanceInFlight = tracked;
    try {
      return await tracked;
    } finally {
      if (this.maintenanceInFlight === tracked) this.maintenanceInFlight = null;
    }
  }

  get recoveryEvidenceMaintenanceDiagnostics(): ThermalEvidenceMaintenanceDiagnostics {
    return {
      totalRuns: this.maintenanceRunId,
      completedRuns: this.maintenanceCompletedRuns,
      skippedRuns: this.maintenanceSkippedRuns,
      failedRuns: this.maintenanceFailedRuns,
      leaseLosses: this.maintenanceLeaseLosses,
      consecutiveFailures: this.maintenanceConsecutiveFailures,
      lastSuccessAtUnixMs: this.maintenanceLastSuccessAtUnixMs,
      nextEligibleAtUnixMs: this.maintenanceNextEligibleAtUnixMs,
      circuitState: this.maintenanceCircuitState,
      circuitOpenUntilUnixMs: this.maintenanceCircuitOpenUntilUnixMs,
      history: this.maintenanceHistory.map(entry => ({
        ...entry,
        result: entry.result.status === "completed"
          ? { status: "completed" as const, report: {
              ...entry.result.report,
              deletedEvidenceIds: [...entry.result.report.deletedEvidenceIds],
              protectedQuarantinedScopes: [...entry.result.report.protectedQuarantinedScopes],
            } }
          : { ...entry.result },
      })),
    };
  }

  async tick(input: {
    readonly activeRegionIds: readonly number[];
    readonly targetGameMicros: string;
    readonly signal?: AbortSignal;
  }): ReturnType<PlanetaryThermalRuntime["tick"]> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (this.ticking) throw new Error("thermalTickAlreadyRunning");
    if (this.maintenanceInFlight) throw new Error("thermalTickDuringEvidenceMaintenance");
    validateRegionIds(input.activeRegionIds);
    const blockedRegion = input.activeRegionIds.find(id => this.quarantinedRegions.has(id));
    if (blockedRegion !== undefined) throw new Error(`thermalRegionalScopeQuarantined:${blockedRegion}`);
    this.ticking = true;
    this.activeTickFinished = new Promise(resolve => { this.finishActiveTick = resolve; });
    const controller = new AbortController();
    this.activeAbort = controller;
    const abort = () => controller.abort();
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) controller.abort();

    try {
      for (const id of input.activeRegionIds) {
        if (!this.regionalSnapshots.has(id)) {
          try {
            const snapshot = await this.loadRegion({ kind: "regional", regionId: id });
            this.regionalSnapshots.set(id, snapshot);
          } catch (error) {
            const scope: ThermalScope = { kind: "regional", regionId: id };
            const inspected = await inspectAndDecideRecovery(this.persistence, scope);
            if (inspected) {
              if (inspected.evidence) this.recoveryEvidence.set(scopeKey(scope), inspected.evidence);
              if (inspected.decision.action === "quarantine") {
                const failureCode = inspected.report.failure?.code ?? "recoveryCorruption";
                const digest = inspected.evidence?.integrity.digestHex ?? "evidence-unavailable";
                await this.persistRegionalQuarantine(
                  id,
                  `thermalRecoveryPolicy:${failureCode}:sha256:${digest}`,
                );
                throw new Error(`thermalRegionalScopeQuarantined:${id}`);
              }
              if (inspected.decision.action === "block") {
                this.scheduleLeaseLoss();
                throw new ThermalRecoveryPolicyError(inspected.decision, inspected.report, inspected.evidence);
              }
            } else if (isThermalScopeCorruption(error)) {
              await this.persistRegionalQuarantine(id, error instanceof Error ? error.message : String(error));
              throw new Error(`thermalRegionalScopeQuarantined:${id}`);
            }
            throw error;
          }
        }
      }
      if (controller.signal.aborted) throw new DOMException("Thermal tick aborted.", "AbortError");
      await this.refreshAuthoritativeState(input.activeRegionIds);
      const newlyQuarantined = input.activeRegionIds.find(id => this.quarantinedRegions.has(id));
      if (newlyQuarantined !== undefined) throw new Error(`thermalRegionalScopeQuarantined:${newlyQuarantined}`);
      if (controller.signal.aborted) throw new DOMException("Thermal tick aborted.", "AbortError");
      const result = await this.runtime.tick({
        global: this.globalSnapshot,
        regional: [...this.regionalSnapshots.values()].sort((a, b) =>
          (a.scope.kind === "regional" ? a.scope.regionId : -1)
          - (b.scope.kind === "regional" ? b.scope.regionId : -1)),
        activeRegionIds: input.activeRegionIds,
        targetGameMicros: input.targetGameMicros,
        previousRegionCursor: this.regionCursor,
        signal: controller.signal,
      });
      if (result.ok) {
        this.regionCursor = result.value.plan.nextRegionCursor;
        for (const item of result.value.results) {
          if (item.status !== "committed") continue;
          if (item.snapshot.scope.kind === "global") this.globalSnapshot = item.snapshot;
          else this.regionalSnapshots.set(item.snapshot.scope.regionId, item.snapshot);
        }
        // Durable recovery, not returned candidate objects, is the final authority.
        await this.refreshAuthoritativeState(input.activeRegionIds);
      }
      return result;
    } finally {
      input.signal?.removeEventListener("abort", abort);
      if (this.activeAbort === controller) this.activeAbort = null;
      this.ticking = false;
      this.finishActiveTick?.();
      this.finishActiveTick = null;
      this.activeTickFinished = null;
    }
  }

  /** Rebuilds in-memory state from the verified checkpoint+journal after lease acquisition and before ticks. */
  async refreshAuthoritativeState(activeRegionIds: readonly number[]): Promise<readonly RecoveredThermalScope[]> {
    return this.refreshAuthoritativeStateInternal(activeRegionIds, false);
  }

  private async refreshAuthoritativeStateInternal(
    activeRegionIds: readonly number[],
    allowQuarantinedRecovery: boolean,
  ): Promise<readonly RecoveredThermalScope[]> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    validateRegionIds(activeRegionIds);
    let status: ThermalLeaseStatus;
    try {
      status = await this.persistence.getLeaseStatus(this.leaseToken.ownerId);
    } catch {
      this.scheduleLeaseLoss();
      throw new Error("thermalLeaseOwnershipUnverifiable");
    }
    if (status.state !== "ownedByThisTab" || status.lease.ownerId !== this.leaseToken.ownerId || status.lease.generation !== this.leaseToken.generation) {
      this.scheduleLeaseLoss();
      throw new Error("thermalLeaseOwnershipLost");
    }
    const scopes: ThermalScope[] = [{ kind: "global" }, ...activeRegionIds.map(regionId => ({ kind: "regional" as const, regionId }))];
    const recovered: RecoveredThermalScope[] = [];
    for (const scope of scopes) {
      if (scope.kind === "regional" && this.quarantinedRegions.has(scope.regionId) && !allowQuarantinedRecovery) continue;
      let state: RecoveredThermalScope;
      try {
        state = await this.persistence.loadRecovered(scope);
      } catch (error) {
        const inspected = await inspectAndDecideRecovery(
          this.persistence,
          scope,
          scope.kind === "regional" ? this.quarantinedRegions.get(scope.regionId) ?? null : null,
        );
        if (inspected) {
          if (inspected.evidence) this.recoveryEvidence.set(scopeKey(scope), inspected.evidence);
          if (inspected.decision.action === "quarantine" && scope.kind === "regional") {
            const failureCode = inspected.report.failure?.code ?? "recoveryCorruption";
            const digest = inspected.evidence?.integrity.digestHex ?? "evidence-unavailable";
            await this.persistRegionalQuarantine(
              scope.regionId,
              `thermalRecoveryPolicy:${failureCode}:sha256:${digest}`,
            );
            continue;
          }
          if (inspected.decision.action === "remain-quarantined" && scope.kind === "regional") continue;
          if (inspected.decision.action === "block") {
            this.scheduleLeaseLoss();
            throw new ThermalRecoveryPolicyError(inspected.decision, inspected.report, inspected.evidence);
          }
        } else if (scope.kind === "regional" && isThermalScopeCorruption(error)) {
          await this.persistRegionalQuarantine(scope.regionId, error instanceof Error ? error.message : String(error));
          continue;
        }
        this.scheduleLeaseLoss();
        throw new Error(`thermalAuthoritativeRecoveryFailed:${error instanceof Error ? error.message : String(error)}`);
      }
      if (!sameScope(state.snapshot.scope, scope)
          || !/^(0|[1-9][0-9]*)$/.test(state.revision)
          || !/^(0|[1-9][0-9]*)$/.test(state.lastSequence)
          || !Array.isArray(state.appliedEventIds) || !Array.isArray(state.eventCursors)) {
        if (scope.kind === "regional") {
          await this.persistRegionalQuarantine(scope.regionId, "thermalAuthoritativeRecoveryResultInvalid");
          continue;
        }
        this.scheduleLeaseLoss();
        throw new Error("thermalAuthoritativeRecoveryResultInvalid");
      }
      if (scope.kind === "regional") {
        const quarantine = this.quarantinedRegions.get(scope.regionId);
        if (quarantine) {
          if (!await this.persistence.clearQuarantine(quarantine)) {
            throw new Error(`thermalQuarantineMetadataConflict:${scope.regionId}`);
          }
          this.quarantinedRegions.delete(scope.regionId);
        }
      }
      this.recoveredScopes.set(scopeKey(scope), state);
      if (scope.kind === "global") this.globalSnapshot = state.snapshot;
      else this.regionalSnapshots.set(scope.regionId, state.snapshot);
      recovered.push(state);
    }
    return recovered;
  }

  private scheduleLeaseLoss(): void {
    if (this.closed) return;
    setTimeout(() => { void this.handleLeaseLoss(); }, 0);
  }

  getRecoveredScope(scope: ThermalScope): RecoveredThermalScope | null {
    return this.recoveredScopes.get(scopeKey(scope)) ?? null;
  }

  private async persistRegionalQuarantine(regionId: number, reason: string): Promise<void> {
    const existing = this.quarantinedRegions.get(regionId);
    const record: ThermalQuarantineRecord = {
      schemaVersion: 1,
      scope: { kind: "regional", regionId },
      reason: reason.slice(0, 2048),
      detectedAtUnixMs: existing?.detectedAtUnixMs ?? Date.now(),
    };
    const persisted = await this.persistence.putQuarantine(record);
    this.quarantinedRegions.set(regionId, persisted);
    this.regionalSnapshots.delete(regionId);
    this.recoveredScopes.delete(`regional:${regionId}`);
  }
  get quarantinedRegionalIds(): readonly number[] {
    return [...this.quarantinedRegions.keys()].sort((a, b) => a - b);
  }

  getRegionalQuarantineReason(regionId: number): string | null {
    return this.quarantinedRegions.get(regionId)?.reason ?? null;
  }

  /** Explicit retry after external repair or migration; source records are never rewritten here. */
  async retryQuarantinedRegion(regionId: number): Promise<boolean> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (this.ticking) throw new Error("thermalRegionalRecoveryDuringTick");
    if (!this.quarantinedRegions.has(regionId)) return this.regionalSnapshots.has(regionId);
    validateRegionIds([regionId]);
    try {
      const recovered = await this.persistence.loadRecovered({ kind: "regional", regionId });
      this.regionalSnapshots.set(regionId, recovered.snapshot);
      await this.refreshAuthoritativeStateInternal([regionId], true);
      return !this.quarantinedRegions.has(regionId);
    } catch (error) {
      this.regionalSnapshots.delete(regionId);
      this.recoveredScopes.delete(`regional:${regionId}`);
      const reason = error instanceof Error ? error.message : String(error);
      if (!isThermalScopeCorruption(error) && reason !== "thermalPersistenceNotInitialized") throw error;
      await this.persistRegionalQuarantine(regionId, reason);
      return false;
    }
  }

  async catchUp(input: {
    readonly targetGameMicros: string;
    readonly activeRegionIds: readonly number[];
    readonly budget: PlanetaryThermalCatchUpBudget;
    readonly signal?: AbortSignal;
  }): Promise<PlanetaryThermalCatchUpResult> {
    if (this.closed) throw new Error("thermalPlanetSessionClosed");
    if (!/^(0|[1-9][0-9]*)$/.test(input.targetGameMicros)) throw new Error("thermalCatchUpTargetInvalid");
    if (!Number.isSafeInteger(input.budget.maxSteps) || input.budget.maxSteps < 1
        || !Number.isFinite(input.budget.maxWallClockMs) || input.budget.maxWallClockMs <= 0) {
      throw new Error("thermalCatchUpBudgetInvalid");
    }
    validateRegionIds(input.activeRegionIds);
    const quarantined = input.activeRegionIds.filter(id => this.quarantinedRegions.has(id));
    if (quarantined.length) {
      return {
        status: "blocked",
        steps: 0,
        elapsedWallClockMs: 0,
        targetGameMicros: input.targetGameMicros,
        remainingScopes: quarantined.map(id => `regional:${id}`),
        reason: `thermalRegionalScopesQuarantined:${quarantined.join(",")}`,
      };
    }
    for (const id of input.activeRegionIds) {
      if (!this.regionalSnapshots.has(id)) {
        try {
          const snapshot = await this.loadRegion({ kind: "regional", regionId: id });
          this.regionalSnapshots.set(id, snapshot);
        } catch (error) {
          if (isThermalScopeCorruption(error)) {
            await this.persistRegionalQuarantine(id, error instanceof Error ? error.message : String(error));
            return {
              status: "blocked",
              steps: 0,
              elapsedWallClockMs: 0,
              targetGameMicros: input.targetGameMicros,
              remainingScopes: [`regional:${id}`],
              reason: `thermalRegionalScopeQuarantined:${id}`,
            };
          }
          throw error;
        }
      }
    }
    const startedAt = Date.now();
    let steps = 0;
    let status: PlanetaryThermalCatchUpResult["status"] = "budget-exhausted";
    let reason: string | undefined;

    const remaining = (): string[] => {
      const scopes: string[] = [];
      if (BigInt(this.globalSnapshot.accountedAtGameMicros) < BigInt(input.targetGameMicros)) scopes.push("global");
      for (const id of [...input.activeRegionIds].sort((a, b) => a - b)) {
        const snapshot = this.regionalSnapshots.get(id);
        if (snapshot && BigInt(snapshot.accountedAtGameMicros) < BigInt(input.targetGameMicros)) scopes.push(`regional:${id}`);
      }
      return scopes;
    };

    while (true) {
      if (input.signal?.aborted) throw new DOMException("Thermal catch-up aborted.", "AbortError");
      const pending = remaining();
      if (pending.length === 0) {
        status = "complete";
        break;
      }
      if (steps >= input.budget.maxSteps || Date.now() - startedAt >= input.budget.maxWallClockMs) {
        status = "budget-exhausted";
        break;
      }
      try {
        const result = await this.tick({
          activeRegionIds: input.activeRegionIds,
          targetGameMicros: input.targetGameMicros,
          signal: input.signal,
        });
        if (result.ok === false) {
          status = "blocked";
          reason = result.error;
          break;
        }
        const rejected = result.value.results.find(item => item.status === "rejected");
        if (rejected) {
          status = "blocked";
          reason = `${rejected.scopeKey}:${rejected.reason}`;
          break;
        }
        if (result.value.results.length === 0) {
          status = "blocked";
          reason = "thermalCatchUpMadeNoProgress";
          break;
        }
        steps++;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        status = "blocked";
        reason = error instanceof Error ? error.message : String(error);
        break;
      }
    }

    return {
      status,
      steps,
      elapsedWallClockMs: Date.now() - startedAt,
      targetGameMicros: input.targetGameMicros,
      remainingScopes: remaining(),
      ...(reason ? { reason } : {}),
    };
  }

  setLastCatchUpResult(result: PlanetaryThermalCatchUpResult): void {
    this.lastCatchUpResult = result;
  }

  get catchUpResult(): PlanetaryThermalCatchUpResult | null {
    return this.lastCatchUpResult;
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.maintenanceTimer !== null) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.activeAbort?.abort();
    this.closing = (async () => {
      await this.activeTickFinished;
      await this.maintenanceInFlight;
      try {
        const released = await this.persistence.releaseLease();
        this.leaseCoordinator.publish(released ? "released" : "lost", this.leaseToken);
      } finally {
        try {
          this.runtime.dispose();
        } finally {
          try {
            this.unsubscribeLeaseNotices();
            this.leaseCoordinator.close();
            this.persistence.close();
          } finally {
            try { this.modelConfiguration?.close(); }
            finally { this.onClose(); }
          }
        }
      }
    })();
    return this.closing;
  }

  get isClosed(): boolean { return this.closed; }
  get loadedRegionalIds(): readonly number[] { return [...this.regionalSnapshots.keys()].sort((a, b) => a - b); }
  get currentGlobalSnapshot(): ThermalReservoirSnapshot { return this.globalSnapshot; }
}
