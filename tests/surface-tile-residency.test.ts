import test from 'node:test';
import assert from 'node:assert/strict';
import { VirtualSurfaceManager } from '../src/rendering/geodesic/virtual-surface-manager.ts';
import { SurfaceWorkerTaskError } from '../src/rendering/geodesic/surface-worker-pool.ts';
import { generateSurfaceTile, surfaceTileKey, type SurfaceTileData, type SurfaceTileRequest } from '../src/rendering/geodesic/surface-tile.ts';
import { tileId } from '../src/rendering/geodesic/icosphere.ts';
import { createGeologicalProfile } from '../src/rendering/geodesic/surface-profile.ts';
import type { SurfaceTileStore } from '../src/rendering/geodesic/surface-tile-store.ts';
import { createGraphicsSettings } from '../src/rendering/quality/quality-settings.ts';

const profile = createGeologicalProfile({
  id: 'residency-test', massKg: 5.9e24, meanRadiusM: 6.3e6, surfaceSeed: 1234,
  surface: { temperatureK: 280, pressurePa: 100000, waterFraction: 0.2, iceFraction: 0.05 }
} as never);
const request: SurfaceTileRequest = {
  planetId: 'residency-test', seed: profile.seed, tile: tileId(0), resolution: 8, gutter: 1, profile
};

class MemoryStore implements SurfaceTileStore {
  readonly pages = new Map<string, SurfaceTileData>();
  reads = 0; hits = 0; writes = 0; errors = 0;
  get available() { return true; }
  get diagnostics() { return { reads: this.reads, hits: this.hits, writes: this.writes, errors: this.errors }; }
  async get(key: string) { this.reads++; const page = this.pages.get(key) ?? null; if (page) this.hits++; return page; }
  async put(page: SurfaceTileData) { this.pages.set(page.key, page); this.writes++; }
}

class FakePool {
  generationRequests = 0;
  maxPendingTasks = 4;
  hardwareConcurrency = 4;
  workerCount = 1;
  activeCount = 0;
  queuedCount = 0;
  pendingCount = 0;
  workerStartupErrors = 0; workerRuntimeErrors = 0; workerTaskErrors = 0;
  cancelledTasks = 0; disposedTasks = 0; workerRestarts = 0;
  startupFailure: string | null = null;
  async request(input: SurfaceTileRequest) { this.generationRequests++; return generateSurfaceTile(input); }
  async requestMesh() { throw new Error('Mesh generation is not part of this test.'); }
  reprioritize() {}
  dispose() {}
}

test('persistent surface page is restored before invoking a generation worker', async () => {
  const store = new MemoryStore(), pool = new FakePool();
  const page = generateSurfaceTile(request);
  store.pages.set(page.key, page);
  const manager = new VirtualSurfaceManager({ pool: pool as never, store });
  const restored = await manager.request(request);
  assert.equal(restored.key, page.key);
  assert.equal(pool.generationRequests, 0);
  assert.equal(manager.persistentCacheHits, 1);
  assert.equal(manager.generatedPages, 0);
  assert.equal(manager.memoryBytes > 0, true);
  manager.dispose();
});

test('newly generated surface page is persisted and can be restored by a fresh manager', async () => {
  const store = new MemoryStore(), firstPool = new FakePool();
  const firstManager = new VirtualSurfaceManager({ pool: firstPool as never, store });
  const generated = await firstManager.request(request);
  await firstManager.flushPersistence();
  assert.equal(firstPool.generationRequests, 1);
  assert.equal(firstManager.generatedPages, 1);
  assert.equal(store.pages.has(generated.key), true);
  assert.equal(firstManager.persistentWrites, 1);
  firstManager.dispose();

  const secondPool = new FakePool();
  const secondManager = new VirtualSurfaceManager({ pool: secondPool as never, store });
  const restored = await secondManager.request(request);
  assert.equal(restored.key, generated.key);
  assert.equal(secondPool.generationRequests, 0);
  assert.equal(secondManager.persistentCacheHits, 1);
  secondManager.dispose();
});

test('concurrent requests for the same missing page share one generation operation', async () => {
  const store = new MemoryStore(), pool = new FakePool();
  const manager = new VirtualSurfaceManager({ pool: pool as never, store });
  const [a, b, c] = await Promise.all([manager.request(request), manager.request(request), manager.request(request)]);
  assert.equal(a.key, b.key);
  assert.equal(b.key, c.key);
  assert.equal(pool.generationRequests, 1);
  assert.equal(manager.generatedPages, 1);
  manager.dispose();
});


test('default CPU surface cache budget is one GiB', () => {
  const manager = new VirtualSurfaceManager({ pool: new FakePool() as never, store: new MemoryStore() });
  assert.equal(manager.cpuBudgetBytes, 1024 * 1024 * 1024);
  manager.dispose();
});

test('a generated page stays in RAM until its IndexedDB write finishes', async () => {
  let finishWrite!: () => void;
  class DelayedStore extends MemoryStore {
    async put(page: SurfaceTileData) {
      await new Promise<void>(resolve => { finishWrite = resolve; });
      await super.put(page);
    }
  }
  const store = new DelayedStore(), pool = new FakePool();
  const manager = new VirtualSurfaceManager({ cpuBudgetBytes: 1, pool: pool as never, store });
  const generated = await manager.request(request);
  assert.equal(manager.memoryBytes > 1, true, 'the only page copy must remain pinned while persistence is pending');
  assert.equal(manager.persistencePendingWrites, 1);
  finishWrite();
  await manager.flushPersistence();
  assert.equal(store.pages.has(generated.key), true);
  assert.equal(manager.memoryBytes, 0, 'the temporary over-budget page can be evicted after durable storage');
  assert.equal(manager.persistencePendingWrites, 0);
  manager.dispose();
});


test('Ultra quality preset allocates an 8 GiB CPU surface cache even after legacy settings migration', () => {
  assert.equal(createGraphicsSettings('ultra').geodesic.cpuBudgetBytes, 8 * 1024 * 1024 * 1024);
  assert.equal(createGraphicsSettings('high').geodesic.cpuBudgetBytes, 512 * 1024 * 1024);
});


test('warm root pages remain pinned in RAM until the body leaves its residency zone', async () => {
  const store = new MemoryStore(), pool = new FakePool();
  const manager = new VirtualSurfaceManager({ cpuBudgetBytes: 1, pool: pool as never, store });
  const key = surfaceTileKey(request);
  manager.pinCpu(key);
  const page = await manager.request(request);
  await manager.flushPersistence();
  assert.equal(manager.memoryBytes > 1, true);
  assert.equal(manager.cpuPinnedPages, 1);
  assert.equal(manager.getCached(key)?.key, page.key);
  manager.unpinCpu(key);
  assert.equal(manager.memoryBytes, 0);
  assert.equal(manager.cpuPinnedPages, 0);
  manager.dispose();
});

test('transient worker page failures are retried and recovered without losing the page', async () => {
  class FlakyPool extends FakePool {
    failures = 1;
    async request(input: SurfaceTileRequest) {
      this.generationRequests++;
      if (this.failures-- > 0) throw new SurfaceWorkerTaskError('tile', surfaceTileKey(input), 'runtime', 'simulated worker runtime failure');
      return generateSurfaceTile(input);
    }
  }
  const pool = new FlakyPool(), manager = new VirtualSurfaceManager({ pool: pool as never, store: new MemoryStore() });
  const generated = await manager.request(request);
  assert.equal(generated.key, surfaceTileKey(request));
  assert.equal(pool.generationRequests, 2);
  assert.equal(manager.tileRetryAttempts, 1);
  assert.equal(manager.tileRetrySuccesses, 1);
  assert.equal(manager.generatedPages, 1);
  assert.equal(manager.diagnostics.find(item => item.key === generated.key)?.state, 'CPU Ready');
  manager.dispose();
});

test('permanent surface profile validation failures are not retried', async () => {
  class InvalidPool extends FakePool {
    async request(input: SurfaceTileRequest): Promise<SurfaceTileData> {
      this.generationRequests++;
      throw new SurfaceWorkerTaskError('tile', surfaceTileKey(input), 'task', 'Surface profile radius is invalid.');
    }
  }
  const pool = new InvalidPool(), manager = new VirtualSurfaceManager({ pool: pool as never, store: new MemoryStore() });
  await assert.rejects(manager.request(request), /radius is invalid/);
  assert.equal(pool.generationRequests, 1);
  assert.equal(manager.tileRetryAttempts, 0);
  assert.equal(manager.diagnostics.find(item => item.key === surfaceTileKey(request))?.state, 'Failed');
  manager.dispose();
});
