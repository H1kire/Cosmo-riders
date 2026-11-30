import { ICOSAHEDRON_FACES, normalizeDirection, type Vec3 } from './icosphere.ts';

export interface GlobalSurfaceCoordinate {
  readonly face: number;
  /** Barycentric weight of face vertex B. */
  readonly u: number;
  /** Barycentric weight of face vertex C. */
  readonly v: number;
}

/**
 * Canonical twenty-chart spherical atlas.
 *
 * A direction is ray-intersected with each icosahedron face plane and converted
 * to barycentric coordinates. Shared-edge ties are resolved by the lowest face
 * index, making chart ownership deterministic across runs and platforms.
 */
export function locateGlobalSurfaceCoordinate(direction: Vec3): GlobalSurfaceCoordinate {
  const d = normalizeDirection(direction);
  let best: GlobalSurfaceCoordinate | null = null;
  let bestMargin = -Infinity;
  for (let face = 0; face < ICOSAHEDRON_FACES.length; face++) {
    const triangle = ICOSAHEDRON_FACES[face];
    const ab: Vec3 = [triangle.b[0] - triangle.a[0], triangle.b[1] - triangle.a[1], triangle.b[2] - triangle.a[2]];
    const ac: Vec3 = [triangle.c[0] - triangle.a[0], triangle.c[1] - triangle.a[1], triangle.c[2] - triangle.a[2]];
    const normal: Vec3 = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0]
    ];
    const denominator = d[0] * normal[0] + d[1] * normal[1] + d[2] * normal[2];
    const plane = triangle.a[0] * normal[0] + triangle.a[1] * normal[1] + triangle.a[2] * normal[2];
    if (Math.abs(denominator) < 1e-14) continue;
    const distance = plane / denominator;
    if (!(distance > 0)) continue;
    const point: Vec3 = [d[0] * distance, d[1] * distance, d[2] * distance];
    const ap: Vec3 = [point[0] - triangle.a[0], point[1] - triangle.a[1], point[2] - triangle.a[2]];
    const dot00 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    const dot01 = ab[0] * ac[0] + ab[1] * ac[1] + ab[2] * ac[2];
    const dot11 = ac[0] * ac[0] + ac[1] * ac[1] + ac[2] * ac[2];
    const dot20 = ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2];
    const dot21 = ap[0] * ac[0] + ap[1] * ac[1] + ap[2] * ac[2];
    const inverse = 1 / (dot00 * dot11 - dot01 * dot01);
    const u = (dot11 * dot20 - dot01 * dot21) * inverse;
    const v = (dot00 * dot21 - dot01 * dot20) * inverse;
    const margin = Math.min(1 - u - v, u, v);
    if (margin >= -1e-10 && (margin > bestMargin + 1e-12 || (Math.abs(margin - bestMargin) <= 1e-12 && (best === null || face < best.face)))) {
      best = { face, u, v };
      bestMargin = margin;
    }
  }
  if (!best) throw new RangeError('Direction could not be located in the twenty-face spherical atlas.');
  return Object.freeze(best);
}

/** Maps any valid direction to its stable 20-face atlas chart. */
export function globalSurfaceChartForDirection(direction: Vec3): number {
  return locateGlobalSurfaceCoordinate(direction).face;
}
