import init, { apply_thermal_transfer_batch_json } from "../wasm/pkg/cosmo_core.js";
import { thermalScopeKey, type ThermalWorkerExecuteRequest, type ThermalWorkerResponse } from "./thermal-worker-protocol";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ThermalWorkerExecuteRequest>) => void) | null;
  postMessage: (value: ThermalWorkerResponse | { readonly type: "ready" }) => void;
};

let wasmReady: Promise<void> | null = null;
async function ensureWasm(): Promise<void> {
  if (!wasmReady) wasmReady = init().then(() => undefined).catch(error => {
    wasmReady = null;
    throw error;
  });
  await wasmReady;
}

function sameScope(a: ThermalWorkerExecuteRequest["openingSnapshot"]["scope"], b: ThermalWorkerExecuteRequest["job"]["scope"]): boolean {
  return a.kind === b.kind && (a.kind === "global" || (b.kind === "regional" && a.regionId === b.regionId));
}

scope.onmessage = async (event: MessageEvent<ThermalWorkerExecuteRequest>) => {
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
    const budget = request.job.integrationBudget;
    if (!Number.isSafeInteger(budget.maxEvents) || budget.maxEvents < 0
        || !Number.isSafeInteger(budget.maxReservoirs) || budget.maxReservoirs < 0) {
      throw new Error("Thermal integration budget must contain non-negative safe integers.");
    }
    await ensureWasm();
    const raw = apply_thermal_transfer_batch_json(
      JSON.stringify(request.openingSnapshot),
      JSON.stringify(request.batch),
      budget.maxEvents,
      budget.maxReservoirs,
    );
    const snapshot: unknown = JSON.parse(raw);
    if (!snapshot || typeof snapshot !== "object"
        || !("accountedAtGameMicros" in snapshot)
        || !("scope" in snapshot) || !("reservoirs" in snapshot)) {
      throw new Error("Rust thermal executor returned a malformed snapshot.");
    }
    scope.postMessage({ type: "result", ...base, snapshot: snapshot as ThermalWorkerResponse extends infer _T ? import("./contracts/thermal-reservoir").ThermalReservoirSnapshot : never });
  } catch (error) {
    scope.postMessage({ type: "error", ...base, error: error instanceof Error ? error.message : String(error) });
  }
};

scope.postMessage({ type: "ready" });
