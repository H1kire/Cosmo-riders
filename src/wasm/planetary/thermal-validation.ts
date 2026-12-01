import init, { validate_thermal_reservoir_snapshot_json } from "../pkg/cosmo_core.js";
import type { ThermalReservoirSnapshot } from "../../planetary-simulation/contracts/thermal-reservoir";
import type { ThermalScheduledJob } from "../../planetary-simulation/contracts/thermal-scheduler";

export interface ThermalValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export class ThermalSnapshotValidationError extends Error {
  constructor(readonly issues: readonly ThermalValidationIssue[]) {
    super(issues.map(issue => issue.path + " [" + issue.code + "]: " + issue.message).join("\n"));
    this.name = "ThermalSnapshotValidationError";
  }
}

let wasmReady: Promise<void> | null = null;
async function ensureThermalWasm(): Promise<void> {
  if (!wasmReady) wasmReady = init().then(() => undefined).catch(error => {
    wasmReady = null;
    throw error;
  });
  await wasmReady;
}

/** Runs the canonical Rust validator for one Global or Regional thermal snapshot. */
export async function validateThermalReservoirSnapshot(
  snapshot: ThermalReservoirSnapshot,
): Promise<readonly ThermalValidationIssue[]> {
  await ensureThermalWasm();
  const raw = validate_thermal_reservoir_snapshot_json(JSON.stringify(snapshot));
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("Rust thermal validator returned a malformed response.");
  for (const item of parsed) {
    if (!item || typeof item !== "object"
        || typeof item.path !== "string" || typeof item.code !== "string"
        || typeof item.message !== "string") {
      throw new Error("Rust thermal validator returned an invalid issue record.");
    }
  }
  return parsed as ThermalValidationIssue[];
}

/** Adapter matching PlanetaryThermalCoordinator.validateCandidate. */
export async function validateThermalCandidateWithRust(
  opening: ThermalReservoirSnapshot,
  candidate: ThermalReservoirSnapshot,
  job: ThermalScheduledJob,
): Promise<void> {
  if (opening.scope.kind !== job.scope.kind
      || (opening.scope.kind === "regional"
        && (job.scope.kind !== "regional" || opening.scope.regionId !== job.scope.regionId))) {
    throw new Error("Thermal candidate scope does not match its scheduled job.");
  }
  if (candidate.scope.kind !== opening.scope.kind
      || (opening.scope.kind === "regional"
        && (candidate.scope.kind !== "regional" || candidate.scope.regionId !== opening.scope.regionId))) {
    throw new Error("Thermal candidate changed its authoritative scope.");
  }
  if (candidate.accountedAtGameMicros !== job.intervalEndGameMicros) {
    throw new Error("Thermal candidate time does not match the scheduled interval end.");
  }
  const [openingIssues, candidateIssues] = await Promise.all([
    validateThermalReservoirSnapshot(opening),
    validateThermalReservoirSnapshot(candidate),
  ]);
  if (openingIssues.length) throw new ThermalSnapshotValidationError(openingIssues);
  if (candidateIssues.length) throw new ThermalSnapshotValidationError(candidateIssues);
}
