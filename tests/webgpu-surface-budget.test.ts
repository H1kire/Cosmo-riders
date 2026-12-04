import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAvailableSurfacePageBudget, resolveSurfaceUploadAllowance } from '../src/rendering/webgpu/webgpu-geodesic-surface-system.ts';

test('shared WebGPU surface cache reserves 20 root pages for every later visible solid body', () => {
  assert.equal(resolveAvailableSurfacePageBudget(256, 0, 7), 116);
  assert.equal(resolveAvailableSurfacePageBudget(256, 116, 6), 20);
  assert.equal(resolveAvailableSurfacePageBudget(256, 236, 0), 20);
  assert.equal(resolveAvailableSurfacePageBudget(256, 256, 0), 0);
});

test('surface page allocation prioritizes earlier visible bodies when total root demand exceeds GPU array layers', () => {
  let occupied = 0;
  for (let body = 0; body < 12; body++) {
    const remaining = 20 - body;
    const available = resolveAvailableSurfacePageBudget(256, occupied, remaining, 20);
    assert.equal(available, 20, 'visible body ' + body + ' must retain one complete 20-face root cover');
    occupied += 20;
  }
  assert.equal(resolveAvailableSurfacePageBudget(256, occupied, 8, 20), 0,
    'once twelve root covers consume 240 layers, later bodies must use the permanent base-sphere fallback');
});

test('surface page reservation clamps invalid and fractional budget inputs safely', () => {
  assert.equal(resolveAvailableSurfacePageBudget(256, 12.9, 2.8), 204);
  assert.equal(resolveAvailableSurfacePageBudget(256, -10, -1), 256);
  assert.equal(resolveAvailableSurfacePageBudget(256, 999, 1), 0);
  assert.equal(resolveAvailableSurfacePageBudget(Number.NaN, 0, 0), 0);
  assert.equal(resolveAvailableSurfacePageBudget(256, 0, 2, 0), 254);
});

test('canonical-root uploads receive a fair share of the remaining frame allowance', () => {
  assert.equal(resolveSurfaceUploadAllowance(12, 2), 4);
  assert.equal(resolveSurfaceUploadAllowance(5, 2), 2);
  assert.equal(resolveSurfaceUploadAllowance(1, 0), 1);
  assert.equal(resolveSurfaceUploadAllowance(0, 3), 0);
});
