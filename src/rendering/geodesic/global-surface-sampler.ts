import init, { locate_geodesic_surface_chart, sample_global_surface } from '../../wasm/pkg/cosmo_core.js';
import type { SurfaceProfile } from './surface-tile.ts';
import type { Vec3 } from './icosphere.ts';

export interface GlobalSurfaceSample {
  readonly albedo: readonly [number, number, number];
  readonly heightM: number;
  readonly roughness: number;
  readonly materialId: number;
}
export interface GlobalSurfaceCoordinate {
  readonly face: number;
  readonly u: number;
  readonly v: number;
}

let initialized: Promise<void> | null = null;
function ensureInitialized(): Promise<void> {
  if (!initialized) initialized = init().then(() => undefined);
  return initialized;
}

/** Resolve a body-space direction through the Rust canonical twenty-face atlas. */
export async function locateGlobalSurfaceCoordinateWasm(direction: Vec3): Promise<GlobalSurfaceCoordinate> {
  await ensureInitialized();
  const values = locate_geodesic_surface_chart(Float64Array.from(direction));
  if (values.length !== 3 || !values.every(Number.isFinite)) throw new Error('Rust global atlas returned an invalid coordinate.');
  const face = Math.trunc(values[0]!);
  if (face < 0 || face >= 20) throw new Error('Rust global atlas returned an out-of-range face.');
  return Object.freeze({ face, u: values[1]!, v: values[2]! });
}

/** Sample the same Rust field used to build production geodesic texture pages. */
export async function sampleGlobalSurfaceWasm(direction: Vec3, profile: SurfaceProfile): Promise<GlobalSurfaceSample> {
  await ensureInitialized();
  const values = sample_global_surface(Float64Array.from(direction), JSON.stringify(profile));
  if (values.length !== 6 || !values.every(Number.isFinite)) throw new Error('Rust global surface sampler returned invalid channels.');
  return Object.freeze({
    albedo: [values[0]!, values[1]!, values[2]!] as const,
    heightM: values[3]!,
    roughness: values[4]!,
    materialId: Math.trunc(values[5]!)
  });
}
