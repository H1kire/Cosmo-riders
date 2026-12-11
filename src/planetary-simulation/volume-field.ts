import {
  MAX_VOLUME_BRICK_AXIS,
  type VolumeFieldBrick,
  type VolumeFieldBrickInput,
  type VolumeFieldVec3
} from './contracts/volume-field.ts';

const isFiniteVec3 = (value: VolumeFieldVec3): boolean =>
  value.length === 3 && value.every(Number.isFinite);

export function volumeFieldBrickKey(bodyId: string, fieldId: string, coord: VolumeFieldVec3): string {
  if (!bodyId.trim() || !fieldId.trim() || !isFiniteVec3(coord) || !coord.every(Number.isInteger)) {
    throw new TypeError('Volume brick identity requires non-empty ids and integer XYZ coordinates.');
  }
  return encodeURIComponent(bodyId) + '|' + encodeURIComponent(fieldId) + '|' + coord.join(',');
}

/** Validates and freezes brick metadata while retaining the caller-owned sample buffer. */
export function createVolumeFieldBrick(input: VolumeFieldBrickInput): VolumeFieldBrick {
  if (!input.bodyId.trim() || !input.fieldId.trim()) throw new TypeError('Volume field body and field ids are required.');
  if (!Number.isInteger(input.revision) || input.revision < 0) throw new RangeError('Volume field revision must be a non-negative integer.');
  if (!isFiniteVec3(input.brickCoord) || !input.brickCoord.every(Number.isInteger)) throw new TypeError('Volume brick coordinates must be finite integers.');
  if (!isFiniteVec3(input.originM)) throw new TypeError('Volume brick origin must be finite XYZ metres.');
  if (!isFiniteVec3(input.spacingM) || input.spacingM.some(value => value <= 0)) throw new RangeError('Volume brick spacing must be positive XYZ metres.');
  if (input.dimensions.length !== 3 || input.dimensions.some(value => !Number.isInteger(value) || value < 2 || value > MAX_VOLUME_BRICK_AXIS)) {
    throw new RangeError('Volume brick dimensions must be integer XYZ sample counts in [2, 24].');
  }
  const expectedSamples = input.dimensions[0] * input.dimensions[1] * input.dimensions[2];
  if (!(input.values instanceof Float32Array) || input.values.length !== expectedSamples) {
    throw new RangeError('Volume brick sample buffer does not match its XYZ dimensions.');
  }
  for (let index = 0; index < input.values.length; index++) {
    if (!Number.isFinite(input.values[index])) throw new TypeError('Volume brick samples must all be finite.');
  }
  const key = volumeFieldBrickKey(input.bodyId, input.fieldId, input.brickCoord);
  return Object.freeze({ ...input, key });
}

const sampleIndex = (x: number, y: number, z: number, sizeX: number, sizeY: number): number =>
  (z * sizeY + y) * sizeX + x;

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Trilinear XYZ sample. Returns null outside the brick instead of clamping across missing neighbours. */
export function sampleVolumeFieldTrilinear(brick: VolumeFieldBrick, positionM: VolumeFieldVec3): number | null {
  if (!isFiniteVec3(positionM)) return null;
  const gx = (positionM[0] - brick.originM[0]) / brick.spacingM[0];
  const gy = (positionM[1] - brick.originM[1]) / brick.spacingM[1];
  const gz = (positionM[2] - brick.originM[2]) / brick.spacingM[2];
  const [sizeX, sizeY, sizeZ] = brick.dimensions;
  if (gx < 0 || gy < 0 || gz < 0 || gx > sizeX - 1 || gy > sizeY - 1 || gz > sizeZ - 1) return null;

  const x0 = Math.floor(gx), y0 = Math.floor(gy), z0 = Math.floor(gz);
  const x1 = Math.min(x0 + 1, sizeX - 1), y1 = Math.min(y0 + 1, sizeY - 1), z1 = Math.min(z0 + 1, sizeZ - 1);
  const tx = gx - x0, ty = gy - y0, tz = gz - z0;
  const at = (x: number, y: number, z: number) => brick.values[sampleIndex(x, y, z, sizeX, sizeY)];
  const zLow = lerp(lerp(at(x0, y0, z0), at(x1, y0, z0), tx), lerp(at(x0, y1, z0), at(x1, y1, z0), tx), ty);
  const zHigh = lerp(lerp(at(x0, y0, z1), at(x1, y0, z1), tx), lerp(at(x0, y1, z1), at(x1, y1, z1), tx), ty);
  return lerp(zLow, zHigh, tz);
}

/** Central-difference gradient in physical units per metre; halo samples keep interior queries valid. */
export function sampleVolumeFieldGradient(brick: VolumeFieldBrick, positionM: VolumeFieldVec3): VolumeFieldVec3 | null {
  const gradient: [number, number, number] = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const offset: [number, number, number] = [0, 0, 0];
    offset[axis] = brick.spacingM[axis];
    const lower: [number, number, number] = [
      positionM[0] - offset[0], positionM[1] - offset[1], positionM[2] - offset[2]
    ];
    const upper: [number, number, number] = [
      positionM[0] + offset[0], positionM[1] + offset[1], positionM[2] + offset[2]
    ];
    const a = sampleVolumeFieldTrilinear(brick, lower);
    const b = sampleVolumeFieldTrilinear(brick, upper);
    if (a === null || b === null) return null;
    gradient[axis] = (b - a) / (2 * brick.spacingM[axis]);
  }
  return gradient;
}
