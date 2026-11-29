import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GeodesicSurfaceResidencyManager,
  SURFACE_RESIDENCY_RANGE_M,
  SURFACE_RESIDENCY_WARMUP_MS,
  SURFACE_RESIDENCY_EXIT_GRACE_MS,
  isSurfaceDetailInRange
} from '../src/rendering/geodesic/geodesic-surface-residency-manager.ts';

test('solid body starts root-page warming immediately inside the residency range', () => {
  const manager = new GeodesicSurfaceResidencyManager();
  const state = manager.update('earth', SURFACE_RESIDENCY_RANGE_M - 1, 1000);
  assert.equal(state.phase, 'warming');
  assert.equal(state.shouldPrefetchRoots, true);
  assert.equal(state.shouldDemoteGpuPages, false);
  assert.equal(state.warm, false);
});

test('continuous presence for thirty seconds promotes the body to resident', () => {
  const manager = new GeodesicSurfaceResidencyManager();
  manager.update('earth', 1, 1000);
  const state = manager.update('earth', 1, 1000 + SURFACE_RESIDENCY_WARMUP_MS);
  assert.equal(state.phase, 'resident');
  assert.equal(state.warm, true);
  assert.equal(state.shouldPrefetchRoots, true);
});

test('leaving the range keeps root pages warm for a fifteen-second grace period', () => {
  const manager = new GeodesicSurfaceResidencyManager();
  manager.update('titan', 1, 5000);
  const grace = manager.update('titan', SURFACE_RESIDENCY_RANGE_M + 1, 5001);
  assert.equal(grace.phase, 'grace');
  assert.equal(grace.shouldPrefetchRoots, true);
  assert.equal(grace.shouldDemoteGpuPages, false);
  assert.equal(grace.graceRemainingMs, SURFACE_RESIDENCY_EXIT_GRACE_MS - 1);
  const expired = manager.update('titan', SURFACE_RESIDENCY_RANGE_M + 1, 5000 + SURFACE_RESIDENCY_EXIT_GRACE_MS + 1);
  assert.equal(expired.phase, 'out-of-range');
  assert.equal(expired.shouldPrefetchRoots, false);
  assert.equal(expired.shouldDemoteGpuPages, true);
  assert.equal(manager.update('titan', SURFACE_RESIDENCY_RANGE_M + 1, 5000 + SURFACE_RESIDENCY_EXIT_GRACE_MS + 2).shouldDemoteGpuPages, false);
});

test('returning during exit grace restarts the continuous warmup timer', () => {
  const manager = new GeodesicSurfaceResidencyManager();
  manager.update('mars', 1, 100);
  manager.update('mars', SURFACE_RESIDENCY_RANGE_M * 2, 200);
  const returned = manager.update('mars', 1, 300);
  assert.equal(returned.phase, 'warming');
  assert.equal(returned.warm, false);
});

test('residency diagnostics count tracked body phases', () => {
  const manager = new GeodesicSurfaceResidencyManager();
  manager.update('earth', 1, 0);
  manager.update('mars', SURFACE_RESIDENCY_RANGE_M * 2, 0);
  manager.update('titan', 1, 0);
  manager.update('titan', SURFACE_RESIDENCY_RANGE_M * 2, 1);
  assert.deepEqual(manager.diagnostics, {
    trackedBodies: 3, warmingBodies: 1, residentBodies: 0, graceBodies: 1, outOfRangeBodies: 1
  });
});

test('geodesic detail has a strict Saturn–Titan apocentre distance boundary', () => {
  assert.equal(isSurfaceDetailInRange(SURFACE_RESIDENCY_RANGE_M - 1), true);
  assert.equal(isSurfaceDetailInRange(SURFACE_RESIDENCY_RANGE_M), true);
  assert.equal(isSurfaceDetailInRange(SURFACE_RESIDENCY_RANGE_M + 1), false);
  assert.equal(isSurfaceDetailInRange(Number.POSITIVE_INFINITY), false);
  assert.equal(isSurfaceDetailInRange(Number.NaN), false);
});
