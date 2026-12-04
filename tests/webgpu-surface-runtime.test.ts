import test from 'node:test';
import assert from 'node:assert/strict';
import { WebGPUSurfaceRuntime } from '../src/rendering/webgpu/webgpu-surface-runtime.ts';
import { baseGeoTiles, childrenOf } from '../src/rendering/geodesic/icosphere.ts';
import type { SurfaceProfile, SurfaceTileData, SurfaceTileRequest } from '../src/rendering/geodesic/surface-tile.ts';

function fakeDevice() {
  const writes: any[] = [];
  return {
    writes,
    limits: { maxTextureDimension2D: 4096, maxTextureArrayLayers: 64 },
    createTexture(descriptor: any) {
      return { descriptor, createView: () => ({}), destroy() {} };
    },
    queue: { writeTexture(...args: any[]) { writes.push(args); } }
  };
}
const profile: SurfaceProfile = {
  bodyId: 'test-planet', seed: 1234, kind: 'rocky', massKg: 5.9e24, meanRadiusM: 6.3e6,
  gravityMS2: 9.8, temperatureK: 280, pressurePa: 100000, waterFraction: 0.2, iceFraction: 0.05,
  ironFraction: 0.3, silicateFraction: 0.6, volatileFraction: 0.03, sulfurFraction: 0.01,
  tectonicActivity: 0.4, volcanicActivity: 0.2, erosion: 0.3, age: 0.5, lifeEnabled: false,
  rotationPeriodSeconds: 86400, algorithmVersion: 2
};
function makeTile(request: SurfaceTileRequest): SurfaceTileData {
  const width = request.resolution + request.gutter! * 2, count = width * width;
  return {
    key: JSON.stringify({ planetId: request.planetId, requestSeed: request.seed, profile: {
      bodyId: profile.bodyId, seed: profile.seed, kind: profile.kind, massKg: profile.massKg,
      meanRadiusM: profile.meanRadiusM, gravityMS2: profile.gravityMS2, temperatureK: profile.temperatureK,
      pressurePa: profile.pressurePa, waterFraction: profile.waterFraction, iceFraction: profile.iceFraction,
      ironFraction: profile.ironFraction, silicateFraction: profile.silicateFraction, volatileFraction: profile.volatileFraction,
      sulfurFraction: profile.sulfurFraction, tectonicActivity: profile.tectonicActivity, volcanicActivity: profile.volcanicActivity,
      erosion: profile.erosion, age: profile.age, lifeEnabled: profile.lifeEnabled, rotationPeriodSeconds: profile.rotationPeriodSeconds, algorithmVersion: profile.algorithmVersion
    }, tile: { face: request.tile.face, path: request.tile.path, level: request.tile.level },
    resolution: request.resolution, gutter: request.gutter ?? 2 }),
    resolution: request.resolution, gutter: request.gutter!,
    albedo: new Uint8Array(count * 4), normal: new Uint8Array(count * 3),
    height: new Float32Array(count).fill(125), roughness: new Uint8Array(count),
    materialId: new Uint8Array(count), generationMs: 0
  };
}
class FakeManager {
  requests: SurfaceTileRequest[] = [];
  disposed = false;
  pendingCount = 0;
  workerPool = { maxPendingTasks: 2 };
  markVisible(_key: string, _visible: boolean) {}
  markUploadPending(_key: string) {}
  markGpuReady(_key: string) {}
  dispose() { this.disposed = true; }
  async request(request: SurfaceTileRequest): Promise<SurfaceTileData> {
    this.requests.push(request);
    return makeTile(request);
  }
}

test('WebGPU runtime initializes pages incrementally and uploads real geodesic tile requests', async () => {
  const device = fakeDevice(), manager = new FakeManager();
  const runtime = new WebGPUSurfaceRuntime(device, 'test-planet', profile, { resolution: 8, gutter: 0, maxPages: 4 }, manager as any);
  for (let i = 0; i < 5; i++) runtime.initializeStep();
  assert.equal(runtime.ready, true);
  runtime.setVisibleTiles([baseGeoTiles()[0]]);
  await runtime.uploadVisibleTiles();
  assert.equal(manager.requests.length, 1);
  assert.equal(manager.requests[0].tile.face, 0);
  assert.equal(device.writes.length, 5);
  assert.equal(runtime.getPageLayer(baseGeoTiles()[0].id.key), 0);
  assert.equal(runtime.residentPages, 1);
  runtime.dispose();
  assert.equal(manager.disposed, false);
});

test('WebGPU runtime unpins pages when geodesic visibility changes', async () => {
  const device = fakeDevice(), manager = new FakeManager();
  const runtime = new WebGPUSurfaceRuntime(device, 'test-planet', profile, { resolution: 8, gutter: 0, maxPages: 2 }, manager as any);
  for (let i = 0; i < 5; i++) runtime.initializeStep();
  const root = baseGeoTiles()[0], child = childrenOf(root)[0];
  runtime.setVisibleTiles([root]);
  await runtime.uploadVisibleTiles();
  assert.equal(runtime.pages.pinnedPages, 1);
  runtime.setVisibleTiles([child]);
  assert.equal(runtime.pages.pinnedPages, 0);
  assert.equal(runtime.visibleTileCount, 1);
  runtime.dispose();
});

test('focused-system retention preserves root coverage without pinning off-camera detail pages',async()=>{
 const device=fakeDevice(),manager=new FakeManager();
 const runtime=new WebGPUSurfaceRuntime(device,'retained-system',profile,{resolution:8,gutter:0,maxPages:2},manager as any);
 for(let i=0;i<5;i++)runtime.initializeStep();
 const root=baseGeoTiles()[0],child=childrenOf(root)[0];
 runtime.setVisibleTiles([root]);
 await runtime.uploadVisibleTiles();
 assert.equal(runtime.pages.pinnedPages,1);
 assert.equal(runtime.retainResidentRootPages(),1);
 assert.equal(runtime.hasResidentPage(root),true);
 runtime.setVisibleTiles([root,child]);
 await runtime.uploadVisibleTiles();
 assert.equal(runtime.pages.pinnedPages,2,'visible detailed pages stay pinned while in the camera');
 runtime.setVisibleTiles([]);
 assert.equal(runtime.pages.pinnedPages,1,'off-camera detail becomes evictable while root coverage stays pinned');
 const secondRoot=baseGeoTiles()[1];
 runtime.setVisibleTiles([secondRoot]);
 await runtime.uploadVisibleTiles();
 runtime.setVisibleTiles([]);
 assert.equal(runtime.pages.pinnedPages,2,'root pages uploaded after retention begins are retained too');
 runtime.clearRetainedPages();
 assert.equal(runtime.pages.pinnedPages,0,'changing parent system releases retained root GPU pins');
 runtime.dispose();
});

test('synchronous surface upload scheduling respects one shared per-frame request allowance',()=>{
  const device=fakeDevice(),manager=new FakeManager();
  const runtime=new WebGPUSurfaceRuntime(device,'global-upload-budget',profile,{resolution:8,gutter:0,maxPages:4},manager as any);
  for(let i=0;i<5;i++)runtime.initializeStep();
  runtime.setVisibleTiles(baseGeoTiles().slice(0,3));
  const started=runtime.startVisibleTileUploads(()=>1,1);
  assert.equal(started,1);
  assert.equal(manager.requests.length,1);
  runtime.dispose();
});

test('visible page scheduler starts the highest-priority tile first under a tight worker budget',()=>{
 const device=fakeDevice(),manager:any=new FakeManager();
 manager.workerPool={maxPendingTasks:1};manager.pendingCount=0;
 const runtime=new WebGPUSurfaceRuntime(device,'priority-order',profile,{resolution:8,gutter:0,maxPages:4},manager);
 for(let i=0;i<5;i++)runtime.initializeStep();
 const tiles=baseGeoTiles().slice(0,3);
 runtime.setVisibleTiles(tiles);
 const priorityByFace=new Map([[tiles[0].id.face,2],[tiles[1].id.face,50],[tiles[2].id.face,10]]);
 const started=runtime.startVisibleTileUploads(tile=>priorityByFace.get(tile.id.face)??0,1);
 assert.equal(started,1,'only one request may start with one available worker slot');
 assert.equal(manager.requests.length,1,'the scheduler must not enqueue lower-priority pages');
 assert.equal(manager.requests[0].tile.id.face,tiles[1].id.face,'the highest-priority visible page starts first');
 runtime.dispose();
});

test('visible page scheduler forwards the computed priority into the worker request',()=>{
 const device=fakeDevice(),manager:any=new FakeManager();
 manager.workerPool={maxPendingTasks:1};manager.pendingCount=0;
 const received:number[]=[];
 manager.request=async(request:SurfaceTileRequest,priority=0)=>{received.push(priority);return makeTile(request);};
 const runtime=new WebGPUSurfaceRuntime(device,'priority-forwarding',profile,{resolution:8,gutter:0,maxPages:2},manager);
 for(let i=0;i<5;i++)runtime.initializeStep();
 const tile=baseGeoTiles()[0];
 runtime.setVisibleTiles([tile]);
 assert.equal(runtime.startVisibleTileUploads(()=>37,1),1);
 assert.deepEqual(received,[37],'worker request receives the same priority used by the scheduler');
 runtime.dispose();
});

test('WebGPU runtime rejects duplicate visible geodesic tiles', () => {
  const runtime = new WebGPUSurfaceRuntime(fakeDevice(), 'test-planet', profile, { resolution: 8, gutter: 0 }, new FakeManager() as any);
  assert.throws(() => runtime.setVisibleTiles([baseGeoTiles()[0], baseGeoTiles()[0]]), /duplicate/);
  runtime.dispose();
});


test('visible page scheduling does not exceed the available worker queue slots',async()=>{
 const device=fakeDevice();
 const manager:any=new FakeManager();
 manager.pendingCount=2;
 manager.workerPool={maxPendingTasks:2};
 const runtime=new WebGPUSurfaceRuntime(device,'queue-budget',profile,{resolution:8,gutter:2},manager as any);
 for(let i=0;i<5;i++)runtime.pages.initializeStep();
 runtime.setVisibleTiles(baseGeoTiles().slice(0,3));
 await runtime.uploadVisibleTiles();
 assert.equal(manager.requests.length,0);
 runtime.dispose();
});


test('page-key serialization is memoized per immutable geodesic tile identity', () => {
  const runtime = new WebGPUSurfaceRuntime(
    fakeDevice(), 'page-key-cache', profile, { resolution: 8, gutter: 0 }, new FakeManager() as any
  );
  const first = baseGeoTiles()[0];
  const equivalent = baseGeoTiles()[0];
  const keyA = (runtime as any).pageKeyFor(first);
  const keyB = (runtime as any).pageKeyFor(equivalent);
  assert.equal(keyA, keyB);
  assert.equal((runtime as any).pageKeyCache.size, 1);
  runtime.dispose();
  assert.equal((runtime as any).pageKeyCache.size, 0);
});
