import type { VolumeFieldBrick } from '../../planetary-simulation/contracts/volume-field.ts';

const TEXTURE_USAGE = { COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004 };
interface ResidentVolumeTexture {
  readonly texture: any;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly bytes: number;
  lastUsed: number;
  pins: number;
  revision: number;
  fingerprint: number;
}
export interface WebGPUVolumeCacheDiagnostics {
  readonly budgetBytes: number;
  readonly residentBytes: number;
  readonly residentBricks: number;
  readonly pinnedBricks: number;
  readonly uploads: number;
  readonly uploadFailures: number;
  readonly evictions: number;
  readonly hits: number;
  readonly misses: number;
}
/** Budgeted GPU residency for sparse scalar XYZ bricks stored as small R32Float 3D textures. */
export class WebGPUVolumeBrickCache {
  private readonly entries = new Map<string, ResidentVolumeTexture>();
  private readonly identities = new Map<string, { bodyId: string; revision: number }>();
  private clock = 0;
  private residentBytesValue = 0;
  private uploadsValue = 0;
  private uploadFailuresValue = 0;
  private evictionsValue = 0;
  private hitsValue = 0;
  private missesValue = 0;
  private disposed = false;

  constructor(private readonly device: any, readonly budgetBytes: number) {
    if (!device?.createTexture || !device?.queue?.writeTexture) {
      throw new TypeError('WebGPU volume cache requires texture allocation and upload support.');
    }
    if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0) {
      throw new RangeError('WebGPU volume cache budget must be a positive safe integer.');
    }
  }
  get residentBytes(): number { return this.residentBytesValue; }
  get residentBricks(): number { return this.entries.size; }

  private fingerprint(values: Float32Array): number {
    // Hash the exact IEEE-754 payload, not rounded numeric values. VolumeFieldBrick
    // keeps a caller-owned typed array, so revision alone cannot guarantee that
    // an already-resident GPU texture still matches the CPU samples.
    const words = new Uint32Array(values.buffer, values.byteOffset, values.length);
    let hash = 0x811c9dc5;
    for (let index = 0; index < words.length; index++) {
      hash ^= words[index];
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  }

  upload(brick: VolumeFieldBrick): boolean {
    this.assertActive();
    const [width, height, depth] = brick.dimensions;
    const bytes = brick.values.byteLength;
    const maxDimension = Number(this.device.limits?.maxTextureDimension3D ?? 256);
    if (width > maxDimension || height > maxDimension || depth > maxDimension || bytes > this.budgetBytes) {
      this.uploadFailuresValue++;
      return false;
    }
    const fingerprint = this.fingerprint(brick.values);
    const existing = this.entries.get(brick.key);
    if (existing && existing.width === width && existing.height === height &&
        existing.depth === depth && existing.revision === brick.revision &&
        existing.fingerprint !== fingerprint) {
      // Reusing a revision after mutating its samples would leave the GPU with
      // stale data. Require the producer to advance revision for changed fields.
      this.uploadFailuresValue++;
      return false;
    }
    if (existing && existing.width === width && existing.height === height &&
        existing.depth === depth && existing.revision === brick.revision &&
        existing.fingerprint === fingerprint) {
      // A brick key plus revision is an immutable data identity. Rewriting its
      // R32Float payload every frame defeats residency and burns upload bandwidth.
      // Callers must advance revision whenever generated samples change.
      existing.lastUsed = ++this.clock;
      this.hitsValue++;
      return true;
    }
    if (existing?.pins) {
      this.uploadFailuresValue++;
      return false;
    }

    const requiredBytes = bytes - (existing?.bytes ?? 0);
    const evictKeys: string[] = [];
    let projectedBytes = this.residentBytesValue - (existing?.bytes ?? 0);
    while (projectedBytes + requiredBytes > this.budgetBytes) {
      let oldestKey: string | null = null;
      let oldestUse = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.entries) {
        if (key === brick.key || entry.pins > 0) continue;
        if (entry.lastUsed < oldestUse) {
          oldestUse = entry.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === null) {
        this.uploadFailuresValue++;
        return false;
      }
      evictKeys.push(oldestKey);
      projectedBytes -= this.entries.get(oldestKey)!.bytes;
    }
    // Allocate and populate before evicting anything. If GPU allocation or upload
    // fails, the previous resident set remains intact instead of losing useful LRU data.
    let texture: any;
    try {
      texture = this.device.createTexture({
        label: 'Cosmo-riders volume brick ' + brick.key,
        size: { width, height, depthOrArrayLayers: depth },
        dimension: '3d',
        format: 'r32float',
        mipLevelCount: 1,
        sampleCount: 1,
        usage: TEXTURE_USAGE.TEXTURE_BINDING | TEXTURE_USAGE.COPY_DST
      });
      this.writeBrick(texture, brick);
    } catch {
      texture?.destroy?.();
      this.uploadFailuresValue++;
      return false;
    }

    for (const key of evictKeys) this.removeEntry(key, true);
    if (existing) this.removeEntry(brick.key, false);
    this.entries.set(brick.key, {
      texture, width, height, depth, bytes,
      lastUsed: ++this.clock, pins: 0, revision: brick.revision, fingerprint
    });
    this.identities.set(brick.key, { bodyId: brick.bodyId, revision: brick.revision });
    this.residentBytesValue += bytes;
    this.uploadsValue++;
    return true;
  }

  hasRevision(key: string, revision: number): boolean {
    this.assertActive();
    return this.entries.get(key)?.revision === revision;
  }

  getView(key: string): any | null {
    this.assertActive();
    const entry = this.entries.get(key);
    if (!entry) { this.missesValue++; return null; }
    entry.lastUsed = ++this.clock;
    this.hitsValue++;
    return entry.texture.createView({ dimension: '3d' });
  }
  pin(key: string): boolean {
    this.assertActive();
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
    this.assertActive();
    const entry = this.entries.get(key);
    if (!entry || entry.pins > 0) return false;
    this.removeEntry(key, true);
    return true;
  }
  invalidateBodyRevision(bodyId: string, currentRevision: number): number {
    this.assertActive();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      const identity = this.identities.get(key);
      if (identity?.bodyId === bodyId && identity.revision !== currentRevision && entry.pins === 0) {
        this.removeEntry(key, true);
        removed++;
      }
    }
    return removed;
  }
  get diagnostics(): WebGPUVolumeCacheDiagnostics {
    let pinnedBricks = 0;
    for (const entry of this.entries.values()) if (entry.pins > 0) pinnedBricks++;
    return Object.freeze({
      budgetBytes: this.budgetBytes, residentBytes: this.residentBytesValue,
      residentBricks: this.entries.size, pinnedBricks, uploads: this.uploadsValue,
      uploadFailures: this.uploadFailuresValue, evictions: this.evictionsValue,
      hits: this.hitsValue, misses: this.missesValue
    });
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) entry.texture.destroy?.();
    this.entries.clear();
    this.identities.clear();
    this.residentBytesValue = 0;
  }
  private writeBrick(texture: any, brick: VolumeFieldBrick): void {
    this.device.queue.writeTexture(
      { texture }, brick.values,
      { offset: 0, bytesPerRow: brick.dimensions[0] * 4, rowsPerImage: brick.dimensions[1] },
      { width: brick.dimensions[0], height: brick.dimensions[1], depthOrArrayLayers: brick.dimensions[2] }
    );
  }
  private removeEntry(key: string, countEviction: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.identities.delete(key);
    this.residentBytesValue -= entry.bytes;
    entry.texture.destroy?.();
    if (countEviction) this.evictionsValue++;
  }
  private assertActive(): void {
    if (this.disposed) throw new Error('WebGPU volume cache is disposed.');
  }
}
