import type { VolumeFieldBrick, VolumeFieldDimensions } from './contracts/volume-field.ts';

export interface VolumeBrickAtlasEntry {
  readonly key: string;
  readonly fieldId: string;
  readonly revision: number;
  readonly atlasOffsetX: number;
  readonly originM: VolumeFieldBrick['originM'];
  readonly spacingM: VolumeFieldBrick['spacingM'];
  readonly dimensions: VolumeFieldDimensions;
}

export interface VolumeBrickAtlas {
  readonly bodyId: string;
  readonly fieldId: string;
  readonly revision: number;
  readonly dimensions: VolumeFieldDimensions;
  readonly values: Float32Array;
  readonly entries: readonly VolumeBrickAtlasEntry[];
}

/**
 * Packs sparse scalar bricks from one body/revision/channel into a deterministic
 * X-concatenated 3D atlas. Empty atlas regions are zero-filled and remain outside
 * every entry's explicit dimensions; callers must use entry bounds when sampling.
 */
export function packVolumeBrickAtlas(
  sourceBricks: readonly VolumeFieldBrick[],
  maxTextureDimension3D = 256
): VolumeBrickAtlas {
  if (!Number.isInteger(maxTextureDimension3D) || maxTextureDimension3D < 1) {
    throw new RangeError('3D texture dimension limit must be a positive integer.');
  }
  if (sourceBricks.length === 0) throw new RangeError('At least one volume brick is required.');

  const bricks = [...sourceBricks].sort((a, b) => a.key.localeCompare(b.key));
  const first = bricks[0];
  const seen = new Set<string>();
  let width = 0;
  let height = 0;
  let depth = 0;

  for (const brick of bricks) {
    if (!brick.key || !brick.bodyId || !brick.fieldId) {
      throw new TypeError('Volume atlas brick identity fields must be non-empty.');
    }
    if (seen.has(brick.key)) throw new TypeError('Volume atlas brick keys must be unique.');
    seen.add(brick.key);
    if (brick.bodyId !== first.bodyId || brick.fieldId !== first.fieldId || brick.revision !== first.revision) {
      throw new TypeError('A volume atlas may contain only one body, field and revision.');
    }
    const [x, y, z] = brick.dimensions;
    if (![x, y, z].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new RangeError('Volume atlas brick dimensions must be positive safe integers.');
    }
    if (brick.values.length !== x * y * z) {
      throw new RangeError('Volume atlas brick value count does not match its dimensions.');
    }
    if (![...brick.originM, ...brick.spacingM].every(Number.isFinite) ||
        brick.spacingM.some(value => value <= 0)) {
      throw new RangeError('Volume atlas brick transforms must be finite with positive spacing.');
    }
    if (brick.values.some(value => !Number.isFinite(value))) {
      throw new RangeError('Volume atlas brick samples must be finite.');
    }
    width += x;
    height = Math.max(height, y);
    depth = Math.max(depth, z);
    if (width > maxTextureDimension3D || height > maxTextureDimension3D || depth > maxTextureDimension3D) {
      throw new RangeError('Packed volume atlas exceeds the device 3D texture dimension limit.');
    }
  }

  const values = new Float32Array(width * height * depth);
  const entries: VolumeBrickAtlasEntry[] = [];
  let offsetX = 0;
  for (const brick of bricks) {
    const [brickWidth, brickHeight, brickDepth] = brick.dimensions;
    for (let z = 0; z < brickDepth; z++) {
      for (let y = 0; y < brickHeight; y++) {
        const sourceStart = (z * brickHeight + y) * brickWidth;
        const targetStart = (z * height + y) * width + offsetX;
        values.set(brick.values.subarray(sourceStart, sourceStart + brickWidth), targetStart);
      }
    }
    entries.push(Object.freeze({
      key: brick.key,
      fieldId: brick.fieldId,
      revision: brick.revision,
      atlasOffsetX: offsetX,
      originM: brick.originM,
      spacingM: brick.spacingM,
      dimensions: brick.dimensions
    }));
    offsetX += brickWidth;
  }

  return Object.freeze({
    bodyId: first.bodyId,
    fieldId: first.fieldId,
    revision: first.revision,
    dimensions: Object.freeze([width, height, depth]) as VolumeFieldDimensions,
    values,
    entries: Object.freeze(entries)
  });
}
