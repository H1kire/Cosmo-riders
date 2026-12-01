import { applyThermalTransferBatch } from "./contracts/thermal-integration";
import { thermalScopeKey, type ThermalWorkerExecuteRequest, type ThermalWorkerResponse } from "./thermal-worker-protocol";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ThermalWorkerExecuteRequest>) => void) | null;
  postMessage: (value: ThermalWorkerResponse | { readonly type: "ready" }) => void;
};

function sameScope(a: ThermalWorkerExecuteRequest["openingSnapshot"]["scope"], b: ThermalWorkerExecuteRequest["job"]["scope"]): boolean {
  return a.kind === b.kind && (a.kind === "global" || (b.kind === "regional" && a.regionId === b.regionId));
}

scope.onmessage = (event: MessageEvent<ThermalWorkerExecuteRequest>) => {
  const request = event.data;
  if (!request || request.type !== "execute") return;
  const base = { taskId: request.taskId, scopeKey: request.scopeKey, snapshotRevision: request.snapshotRevision };
  try {
    if (!Number.isSafeInteger(request.taskId) || request.taskId <= 0) throw new Error("Invalid thermal task ID.");
    if (!request.snapshotRevision.trim()) throw new Error("Missing snapshot revision.");
    if (thermalScopeKey(request.openingSnapshot.scope) !== request.scopeKey
        || !sameScope(request.openingSnapshot.scope, request.job.scope)) {
      throw new Error("Thermal job scope does not match its opening snapshot.");
    }
    if (request.openingSnapshot.accountedAtGameMicros !== request.job.intervalStartGameMicros
        || request.batch.intervalStartGameMicros !== request.job.intervalStartGameMicros
        || request.batch.intervalEndGameMicros !== request.job.intervalEndGameMicros) {
      throw new Error("Thermal job, snapshot, and transfer batch intervals do not match.");
    }
    const applied = applyThermalTransferBatch(
      request.openingSnapshot,
      request.batch,
      request.job.integrationBudget,
    );
    if (!applied.ok) throw new Error("Thermal batch rejected: " + applied.error);
    scope.postMessage({ type: "result", ...base, snapshot: applied.snapshot });
  } catch (error) {
    scope.postMessage({ type: "error", ...base, error: error instanceof Error ? error.message : String(error) });
  }
};

scope.postMessage({ type: "ready" });
