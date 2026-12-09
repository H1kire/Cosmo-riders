import type { VolumeFieldBrick, VolumeFieldDomain, VolumeFieldQuantity, VolumeFieldUnit, VolumeFieldVec3 } from './contracts/volume-field.ts';
import { sampleVolumeFieldTrilinear } from './volume-field.ts';

export const MAX_VOLUME_MATERIAL_CHANNELS = 16;

export type VolumeMaterialRole =
  | 'density' | 'temperature' | 'pressure' | 'porosity' | 'permeability'
  | 'thermal-conductivity' | 'emissivity' | 'solid-fraction' | 'liquid-fraction'
  | 'gas-fraction' | 'composition' | 'relief';

export interface VolumeMaterialChannel {
  readonly id: string;
  readonly fieldId: string;
  readonly domain: VolumeFieldDomain;
  readonly quantity: VolumeFieldQuantity;
  readonly unit: VolumeFieldUnit;
  readonly role: VolumeMaterialRole;
  readonly minimum: number;
  readonly maximum: number;
}

export interface VolumeMaterialCatalog {
  readonly bodyId: string;
  readonly revision: number;
  readonly channels: readonly VolumeMaterialChannel[];
}

const isNonEmpty = (value: string): boolean => typeof value === 'string' && value.trim().length > 0;

/** Validates a compact channel catalogue; sample data remains in sparse XYZ bricks. */
export function createVolumeMaterialCatalog(
  bodyId: string,
  revision: number,
  channels: readonly VolumeMaterialChannel[]
): VolumeMaterialCatalog {
  if (!isNonEmpty(bodyId)) throw new TypeError('Volume material body id is required.');
  if (!Number.isInteger(revision) || revision < 0) throw new RangeError('Volume material revision must be a non-negative integer.');
  if (channels.length > MAX_VOLUME_MATERIAL_CHANNELS) throw new RangeError('Volume material channel limit is 16.');
  const ids = new Set<string>();
  const fields = new Set<string>();
  const normalized = channels.map(channel => {
    if (!isNonEmpty(channel.id) || !isNonEmpty(channel.fieldId)) throw new TypeError('Volume material channel ids are required.');
    if (ids.has(channel.id) || fields.has(channel.fieldId)) throw new TypeError('Volume material channel ids and field ids must be unique.');
    ids.add(channel.id);
    fields.add(channel.fieldId);
    if (!Number.isFinite(channel.minimum) || !Number.isFinite(channel.maximum) || channel.minimum > channel.maximum) {
      throw new RangeError('Volume material channel bounds must be finite and ordered.');
    }
    return Object.freeze({ ...channel });
  });
  return Object.freeze({ bodyId, revision, channels: Object.freeze(normalized) });
}

/** Samples only a brick explicitly associated with the requested material channel. */
export function sampleVolumeMaterialChannel(
  catalog: VolumeMaterialCatalog,
  channelId: string,
  brick: VolumeFieldBrick,
  positionM: VolumeFieldVec3
): number | null {
  const channel = catalog.channels.find(item => item.id === channelId);
  if (!channel || brick.bodyId !== catalog.bodyId || brick.bodyId !== catalog.bodyId ||
      brick.fieldId !== channel.fieldId || brick.domain !== channel.domain ||
      brick.quantity !== channel.quantity || brick.unit !== channel.unit) return null;
  const value = sampleVolumeFieldTrilinear(brick, positionM);
  if (value === null || value < channel.minimum || value > channel.maximum) return null;
  return value;
}
