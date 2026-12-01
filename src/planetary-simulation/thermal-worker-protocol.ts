import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalScheduledJob } from "./contracts/thermal-scheduler";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";

export interface ThermalWorkerExecuteRequest {
  readonly type: "execute";
  readonly taskId: number;
  readonly scopeKey: string;
  readonly snapshotRevision: string;
  readonly job: ThermalScheduledJob;
  readonly openingSnapshot: ThermalReservoirSnapshot;
  readonly batch: ThermalTransferBatch;
}

export interface ThermalWorkerSuccess {
  readonly type: "result";
  readonly taskId: number;
  readonly scopeKey: string;
  readonly snapshotRevision: string;
  readonly snapshot: ThermalReservoirSnapshot;
}

export interface ThermalWorkerFailure {
  readonly type: "error";
  readonly taskId: number;
  readonly scopeKey: string;
  readonly snapshotRevision: string;
  readonly error: string;
}

export type ThermalWorkerResponse = ThermalWorkerSuccess | ThermalWorkerFailure;

export function thermalScopeKey(scope: ThermalScope): string {
  return scope.kind === "global" ? "global" : "regional:" + scope.regionId;
}

export function isThermalWorkerResultCurrent(
  response: Pick<ThermalWorkerResponse, "scopeKey" | "snapshotRevision">,
  current: { readonly scopeKey: string; readonly snapshotRevision: string },
): boolean {
  return response.scopeKey === current.scopeKey
    && response.snapshotRevision === current.snapshotRevision;
}
