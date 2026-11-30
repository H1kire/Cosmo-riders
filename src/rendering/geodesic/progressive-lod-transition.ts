import type { GeoTile } from './icosphere.ts';

export interface ProgressiveTileGroup {
  readonly source: GeoTile;
  readonly targets: readonly GeoTile[];
}

/**
 * Groups a refined target cover by the source leaf it replaces.
 * Returns null for coarsening or a non-nested transition; those use the
 * conservative whole-cover transition path.
 */
export function createProgressiveRefinementGroups(
  sourceTiles: readonly GeoTile[],
  targetTiles: readonly GeoTile[]
): readonly ProgressiveTileGroup[] | null {
  if (sourceTiles.length === 0 || targetTiles.length === 0) return null;
  const groups: ProgressiveTileGroup[] = [];
  const assigned = new Set<string>();
  for (const source of sourceTiles) {
    const descendants = targetTiles.filter(target =>
      target.id.face === source.id.face &&
      target.id.level >= source.id.level &&
      target.id.path.startsWith(source.id.path)
    );
    if (descendants.length === 0) return null;
    const coverage = descendants.reduce((sum, tile) => sum + Math.pow(4, source.id.level - tile.id.level), 0);
    if (Math.abs(coverage - 1) > 1e-9) return null;
    for (const tile of descendants) {
      if (assigned.has(tile.id.key)) return null;
      assigned.add(tile.id.key);
    }
    groups.push(Object.freeze({ source, targets: Object.freeze(descendants) }));
  }
  if (assigned.size !== targetTiles.length) return null;
  return Object.freeze(groups);
}
