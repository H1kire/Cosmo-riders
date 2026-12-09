import type { SolidVolumePatch } from '../../planetary-simulation/solid-volume-generator.ts';
import { WebGPUVolumeBrickCache } from './webgpu-volume-brick-cache.ts';

export interface SolidVolumeGpuView {
  readonly fieldId: string;
  readonly view: any;
  readonly originM: readonly [number, number, number];
  readonly spacingM: readonly [number, number, number];
  readonly dimensions: readonly [number, number, number];
}

export interface SolidVolumeGpuLease {
  readonly bodyId: string;
  readonly revision: number;
  readonly catalog: SolidVolumePatch['catalog'];
  readonly views: readonly SolidVolumeGpuView[];
  release(): void;
}

/**
 * Uploads and pins all solid-domain XYZ fields as native WebGPU 3D textures.
 * A partial upload is never exposed as a usable lease.
 */
export function prepareSolidVolumeGpuPatch(
  cache: WebGPUVolumeBrickCache,
  patch: SolidVolumePatch
): SolidVolumeGpuLease | null {
  const uploaded: string[] = [];
  for (const brick of patch.bricks) {
    if (brick.domain !== 'solid' || !cache.upload(brick)) {
      for (const key of uploaded) cache.evict(key);
      return null;
    }
    uploaded.push(brick.key);
  }

  const pinned: string[] = [];
  try {
    for (const key of uploaded) {
      if (!cache.pin(key)) throw new Error('Solid volume brick disappeared before it could be pinned: ' + key);
      pinned.push(key);
    }
    const views = patch.bricks.map(brick => {
      const view = cache.getView(brick.key);
      if (!view) throw new Error('Solid volume brick has no resident WebGPU view: ' + brick.key);
      return Object.freeze({
        fieldId: brick.fieldId,
        view,
        originM: brick.originM,
        spacingM: brick.spacingM,
        dimensions: brick.dimensions
      });
    });
    let released = false;
    return Object.freeze({
      bodyId: patch.catalog.bodyId,
      revision: patch.catalog.revision,
      catalog: patch.catalog,
      views: Object.freeze(views),
      release() {
        if (released) return;
        released = true;
        for (const key of pinned) cache.unpin(key);
      }
    });
  } catch {
    for (const key of pinned) cache.unpin(key);
    for (const key of uploaded) cache.evict(key);
    return null;
  }
}
