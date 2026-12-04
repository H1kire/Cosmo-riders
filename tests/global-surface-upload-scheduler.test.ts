import test from 'node:test';
import assert from 'node:assert/strict';
import { selectGlobalSurfaceUploadCandidates } from '../src/rendering/webgpu/global-surface-upload-scheduler.ts';

test('global surface upload scheduler compares remaining slots across bodies', () => {
  const result = selectGlobalSurfaceUploadCandidates([
    { bodyId: 'planet-a', tileKey: 'a1', priority: 10 },
    { bodyId: 'planet-a', tileKey: 'a2', priority: 5 },
    { bodyId: 'planet-b', tileKey: 'b1', priority: 100 },
    { bodyId: 'planet-b', tileKey: 'b2', priority: 90 },
  ], 3);

  assert.deepEqual(result.candidates.map(candidate => candidate.bodyId + ':' + candidate.tileKey), [
    'planet-a:a1',
    'planet-b:b1',
    'planet-b:b2',
  ]);
});

test('global surface upload scheduler rotates the first fair slot when budget is below body count', () => {
  const candidates = [
    { bodyId: 'planet-a', tileKey: 'a1', priority: 100 },
    { bodyId: 'planet-b', tileKey: 'b1', priority: 90 },
    { bodyId: 'planet-c', tileKey: 'c1', priority: 80 },
  ];

  const first = selectGlobalSurfaceUploadCandidates(candidates, 1, 0);
  const second = selectGlobalSurfaceUploadCandidates(candidates, 1, first.nextBodyCursor);
  const third = selectGlobalSurfaceUploadCandidates(candidates, 1, second.nextBodyCursor);

  assert.deepEqual([
    first.candidates[0].bodyId,
    second.candidates[0].bodyId,
    third.candidates[0].bodyId,
  ], ['planet-a', 'planet-b', 'planet-c']);
});

test('global surface upload scheduler deduplicates requests and ignores invalid candidates', () => {
  const result = selectGlobalSurfaceUploadCandidates([
    { bodyId: 'planet-a', tileKey: 'root', priority: 1 },
    { bodyId: 'planet-a', tileKey: 'root', priority: 7 },
    { bodyId: 'planet-b', tileKey: 'detail', priority: Number.NaN },
    { bodyId: '', tileKey: 'invalid', priority: 100 },
  ], 4);

  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.candidates[0], {
    bodyId: 'planet-a',
    tileKey: 'root',
    priority: 7,
  });
});
