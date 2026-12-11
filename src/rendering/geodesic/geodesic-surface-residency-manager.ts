export const SURFACE_RESIDENCY_RANGE_M = 1_260_000_000;
export const SURFACE_RESIDENCY_WARMUP_MS = 30_000;
export const SURFACE_RESIDENCY_EXIT_GRACE_MS = 15_000;

/** Geodesic detail is enabled at and inside the Saturn–Titan apocentre distance. */
export function isSurfaceDetailInRange(distanceM: number): boolean {
  return Number.isFinite(distanceM) && distanceM >= 0 && distanceM <= SURFACE_RESIDENCY_RANGE_M;
}

export type SurfaceResidencyPhase = 'out-of-range' | 'warming' | 'resident' | 'grace';

interface BodyResidencyState {
  enteredAt: number | null;
  lastInRangeAt: number;
  wasInRange: boolean;
  wasDemoted: boolean;
  phase: SurfaceResidencyPhase;
}

export interface SurfaceResidencySnapshot {
  readonly bodyId: string;
  readonly distanceM: number;
  readonly phase: SurfaceResidencyPhase;
  readonly shouldPrefetchRoots: boolean;
  readonly shouldDemoteGpuPages: boolean;
  readonly warm: boolean;
  readonly graceRemainingMs: number;
}

/**
 * Tracks the physical range for geodesic surface detail and the longer-lived
 * CPU residency of each body's twenty canonical root pages. The renderer uses
 * SURFACE_RESIDENCY_RANGE_M as a residency hint for root-page warmup and cache
 * retention. It must not disable surface rendering: screen-space LOD owns visibility.
 */
export class GeodesicSurfaceResidencyManager {
  private readonly bodies = new Map<string, BodyResidencyState>();

  update(bodyId: string, distanceM: number, now = clockNow()): SurfaceResidencySnapshot {
    if (!bodyId.trim()) throw new TypeError('Surface residency body id must not be empty.');
    const distance = Number.isFinite(distanceM) ? Math.max(0, distanceM) : Number.POSITIVE_INFINITY;
    let state = this.bodies.get(bodyId);
    if (!state) {
      state = { enteredAt: null, lastInRangeAt: Number.NEGATIVE_INFINITY, wasInRange: false, wasDemoted: false, phase: 'out-of-range' };
      this.bodies.set(bodyId, state);
    }

    if (distance <= SURFACE_RESIDENCY_RANGE_M) {
      if (!state.wasInRange) state.enteredAt = now;
      state.wasInRange = true;
      state.wasDemoted = false;
      state.lastInRangeAt = now;
      const warm = state.enteredAt !== null && now - state.enteredAt >= SURFACE_RESIDENCY_WARMUP_MS;
      state.phase = warm ? 'resident' : 'warming';
      return {
        bodyId, distanceM: distance, phase: state.phase,
        shouldPrefetchRoots: true, shouldDemoteGpuPages: false, warm, graceRemainingMs: 0
      };
    }

    state.wasInRange = false;
    const elapsed = now - state.lastInRangeAt;
    const graceRemainingMs = Math.max(0, SURFACE_RESIDENCY_EXIT_GRACE_MS - elapsed);
    const hadResidency = Number.isFinite(state.lastInRangeAt);
    const inGrace = hadResidency && graceRemainingMs > 0;
    const shouldDemoteGpuPages = hadResidency && !inGrace && !state.wasDemoted;
    if (shouldDemoteGpuPages) state.wasDemoted = true;
    state.phase = inGrace ? 'grace' : 'out-of-range';
    return {
      bodyId, distanceM: distance, phase: state.phase,
      shouldPrefetchRoots: inGrace, shouldDemoteGpuPages, warm: false, graceRemainingMs
    };
  }

  forget(bodyId: string): void {
    this.bodies.delete(bodyId);
  }

  clear(): void {
    this.bodies.clear();
  }

  get diagnostics() {
    let warming = 0, resident = 0, grace = 0, outOfRange = 0;
    for (const state of this.bodies.values()) {
      if (state.phase === 'warming') warming++;
      else if (state.phase === 'resident') resident++;
      else if (state.phase === 'grace') grace++;
      else outOfRange++;
    }
    return { trackedBodies: this.bodies.size, warmingBodies: warming, residentBodies: resident, graceBodies: grace, outOfRangeBodies: outOfRange };
  }
}

function clockNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
