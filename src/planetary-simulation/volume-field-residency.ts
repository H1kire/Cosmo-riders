import type { VolumeFieldBrick } from './contracts/volume-field.ts';

interface ResidentBrick {
  readonly brick: VolumeFieldBrick;
  bytes: number;
  lastUsed: number;
  pins: number;
}

export interface VolumeFieldCacheDiagnostics {
  readonly budgetBytes: number;
  readonly residentBytes: number;
  readonly residentBricks: number;
  readonly pinnedBricks: number;
  readonly evictions: number;
  readonly hits: number;
  readonly misses: number;
}

/**
 * Budgeted CPU residency for sparse XYZ bricks.
 * The cache owns references, not copies: material channels continue to share each brick's Float32Array.
 */
export class VolumeFieldResidencyCache {
  private readonly entries = new Map<string, ResidentBrick>();
  private clock = 0;
  private residentBytesValue = 0;
  private evictionCount = 0;
  private hitCount = 0;
  private missCount = 0;

  constructor(readonly budgetBytes: number) {
    if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0) {
      throw new RangeError('Volume field cache budget must be a positive safe integer.');
    }
  }

  get residentBytes(): number { return this.residentBytesValue; }
  get residentBricks(): number { return this.entries.size; }

  get(key: string): VolumeFieldBrick | null {
    const entry = this.entries.get(key);
    if (!entry) {
      this.missCount++;
      return null;
    }
    entry.lastUsed = ++this.clock;
    this.hitCount++;
    return entry.brick;
  }

  /** Adds a brick without copying its sample buffer; returns false if pinned entries prevent admission. */
  put(brick: VolumeFieldBrick): boolean {
    const bytes = brick.values.byteLength;
    if (bytes > this.budgetBytes) return false;
    const previous = this.entries.get(brick.key);
    const previousPins = previous?.pins ?? 0;
    const requiredBytes = bytes - (previous?.bytes ?? 0);
    while (this.residentBytesValue + requiredBytes > this.budgetBytes) {
      let oldestKey: string | null = null;
      let oldestUse = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.entries) {
        if (key === brick.key || entry.pins > 0) continue;
        if (entry.lastUsed < oldestUse) {
          oldestUse = entry.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === null) return false;
      this.removeEntry(oldestKey);
      this.evictionCount++;
    }
    if (previous) this.residentBytesValue -= previous.bytes;
    this.entries.set(brick.key, {
      brick, bytes, lastUsed: ++this.clock, pins: previousPins
    });
    this.residentBytesValue += bytes;
    return true;
  }

  pin(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    entry.pins++;
    entry.lastUsed = ++this.clock;
    return true;
  }

  unpin(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.pins === 0) return false;
    entry.pins--;
    return true;
  }

  evict(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.pins > 0) return false;
    this.removeEntry(key);
    this.evictionCount++;
    return true;
  }

  /** Removes bricks from older or otherwise mismatched body revisions. */
  invalidateBodyRevision(bodyId: string, currentRevision: number): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.brick.bodyId === bodyId && entry.brick.revision !== currentRevision && entry.pins === 0) {
        this.removeEntry(key);
        removed++;
      }
    }
    this.evictionCount += removed;
    return removed;
  }

  clearBody(bodyId: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.brick.bodyId === bodyId && entry.pins === 0) {
        this.removeEntry(key);
        removed++;
      }
    }
    this.evictionCount += removed;
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.residentBytesValue = 0;
  }

  get diagnostics(): VolumeFieldCacheDiagnostics {
    let pinnedBricks = 0;
    for (const entry of this.entries.values()) if (entry.pins > 0) pinnedBricks++;
    return Object.freeze({
      budgetBytes: this.budgetBytes,
      residentBytes: this.residentBytesValue,
      residentBricks: this.entries.size,
      pinnedBricks,
      evictions: this.evictionCount,
      hits: this.hitCount,
      misses: this.missCount
    });
  }

  private removeEntry(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.residentBytesValue -= entry.bytes;
  }
}

export interface VolumeFieldLodRequest {
  readonly cameraDistanceM: number;
  readonly bodyRadiusM: number;
  readonly baseVoxelSizeM: number;
  readonly viewportHeightPx: number;
  readonly verticalFovRadians: number;
  readonly targetPixelsPerVoxel?: number;
  readonly maxLevel?: number;
  readonly minimumBodyPixels?: number;
}

export interface VolumeFieldLodSelection {
  readonly visible: boolean;
  readonly level: number;
  readonly sampleStride: number;
  readonly projectedVoxelSizePx: number;
  readonly projectedBodyDiameterPx: number;
}

/** Selects a power-of-two sampling stride from projected physical voxel size. */
export function selectVolumeFieldLod(request: VolumeFieldLodRequest): VolumeFieldLodSelection {
  const {
    cameraDistanceM, bodyRadiusM, baseVoxelSizeM, viewportHeightPx, verticalFovRadians
  } = request;
  if (![cameraDistanceM, bodyRadiusM, baseVoxelSizeM, viewportHeightPx, verticalFovRadians].every(Number.isFinite) ||
      cameraDistanceM < 0 || bodyRadiusM <= 0 || baseVoxelSizeM <= 0 || viewportHeightPx <= 0 ||
      verticalFovRadians <= 0 || verticalFovRadians >= Math.PI) {
    throw new RangeError('Volume LOD requires finite distances, positive dimensions and a valid field of view.');
  }
  const targetPixels = request.targetPixelsPerVoxel ?? 1;
  const maxLevel = Math.max(0, Math.min(12, Math.trunc(request.maxLevel ?? 6)));
  const minimumBodyPixels = request.minimumBodyPixels ?? 0.25;
  if (!Number.isFinite(targetPixels) || targetPixels <= 0 ||
      !Number.isFinite(minimumBodyPixels) || minimumBodyPixels < 0) {
    throw new RangeError('Volume LOD pixel thresholds must be finite and non-negative.');
  }
  const focalPixels = viewportHeightPx / (2 * Math.tan(verticalFovRadians / 2));
  const surfaceDistance = Math.max(1, cameraDistanceM - bodyRadiusM);
  const projectedVoxelSizePx = baseVoxelSizeM * focalPixels / surfaceDistance;
  const projectedBodyDiameterPx = 2 * bodyRadiusM * focalPixels / Math.max(cameraDistanceM, bodyRadiusM);
  const visible = projectedBodyDiameterPx >= minimumBodyPixels;
  const level = visible
    ? Math.max(0, Math.min(maxLevel, Math.floor(Math.log2(targetPixels / Math.max(projectedVoxelSizePx, 1e-12)))))
    : maxLevel;
  return Object.freeze({
    visible, level, sampleStride: 2 ** level,
    projectedVoxelSizePx, projectedBodyDiameterPx
  });
}
