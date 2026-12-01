import type { ThermalReservoirSnapshot, ThermalScope } from "./thermal-reservoir";
import type { ThermalIntegrationBudget } from "./thermal-integration";

export interface ThermalSchedulerPolicy {
  readonly maxStepGameMicros: string;
  readonly maxRegionsPerTick: number;
  readonly maxEventsPerJob: number;
  readonly maxReservoirsPerJob: number;
}

export interface ThermalScheduledJob {
  readonly scope: ThermalScope;
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly priority: number;
  readonly integrationBudget: ThermalIntegrationBudget;
}

export interface ThermalSchedulePlan {
  readonly jobs: readonly ThermalScheduledJob[];
  readonly nextRegionCursor: number | null;
  readonly deferredActiveRegions: readonly number[];
}

export type ThermalSchedulerError =
  | "invalidTargetTime" | "invalidPolicy" | "invalidSnapshotTime"
  | "duplicateActiveRegion" | "duplicateRegionalSnapshot" | "scopeMismatch"
  | "snapshotExceedsReservoirBudget" | "invalidRegionId";

/**
 * Pure deterministic planner. It schedules Global plus a bounded rotating
 * subset of explicitly active Regional snapshots. It never schedules a Local
 * simulation scope and does not execute jobs or mutate input snapshots.
 */
export function buildThermalSchedule(
  global: ThermalReservoirSnapshot,
  regional: readonly ThermalReservoirSnapshot[],
  activeRegionIds: readonly number[],
  targetGameMicros: string,
  previousRegionCursor: number | null,
  policy: ThermalSchedulerPolicy,
): { readonly ok: true; readonly plan: ThermalSchedulePlan }
 | { readonly ok: false; readonly error: ThermalSchedulerError } {
  let target: bigint, maxStep: bigint;
  try { target = BigInt(targetGameMicros); maxStep = BigInt(policy.maxStepGameMicros); }
  catch { return { ok: false, error: "invalidPolicy" }; }
  if (target < 0n) return { ok: false, error: "invalidTargetTime" };
  if (maxStep <= 0n || !Number.isSafeInteger(policy.maxRegionsPerTick) || policy.maxRegionsPerTick <= 0
      || !Number.isSafeInteger(policy.maxEventsPerJob) || policy.maxEventsPerJob <= 0
      || !Number.isSafeInteger(policy.maxReservoirsPerJob) || policy.maxReservoirsPerJob <= 0)
    return { ok: false, error: "invalidPolicy" };
  if (global.scope.kind !== "global") return { ok: false, error: "scopeMismatch" };

  const jobs: ThermalScheduledJob[] = [];
  const append = (snapshot: ThermalReservoirSnapshot, priority: number): ThermalSchedulerError | null => {
    let time: bigint;
    try { time = BigInt(snapshot.accountedAtGameMicros); }
    catch { return "invalidSnapshotTime"; }
    if (time < 0n) return "invalidSnapshotTime";
    if (time >= target) return null;
    if (snapshot.reservoirs.length > policy.maxReservoirsPerJob) return "snapshotExceedsReservoirBudget";
    const end = time + maxStep < target ? time + maxStep : target;
    jobs.push({ scope: snapshot.scope, intervalStartGameMicros: time.toString(),
      intervalEndGameMicros: end.toString(), priority,
      integrationBudget: { maxEvents: policy.maxEventsPerJob, maxReservoirs: policy.maxReservoirsPerJob } });
    return null;
  };
  const globalError = append(global, 255);
  if (globalError) return { ok: false, error: globalError };

  const active = [...activeRegionIds];
  if (new Set(active).size !== active.length) return { ok: false, error: "duplicateActiveRegion" };
  if (active.some(id => !Number.isSafeInteger(id) || id < 0 || id > 0xffff_ffff))
    return { ok: false, error: "invalidRegionId" };
  active.sort((a, b) => a - b);
  const byId = new Map<number, ThermalReservoirSnapshot>();
  for (const snapshot of regional) {
    if (snapshot.scope.kind !== "regional") return { ok: false, error: "scopeMismatch" };
    const id = snapshot.scope.regionId;
    if (!Number.isSafeInteger(id) || id < 0 || id > 0xffff_ffff)
      return { ok: false, error: "invalidRegionId" };
    if (byId.has(id)) return { ok: false, error: "duplicateRegionalSnapshot" };
    byId.set(id, snapshot);
  }
  if (previousRegionCursor !== null
      && (!Number.isSafeInteger(previousRegionCursor) || previousRegionCursor < 0 || previousRegionCursor > 0xffff_ffff))
    return { ok: false, error: "invalidRegionId" };
  if (previousRegionCursor !== null) {
    const split = active.findIndex(id => id > previousRegionCursor);
    if (split < 0) active.push(...active.splice(0, active.length));
    else active.push(...active.splice(0, split));
  }
  const deferred: number[] = [];
  let selected = 0, cursor = previousRegionCursor;
  for (const id of active) {
    const snapshot = byId.get(id);
    if (!snapshot) continue;
    if (selected >= policy.maxRegionsPerTick) { deferred.push(id); continue; }
    const error = append(snapshot, 200);
    if (error) return { ok: false, error };
    if (BigInt(snapshot.accountedAtGameMicros) < target) {
      selected++;
      cursor = id;
    }
  }
  return { ok: true, plan: { jobs, nextRegionCursor: cursor, deferredActiveRegions: deferred } };
}
