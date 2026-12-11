import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { baseGeoTiles, buildTileDirections, childrenOf, resolveGeoTile, tileId, tileDirectionVertexCount, ICOSAHEDRON_ADJACENCY, ICOSAHEDRON_FACE_INDICES, type Vec3 } from '../src/rendering/geodesic/icosphere.ts';
import { generateSurfaceTile, squareToTriangleBarycentric, triangleToSquareUv, surfacePageSampleDirection, surfaceTileKey, surfaceHeightEnvelope, type SurfaceProfile, type SurfaceTileRequest } from '../src/rendering/geodesic/surface-tile.ts';
import { SurfaceTileWorkerPool } from '../src/rendering/geodesic/surface-worker-pool.ts';
import { findTileNeighbors } from '../src/rendering/geodesic/tile-neighbors.ts';
import { balanceGeodesicTiles } from '../src/rendering/geodesic/quadtree-balancer.ts';
import { selectGeodesicLod, selectVisibleGeodesicTiles, horizonCapUpperBound, isTilePotentiallyVisibleFromHorizon, isAngularCapPotentiallyVisibleInFrustum } from '../src/rendering/geodesic/quadtree-selector.ts';
import { GeodesicSurfaceRuntime } from '../src/rendering/geodesic/geodesic-surface-runtime.ts';
import { buildStitchIndexTemplate, triangleGridVertexIndex } from '../src/rendering/geodesic/tile-stitching.ts';
import { buildGeodesicTileMesh } from '../src/rendering/geodesic/tile-mesh.ts';
import { GEODESIC_QUALITY_PRESETS } from '../src/rendering/quality/quality-settings.ts';
import { planSurfaceTileEvictions, SURFACE_STORAGE_BUDGET_BYTES } from '../src/rendering/geodesic/surface-tile-store.ts';
import { planetaryOrbitOpacity, planetaryLabelOpacity } from '../src/rendering/quality/render-lod.ts';

const profile:SurfaceProfile={
 bodyId:'earth',seed:12345,kind:'oceanic',massKg:5.9722e24,meanRadiusM:6371000,gravityMS2:9.81,
 temperatureK:288,pressurePa:101325,waterFraction:.71,iceFraction:.025,ironFraction:.32,
 silicateFraction:.62,volatileFraction:.03,sulfurFraction:.01,tectonicActivity:.8,
 volcanicActivity:.32,erosion:.78,age:.18,lifeEnabled:false,rotationPeriodSeconds:86164,algorithmVersion:1
};
const request=(overrides:Partial<SurfaceTileRequest>={}):SurfaceTileRequest=>({
 planetId:'earth',seed:profile.seed,tile:tileId(0,'123'),resolution:32,gutter:2,profile,...overrides
});

test('icosphere starts with twenty faces and recursively creates four stable children',()=>{
 const roots=baseGeoTiles();
 assert.equal(roots.length,20);
 for(const root of roots){
  const children=childrenOf(root);
  assert.equal(children.length,4);
  for(let i=0;i<4;i++){
   assert.equal(children[i].id.key,root.id.face.toString(36)+':'+(root.id.path+String(i)));
   assert.deepEqual(resolveGeoTile(children[i].id).triangle,children[i].triangle);
  }
 }
});

test('triangular direction grid allocates every generated vertex including its gutter rows',()=>{
 const tile=baseGeoTiles()[0],resolution=32,gutter=3;
 const directions=buildTileDirections(tile,resolution,gutter);
 const side=resolution+2*gutter;
 const expected=tileDirectionVertexCount(resolution,gutter)*3;
 assert.equal(directions.length,expected);
 for(let i=0;i<directions.length;i+=3){
  const length=Math.hypot(directions[i],directions[i+1],directions[i+2]);
  assert.ok(Number.isFinite(length));
  assert.ok(Math.abs(length-1)<1e-6);
 }
});

test('gutter grid writes every vertex for gutter widths 0, 1, 2, 3 and 8',()=>{
 const tile=baseGeoTiles()[0],resolution=32;
 for(const gutter of [0,1,2,3,8]){
  const directions=buildTileDirections(tile,resolution,gutter);
  const expected=tileDirectionVertexCount(resolution,gutter);
  assert.equal(directions.length,expected*3);
  let count=0;
  for(let i=0;i<directions.length;i+=3){
   const x=directions[i],y=directions[i+1],z=directions[i+2],length=Math.hypot(x,y,z);
   assert.ok(Number.isFinite(x)&&Number.isFinite(y)&&Number.isFinite(z));
   assert.ok(Math.abs(length-1)<1e-6);
   count++;
  }
  assert.equal(count,expected);
 }
});

test('icosahedron topology has thirty two-owner edges and three reciprocal neighbors per face',()=>{
 assert.equal(ICOSAHEDRON_FACE_INDICES.length,20);
 assert.equal(ICOSAHEDRON_ADJACENCY.length,20);
 const owners=new Map<string,number>();
 for(const face of ICOSAHEDRON_FACE_INDICES){
  for(const [a,b] of [[face[0],face[1]],[face[1],face[2]],[face[2],face[0]]]){
   const key=a<b?a+':'+b:b+':'+a;owners.set(key,(owners.get(key)??0)+1);
  }
 }
 assert.equal(owners.size,30);
 for(const adjacency of ICOSAHEDRON_ADJACENCY){
  assert.equal(adjacency.edges.length,3);
  assert.equal(new Set(adjacency.edges.map(edge=>edge.face)).size,3);
  for(let edge=0;edge<3;edge++){
   const link=adjacency.edges[edge],reverse=ICOSAHEDRON_ADJACENCY[link.face].edges[link.edge];
   assert.equal(reverse.face,adjacency.face);
   assert.equal(reverse.edge,edge);
   assert.equal(link.reversed,true);
  }
 }
});

test('base-face neighbor lookup is reciprocal across all thirty icosahedron edges',()=>{
 const roots=baseGeoTiles(),map=findTileNeighbors(roots);
 assert.equal(map.links.length,60);
 for(const tile of roots){
  const neighbors=map.byTile.get(tile.id.key)??[];
  assert.equal(neighbors.length,3);
  for(const link of neighbors){
   assert.ok((map.byTile.get(link.neighbor.id.key)??[]).some(reverse=>reverse.neighbor.id.key===tile.id.key&&reverse.edge===link.neighborEdge&&reverse.neighborEdge===link.edge));
  }
 }
});

test('neighbor lookup detects fine children along a coarse edge across base faces',()=>{
 const roots=baseGeoTiles(),root=roots[0],adjacentFace=ICOSAHEDRON_ADJACENCY[0].edges[0].face;
 const adjacentRoot=roots[adjacentFace],children=childrenOf(adjacentRoot);
 const firstMap=findTileNeighbors([root,...children]);
 const touching=firstMap.links.filter(link=>link.tile.id.key===root.id.key);
 assert.equal(touching.length,2);
 const fine=childrenOf(touching[0].neighbor);
 const mixed=findTileNeighbors([root,...children.filter(child=>child.id.key!==touching[0].neighbor.id.key),...fine]);
 assert.ok(mixed.links.some(link=>link.tile.id.key===root.id.key&&link.neighbor.id.level===2));
});

test('2:1 balancer refines coarse leaves and reports remaining constraints',()=>{
 const roots=baseGeoTiles(),root=roots[0],adjacent=roots[ICOSAHEDRON_ADJACENCY[0].edges[0].face];
 const adjacentChildren=childrenOf(adjacent),touching=findTileNeighbors([root,...adjacentChildren]).links.find(link=>link.tile.id.key===root.id.key)!.neighbor;
 const uneven=[...roots.filter(tile=>tile.id.key!==adjacent.id.key),...adjacentChildren.filter(tile=>tile.id.key!==touching.id.key),...childrenOf(touching)];
 const balanced=balanceGeodesicTiles(uneven,{maxDepth:8,maxTiles:2048});
 assert.equal(balanced.violations,0);
 assert.ok(balanced.splitOperations>0);
 assert.ok(balanced.maxLevelDifference<=1);
 assert.equal(new Set(balanced.tiles.map(tile=>tile.id.key)).size,balanced.tiles.length);
});

test('screen-space geodesic LOD splits near the surface and stays coarse at long range',()=>{
 const radius=6_371_000,base={forward:[0,0,-1] as const,verticalFovRadians:Math.PI/3,viewportHeightPx:1080,viewportWidthPx:1920};
 const far=selectGeodesicLod({...base,positionM:[0,0,radius*100]},{planetRadiusM:radius,maxDepth:5,maxTiles:1000,targetErrorPx:2});
 const near=selectGeodesicLod({...base,positionM:[0,0,radius*1.15]},{planetRadiusM:radius,maxDepth:5,maxTiles:1000,targetErrorPx:2});
 assert.ok(near.stats.split>far.stats.split);
 assert.ok(near.stats.maxLevel>far.stats.maxLevel);
 assert.ok(near.tiles.length<=1000);
});


test('visible geodesic page selection keeps full topology but filters hidden and off-frustum faces',()=>{
 const radius=6_371_000,distance=radius*1.15;
 const camera={positionM:[0,0,distance] as const,forward:[0,0,-1] as const,verticalFovRadians:Math.PI/3,viewportHeightPx:1080,viewportWidthPx:1920};
 const roots=baseGeoTiles();
 const visible=selectVisibleGeodesicTiles(roots,camera,radius);
 assert.ok(visible.length>0&&visible.length<roots.length,'only a subset of root pages should contribute to the current view');
 assert.ok(visible.every(tile=>roots.some(root=>root.id.key===tile.id.key)));
 const rotated=selectVisibleGeodesicTiles(roots,{...camera,positionM:[distance,0,0],forward:[-1,0,0]},radius);
 assert.ok(rotated.length>0&&rotated.length<roots.length);
 assert.notDeepEqual(visible.map(tile=>tile.id.key).sort(),rotated.map(tile=>tile.id.key).sort(),
  'rotating the camera must select the newly visible side without rebuilding the complete cover');
});

test('geodesic LOD keeps the same complete tile cover while the camera orbits at fixed radius',()=>{
 const radius=6_371_000,distance=radius*1.15;
 const camera={verticalFovRadians:Math.PI/3,viewportHeightPx:1080,viewportWidthPx:1920};
 const options={planetRadiusM:radius,maxDepth:5,maxTiles:1000,targetErrorPx:2};
 const first=selectGeodesicLod({...camera,positionM:[0,0,distance],forward:[0,0,-1]},options);
 const orbit=selectGeodesicLod({...camera,positionM:[distance,0,0],forward:[-1,0,0]},options);
 const keys=(tiles:typeof first.tiles)=>tiles.map(tile=>tile.id.key).sort();
 assert.deepEqual(keys(orbit.tiles),keys(first.tiles));
 assert.equal(orbit.stats.split,first.stats.split);
 assert.equal(orbit.stats.culledHorizon,0);
 assert.equal(first.tiles.length,orbit.tiles.length);
 assert.equal(first.tiles.length,first.stats.leaves);
});
test('all eight stitching masks produce valid positively wound triangles without odd coarse-edge vertices',()=>{
 const resolution=8,vertexCount=(resolution+1)*(resolution+2)/2;
 const coordinate=(index:number)=>{
  for(let row=0;row<=resolution;row++){
   const start=triangleGridVertexIndex(resolution,row,0),end=start+resolution-row;
   if(index>=start&&index<=end)return[row,index-start] as const;
  }
  throw new Error('Invalid triangle-grid index.');
 };
 for(let mask=0;mask<8;mask++){
  const indices=buildStitchIndexTemplate(resolution,mask);
  assert.ok(indices.length>0&&indices.length%3===0);
  const boundary=new Map<string,number>();
  const edgeCounts=new Map<string,number>();
  let totalDoubleArea=0;
  for(let i=0;i<indices.length;i+=3){
   const ids=[indices[i],indices[i+1],indices[i+2]];
   assert.ok(ids.every(index=>index<vertexCount));
   assert.equal(new Set(ids).size,3);
   const points=ids.map(coordinate),area=(points[1][1]-points[0][1])*(points[2][0]-points[0][0])-(points[1][0]-points[0][0])*(points[2][1]-points[0][1]);
   assert.ok(area>0);
   totalDoubleArea+=area;
   for(let e=0;e<3;e++){
    const a=points[e],b=points[(e+1)%3],key=ids[e]<ids[(e+1)%3]?ids[e]+':'+ids[(e+1)%3]:ids[(e+1)%3]+':'+ids[e];
    edgeCounts.set(key,(edgeCounts.get(key)??0)+1);
    const onAB=a[0]===0&&b[0]===0,onBC=a[0]+a[1]===resolution&&b[0]+b[1]===resolution,onCA=a[1]===0&&b[1]===0;
    if(onAB)boundary.set('AB:'+a[1],a[1]),boundary.set('AB:'+b[1],b[1]);
    if(onBC)boundary.set('BC:'+a[0],a[0]),boundary.set('BC:'+b[0],b[0]);
    if(onCA)boundary.set('CA:'+a[0],a[0]),boundary.set('CA:'+b[0],b[0]);
   }
  }
  for(const [key] of boundary){
   const [edge,coordinateText]=key.split(':'),value=Number(coordinateText);
   const bit=edge==='AB'?1:edge==='BC'?2:4;
   if(mask&bit)assert.equal(value%2,0);
  }
  assert.ok([...edgeCounts.values()].every(count=>count===1||count===2));
  assert.equal(totalDoubleArea,resolution*resolution,'stitching must preserve the complete triangle area without holes or overlaps');
 }
});

test('stitched index templates build outward-wound SI sphere meshes for all masks',()=>{
 const tile=baseGeoTiles()[0],radius=6_371_000,resolution=8;
 for(let mask=0;mask<8;mask++){
  const mesh=buildGeodesicTileMesh(tile,resolution,radius,mask);
  assert.equal(mesh.positionsM.length,mesh.directions.length);
  assert.equal(mesh.positionsM.length/3,(resolution+1)*(resolution+2)/2);
  assert.ok(mesh.indices.length>0);
  for(let i=0;i<mesh.positionsM.length;i+=3){
   const length=Math.hypot(mesh.positionsM[i],mesh.positionsM[i+1],mesh.positionsM[i+2]);
   assert.ok(Math.abs(length-radius)<1);
  }
  for(let i=0;i<mesh.indices.length;i+=3){
   const ia=mesh.indices[i]*3,ib=mesh.indices[i+1]*3,ic=mesh.indices[i+2]*3;
   const a=[mesh.positionsM[ia],mesh.positionsM[ia+1],mesh.positionsM[ia+2]],b=[mesh.positionsM[ib],mesh.positionsM[ib+1],mesh.positionsM[ib+2]],d=[mesh.positionsM[ic],mesh.positionsM[ic+1],mesh.positionsM[ic+2]];
   const ab=b.map((value,j)=>value-a[j]),ac=d.map((value,j)=>value-a[j]);
   const cross=[ab[1]*ac[2]-ab[2]*ac[1],ab[2]*ac[0]-ab[0]*ac[2],ab[0]*ac[1]-ab[1]*ac[0]];
   assert.ok(cross[0]*(a[0]+b[0]+d[0])+cross[1]*(a[1]+b[1]+d[1])+cross[2]*(a[2]+b[2]+d[2])>0);
  }
 }
});

test('tile cache identity changes whenever any generation-affecting profile field changes',()=>{
 const base=surfaceTileKey(request());
 const changes:Partial<SurfaceProfile>[]=[
  {bodyId:'earth-alt'},{seed:12346},{kind:'rocky'},{massKg:5.9e24},{meanRadiusM:6372000},
  {gravityMS2:9.82},{temperatureK:289},{pressurePa:101326},{waterFraction:.7},{iceFraction:.03},
  {ironFraction:.33},{silicateFraction:.61},{volatileFraction:.04},{sulfurFraction:.02},
  {tectonicActivity:.7},{volcanicActivity:.31},{erosion:.77},{age:.19},
  {rotationPeriodSeconds:90000},{algorithmVersion:2}
 ];
 for(const change of changes){
  assert.notEqual(surfaceTileKey(request({profile:{...profile,...change}})),base);
 }
 assert.notEqual(surfaceTileKey(request({planetId:'another-earth'})),base);
 assert.notEqual(surfaceTileKey(request({seed:profile.seed+1})),base);
 assert.notEqual(surfaceTileKey(request({tile:tileId(0,'122')})),base);
 assert.notEqual(surfaceTileKey(request({resolution:64})),base);
 assert.notEqual(surfaceTileKey(request({gutter:4})),base);
 assert.equal(surfaceTileKey(request()),base);
});

test('label renderer uses the computed distance opacity instead of forcing full opacity',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8');
 assert.ok(source.includes("node.style.opacity=String(labelOpacity)"));
 assert.ok(!source.includes('projectedFade'));
 assert.ok(!source.includes("node.style.opacity='1'"));
});

test('square-to-triangle parameterization round-trips the full triangular domain',()=>{
 for(let row=0;row<=20;row++){
  for(let col=0;col<=20-row;col++){
   const u=col/20,v=row/20,[x,y]=triangleToSquareUv(u,v),[mappedU,mappedV]=squareToTriangleBarycentric(x,y);
   assert.ok(Math.abs(mappedU-u)<1e-10);
   assert.ok(Math.abs(mappedV-v)<1e-10);
  }
 }
 const corners=[[0,0],[1,0],[0,1]] as const;
 for(const [u,v] of corners){
  const [x,y]=triangleToSquareUv(u,v),[mappedU,mappedV]=squareToTriangleBarycentric(x,y);
  assert.ok(Math.abs(mappedU-u)<1e-10&&Math.abs(mappedV-v)<1e-10);
 }
});

test('planetary relief field is independent of tile LOD so parent and child edges cannot get different height functions',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8');
 const profileSource=await readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8');
 assert.ok(source.includes('const micro=fbm([d[0]*24,d[1]*24,d[2]*24],seed+401,3)'));
 assert.ok(!source.includes('lodLevel'));
 assert.ok(!source.includes('tile.level)'));
 assert.ok(profileSource.includes('algorithmVersion:59'),'old IndexedDB page keys must be invalidated after changing the surface field');
});

test('Ultra RAM and IndexedDB surface payload caches have real 8 GiB soft ceilings with LRU eviction',()=>{
 const gib=1024*1024*1024;
 assert.equal(GEODESIC_QUALITY_PRESETS.ultra.cpuBudgetBytes,8*gib);
 assert.equal(SURFACE_STORAGE_BUDGET_BYTES,8*gib);
 const records=[
  {key:'old',bytes:5*gib,savedAt:1,lastAccessedAt:1},
  {key:'recent',bytes:2*gib,savedAt:2,lastAccessedAt:20},
  {key:'newest',bytes:1*gib,savedAt:3,lastAccessedAt:30}
 ];
 assert.deepEqual(planSurfaceTileEvictions(records,8*gib,2*gib),['old']);
 assert.deepEqual(planSurfaceTileEvictions(records,8*gib,1*gib),['old']);
 assert.deepEqual(planSurfaceTileEvictions(records,8*gib,1*gib,8*gib,'recent'),[]);
});

test('geodesic tile generation fills every square page texel and produces finite global-field normals',()=>{
 const tile=generateSurfaceTile(request({tile:tileId(0,'')} as Partial<SurfaceTileRequest>));
 const count=(tile.resolution+tile.gutter*2)**2;
 assert.equal(tile.albedo.length,count*4);
 assert.equal(tile.normal.length,count*3);
 assert.equal(tile.height.length,count);
 assert.equal(tile.roughness.length,count);
 assert.equal(tile.materialId.length,count);
 assert.ok(tile.albedo.every((value,index)=>index%4!==3||value===255),'solid planet albedo must remain fully opaque');
 assert.ok(tile.height.every(Number.isFinite));
 assert.ok(tile.height.some(value=>Math.abs(value)>1),'rocky relief is stored in metres, not unitless fractions');
 for(let i=0;i<tile.normal.length;i+=3){
  const nx=tile.normal[i]/255*2-1,ny=tile.normal[i+1]/255*2-1,nz=tile.normal[i+2]/255*2-1;
  const length=Math.hypot(nx,ny,nz);
  assert.ok(Number.isFinite(length)&&length>.97&&length<1.03);
 }
});

test('one subscriber abort does not cancel another subscriber to the same worker request',async()=>{
 class FakeWorker{
  onmessage:((event:MessageEvent)=>void)|null=null;
  onerror:((event:ErrorEvent)=>void)|null=null;
  constructor(){queueMicrotask(()=>this.onmessage?.({data:{type:'ready'}} as MessageEvent));}
  postMessage(message:{id:number;request:SurfaceTileRequest}){
   setTimeout(()=>{
    try{this.onmessage?.({data:{id:message.id,tile:generateSurfaceTile(message.request)}} as MessageEvent);}
    catch(error){this.onmessage?.({data:{id:message.id,error:String(error)}} as MessageEvent);}
   },0);
  }
  terminate(){}
 }
 const pool=new SurfaceTileWorkerPool({concurrency:1,workerFactory:()=>new FakeWorker() as unknown as Worker});
 const first=new AbortController(),second=new AbortController(),input=request({resolution:8});
 const a=pool.request(input,1,first.signal),b=pool.request(input,5,second.signal);
 first.abort();
 await assert.rejects(a,{name:'AbortError'});
 const result=await b;
 assert.equal(result.key,surfaceTileKey(input));
 pool.dispose();
});


test('surface worker pool hard-caps CPU concurrency and queued work for interactive browsers',async()=>{
 class IdleWorker{onmessage:((event:MessageEvent)=>void)|null=null;onerror:((event:ErrorEvent)=>void)|null=null;constructor(){queueMicrotask(()=>this.onmessage?.({data:{type:'ready'}} as MessageEvent));}postMessage(){}terminate(){}}
 const pool=new SurfaceTileWorkerPool({concurrency:4,maxPendingTasks:12,workerFactory:()=>new IdleWorker() as unknown as Worker});
 assert.equal(pool.concurrency,3);assert.equal(pool.maxPendingTasks,12);pool.dispose();
});

test('worker startup failure is reported once without an automatic respawn loop',async()=>{
 let creations=0;
 class StartupFailWorker{
  onmessage:((event:MessageEvent)=>void)|null=null;onerror:((event:ErrorEvent)=>void)|null=null;
  constructor(){queueMicrotask(()=>this.onerror?.({message:'module startup rejected',preventDefault(){}} as ErrorEvent));}
  postMessage(){}terminate(){}
 }
 const pool=new SurfaceTileWorkerPool({concurrency:1,workerFactory:()=>{creations++;return new StartupFailWorker() as unknown as Worker;}});
 await assert.rejects(pool.request(request({resolution:8}),1),/Surface worker startup failed/);
 await new Promise(resolve=>setTimeout(resolve,0));
 assert.equal(creations,1);assert.equal(pool.workerStartupErrors,1);pool.dispose();
});
test('regular unstitched templates use the exact quadratic triangular-grid index count',()=>{
 for(const resolution of [32,48,64]){const indices=buildStitchIndexTemplate(resolution,0);assert.equal(indices.length,resolution*resolution*3);}
});

test('gas giant cloud-top tiles populate height, normal, roughness and material channels',()=>{
 const gas=generateSurfaceTile(request({resolution:16,profile:{...profile,kind:'gas-giant'}}));
 assert.ok(gas.height.some(value=>Math.abs(value)>1e-4));
 assert.ok(new Set(gas.normal).size>2);assert.ok(new Set(gas.roughness).size>1);assert.ok(new Set(gas.materialId).size>1);
});


test('horizon cap upper bound keeps front, tangent and large caps while rejecting the hidden back side',()=>{
 const camera:[number,number,number]=[0,0,2];
 assert.equal(isTilePotentiallyVisibleFromHorizon([0,0,1],.05,camera,1),true);
 assert.equal(isTilePotentiallyVisibleFromHorizon([0,0,-1],.05,camera,1),false);
 const tangentAngle=Math.acos(.5);
 const tangentCenter:[number,number,number]=[Math.sin(tangentAngle),0,Math.cos(tangentAngle)];
 assert.equal(isTilePotentiallyVisibleFromHorizon(tangentCenter,0,camera,1),true);
 assert.equal(isTilePotentiallyVisibleFromHorizon([0,0,-1],Math.PI*.75,camera,1),true);
 assert.ok(horizonCapUpperBound([0,0,1],[0,0,1],.2)===1);
});

test('horizon culling remains conservative at low and high altitude and is disabled inside the body',()=>{
 const front:[number,number,number]=[0,0,1],back:[number,number,number]=[0,0,-1];
 for(const distance of [1.000001,1.01,1.1,2,10,1000]){
  const camera:[number,number,number]=[0,0,distance];
  assert.equal(isTilePotentiallyVisibleFromHorizon(front,.001,camera,1),true);
  assert.equal(isTilePotentiallyVisibleFromHorizon(back,.001,camera,1),false);
 }
 assert.equal(isTilePotentiallyVisibleFromHorizon(back,.001,[0,0,.99],1),true);
 assert.equal(isTilePotentiallyVisibleFromHorizon(back,.001,[0,0,1],1),true);
});

test('per-planet geodesic runtime keeps persistent active leaves and computes stitch masks from all neighbor links',()=>{
 const earth=new GeodesicSurfaceRuntime('earth',{stitchResolution:8});
 const mars=new GeodesicSurfaceRuntime('mars',{stitchResolution:8});
 const root=earth.activeTiles.find(tile=>tile.id.face===0)!;
 assert.equal(earth.split(root.id.key),true);
 assert.equal(earth.activeTiles.some(tile=>tile.id.key===root.id.key),false);
 assert.equal(earth.activeTiles.length,23);
 assert.equal(mars.activeTiles.length,20);
 const activeKeys=new Set(earth.activeTiles.map(tile=>tile.id.key));
 assert.equal(activeKeys.size,earth.activeTiles.length);
 for(const tile of earth.activeTiles){
  for(let length=0;length<tile.id.path.length;length++){
   const ancestor=tile.id.face.toString(36)+':'+(length===0?'root':tile.id.path.slice(0,length));
   assert.equal(activeKeys.has(ancestor),false);
  }
 }
 assert.equal(earth.merge(root.id.key),true);
 assert.equal(earth.activeTiles.length,20);
 assert.equal(earth.activeTiles.some(tile=>tile.id.key===root.id.key),true);
 assert.ok(earth.topologyStats.fullRebuilds>=3);
});

test('geodesic runtime rejects incomplete merges and keeps visibility separate from topology',()=>{
 const runtime=new GeodesicSurfaceRuntime('test',{stitchResolution:8});
 const root=runtime.activeTiles[0];
 runtime.split(root.id.key);
 const child=childrenOf(root)[0];
 runtime.split(child.id.key);
 const grandchild=childrenOf(child)[0];
 assert.equal(runtime.merge(root.id.key),false);
 runtime.setVisible(new Set([grandchild.id.key]));
 assert.ok(runtime.activeTiles.length>=26);
 assert.equal(runtime.getTileStates().filter(state=>state.visible).length,1);
 assert.ok(runtime.activeTiles.length>=26);
});

test('explicitly empty runtime visibility does not make every active leaf visible',()=>{
 const runtime=new GeodesicSurfaceRuntime('visibility-empty',{stitchResolution:8});
 runtime.setVisible(new Set());
 assert.equal(runtime.getTileStates().filter(state=>state.visible).length,0);
});

test('all twenty root-face mesh boundaries share identical radial vertices',()=>{
 const roots=baseGeoTiles(),resolution=8,radius=6371000;
 const meshes=roots.map(tile=>buildGeodesicTileMesh(tile,resolution,radius));
 const edge=(kind:0|1|2,index:number)=>{
  if(kind===0)return triangleGridVertexIndex(resolution,0,index);
  if(kind===1)return triangleGridVertexIndex(resolution,index,resolution-index);
  return triangleGridVertexIndex(resolution,resolution-index,0);
 };
 for(let face=0;face<20;face++)for(let side=0;side<3;side++){
  const link=ICOSAHEDRON_ADJACENCY[face].edges[side as 0|1|2];
  for(let i=0;i<=resolution;i++){
   const a=edge(side as 0|1|2,i)*3;
   const b=edge(link.edge,link.reversed?resolution-i:i)*3;
   for(let axis=0;axis<3;axis++)assert.ok(Math.abs(meshes[face].directions[a+axis]-meshes[link.face].directions[b+axis])<1e-6);
  }
 }
});

test('GPU page cache accounts thirteen bytes per texel and checks uploads before GPU Ready',async()=>{
 const {readFile}=await import('node:fs/promises');
 const cache=await readFile(new URL('../src/rendering/geodesic/virtual-surface-manager.ts',import.meta.url),'utf8');
 const renderer=await readFile(new URL('../src/rendering/geodesic/geodesic-planet-renderer.ts',import.meta.url),'utf8');
 assert.ok(cache.includes('this.pageSize*this.pageSize*13'));
 for(const format of ['g.RGBA8','g.RGB8','g.R32F','g.R8'])assert.ok(cache.includes(format));
 assert.ok(cache.includes('g.UNPACK_ALIGNMENT,1'));
 assert.ok(cache.includes('g.getError()'));
 assert.ok(renderer.indexOf('this.gpu.upload(page.data)')<renderer.indexOf('this.manager.markGpuReady(key)'));
});

test('worker failures reject the active generation request and release the failed slot',async()=>{
 class BrokenWorker{
  onmessage:((event:MessageEvent)=>void)|null=null;
  onerror:((event:ErrorEvent)=>void)|null=null;
  constructor(){queueMicrotask(()=>this.onmessage?.({data:{type:'ready'}} as MessageEvent));}
  postMessage(){queueMicrotask(()=>this.onerror?.({message:'intentional worker failure',preventDefault(){}} as ErrorEvent));}
  terminate(){}
 }
 const pool=new SurfaceTileWorkerPool({concurrency:1,workerFactory:()=>new BrokenWorker() as unknown as Worker});
 await assert.rejects(pool.request(request({resolution:8}),1),/Surface worker runtime failure/);
 pool.dispose();
});

test('GPU pinning prevents LRU layer reuse and all geodesic resources have disposal paths',async()=>{
 const {readFile}=await import('node:fs/promises');
 const cache=await readFile(new URL('../src/rendering/geodesic/virtual-surface-manager.ts',import.meta.url),'utf8');
 const renderer=await readFile(new URL('../src/rendering/geodesic/geodesic-planet-renderer.ts',import.meta.url),'utf8');
 assert.ok(cache.includes('pinCount===0'));
 assert.ok(cache.includes('pin(key:string):boolean'));
 assert.ok(cache.includes('unpin(key:string):void'));
 assert.ok(cache.includes('getLayer(key:string):number|undefined'));
 assert.ok(cache.includes('g.deleteTexture(texture)'));
 assert.ok(renderer.includes('this.gl.deleteBuffer(buffer)'));
 assert.ok(renderer.includes('this.gl.deleteProgram(this.program)'));
});

test('geodesic shader performs metric height displacement and manual filtering for R32F pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const shader=await readFile(new URL('../src/rendering/shaders/geodesic-planet.ts',import.meta.url),'utf8');
 const cache=await readFile(new URL('../src/rendering/geodesic/virtual-surface-manager.ts',import.meta.url),'utf8');
 assert.ok(shader.includes('sampleHeight(aUv)'));
 assert.ok(shader.includes('heightM/uRadiusM'));
 assert.ok(shader.includes('textureLod(uHeight'));
 assert.ok(shader.includes('texture(uAlbedo'));
 assert.ok(shader.includes('texture(uNormal'));
 assert.ok(shader.includes('texture(uRoughness'));
 assert.ok(shader.includes('texture(uMaterial'));
 assert.ok(cache.includes('internal:g.R32F,format:g.RED,type:g.FLOAT,filter:g.NEAREST'));
 assert.ok(cache.includes('internal:g.R8,format:g.RED,type:g.UNSIGNED_BYTE,filter:g.NEAREST'));
 assert.ok(cache.includes('initializeStep():boolean'));
 assert.ok(cache.includes('this.textures.push(texture)'));
 assert.ok(cache.includes('get allocatedBytes():number'));
});

test('Earth procedural height output is physically bounded in metres',()=>{
 const earth=generateSurfaceTile(request({tile:tileId(0,''),resolution:8}));
 assert.ok(earth.height.every(value=>value>=-11000&&value<=9000));
 assert.ok(earth.height.some(value=>value!==0));
});

test('geodesic renderer source connects Worker, CPU cache, GPU arrays and indexed draw',async()=>{
 const {readFile}=await import('node:fs/promises');
 const renderer=await readFile(new URL('../src/rendering/geodesic/geodesic-planet-renderer.ts',import.meta.url),'utf8');
 const manager=await readFile(new URL('../src/rendering/geodesic/virtual-surface-manager.ts',import.meta.url),'utf8');
 const worker=await readFile(new URL('../src/rendering/geodesic/surface-tile-worker.ts',import.meta.url),'utf8');
 assert.ok(renderer.includes('VirtualSurfaceManager'));
 assert.ok(renderer.includes('SurfaceGpuPageCache'));
 assert.ok(manager.includes('SurfaceTileWorkerPool'));
 assert.ok(worker.includes('generate_surface_tile('));
 assert.ok(worker.includes('await ensureWasm()'));
 assert.ok(renderer.includes('this.pages.size!==20'));
 assert.ok(renderer.includes('gl.drawElements(gl.TRIANGLES,page.mesh.count,gl.UNSIGNED_INT,0)'));
 assert.ok(renderer.includes('markUploadPending'));
 assert.ok(renderer.includes('markGpuReady'));
});

test('Solar3DView uses only its primary canvas for native WebGPU rendering',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8');
 assert.ok(source.includes("const canvas=this.canvas;canvas.classList.add('solar-webgpu-canvas')"));
 assert.ok(source.includes('new WebGPUBackend(canvas)'));
 assert.ok(!source.includes("getContext('webgl2')"));
 assert.ok(!source.includes('GeodesicPlanetRenderer'));
 assert.ok(!source.includes('g.drawElements'));
 assert.ok(!source.includes('g.useProgram'));
});

test('all quality presets stay within stitch limits and reserve twenty root texture pages',()=>{
 for(const [name,preset] of Object.entries(GEODESIC_QUALITY_PRESETS)){
  assert.ok(Number.isInteger(preset.meshResolution)&&preset.meshResolution>=2&&preset.meshResolution<=64&&preset.meshResolution%2===0,name+' mesh resolution must be stitch-compatible');
  const pageSize=preset.pageResolution+4,minimumBytes=20*pageSize*pageSize*13;
  assert.ok(preset.gpuBudgetBytes>=minimumBytes,name+' GPU cache must hold all twenty root pages');
 }
 assert.equal(GEODESIC_QUALITY_PRESETS.ultra.meshResolution,64);
});

test('planet labels use the same monotonic distance fade as orbit lines',()=>{
 const radius=6_371_000;
 for(const ratio of [1,20,120,300,1000,2400,5000]){
  const orbit=planetaryOrbitOpacity(radius*ratio,radius);
  const label=planetaryLabelOpacity(radius*ratio,radius);
  assert.equal(label,orbit);
 }
 assert.ok(planetaryLabelOpacity(radius*100,radius)<planetaryLabelOpacity(radius*1000,radius));
});

test('worker pool protocol supports transferable geodesic mesh jobs without main-thread mesh generation',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [pool,worker,renderer]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-worker-pool.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile-worker.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/geodesic-planet-renderer.ts',import.meta.url),'utf8')
 ]);
 assert.ok(pool.includes('requestMesh(tile:GeoTile'));
 assert.ok(pool.includes("reply?.type==='ready'"));
 assert.ok(pool.includes('workerStartupErrorsValue++'));
 assert.ok(pool.includes('maxPendingTasks=Math.max(this.concurrency,Math.min(12'));
 assert.ok(!pool.includes('this.spawn();this.pump()'));
 assert.ok(worker.includes("kind:'mesh'"));
 assert.ok(worker.includes('build_geodesic_tile_mesh('));
 assert.ok(worker.includes('transferables(arrays)'));
 assert.ok(renderer.includes('this.manager.requestMesh('));
 assert.ok(renderer.includes('scheduleWorkerTasks()'));
 assert.ok(renderer.includes('this.manager.pendingCount<2'));
 assert.ok(renderer.includes('firstFailureValue'));
 assert.ok(!renderer.includes('buildGeodesicTileMesh(tile,this.meshResolution'));
});

test('every preset mesh resolution builds all eight stitching templates',()=>{
 const resolutions=[...new Set(Object.values(GEODESIC_QUALITY_PRESETS).map(preset=>preset.meshResolution))];
 for(const resolution of resolutions){
  for(let mask=0;mask<8;mask++){
   const indices=buildStitchIndexTemplate(resolution,mask);
   const vertexCount=(resolution+1)*(resolution+2)/2;
   assert.ok(indices.length>0&&indices.length%3===0);
   for(const index of indices)assert.ok(index<vertexCount);
  }
  assert.doesNotThrow(()=>buildGeodesicTileMesh(baseGeoTiles()[0],resolution,6_371_000));
 }
});

test('orbit rendering uses smooth visibility, adaptive tessellation and WebGPU-managed persistent buffers',async()=>{
  const {readFile}=await import('node:fs/promises');
  const [source,backend]=await Promise.all([
   readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8'),
   readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8')
  ]);
  assert.ok(source.includes('smoothVisibility'));
  assert.ok(source.includes('Math.min(1024'));
  assert.ok(source.includes('orbitSegmentCounts'));
  assert.ok(source.includes('orbitVisibilityStates'));
  assert.ok(source.includes('projected<.02:projected>.08'));
  assert.ok(source.includes('this.webgpuOrbits.push({id:body.id,points:ribbon'));
  assert.ok(backend.includes('resources.points !== orbit.points'));
  assert.ok(backend.includes('this.orbitResources.set(orbit.id, resources)'));
  assert.ok(backend.includes('pass.draw(resources.count)'));
  assert.ok(!source.includes('this.orbitBuffers'));
  assert.ok(!source.includes('g.deleteBuffer(orbit.buffer)'));
  assert.ok(!source.includes('projectedOrbitRadius(body.orbitalElements.semiMajorAxisM/AU,viewportHeight,parentDistance)<0.12'));
 });

 test('GPU texture arrays are allocated incrementally and geodesic setup does not build meshes synchronously',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [cache,renderer,solar]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/virtual-surface-manager.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/geodesic-planet-renderer.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8')
 ]);
 assert.ok(cache.includes('initializeStep():boolean'));
 assert.ok(cache.includes('const definition=definitions[index]'));
 assert.ok(renderer.includes('this.gpu.initializeStep()'));
 assert.ok(renderer.includes('gpuOperationsThisFrame<this.maxUploadsPerFrame'));
 assert.ok(!renderer.includes('buildGeodesicTileMesh(tile,this.meshResolution'));
 assert.ok(solar.includes('new WebGPUBackend(canvas)'));
 assert.ok(!solar.includes('GeodesicPlanetRenderer'));

});


test('WebGPU geodesic startup reserves visible root pages before selecting full-cover refinement tiles',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 assert.ok(source.includes('const budgetCeiling = 20 + 3 * Math.floor((rawSelectionBudget - 20) / 3)'));
 assert.ok(source.includes('maxTiles: selectionBudget'));
 assert.ok(source.includes('minTiles: selectionTarget'));
 assert.ok(source.includes('const selectionBudget = Math.max(currentTileCount, budgetCeiling)'));
 assert.ok(source.includes('if (!topology.transition && this.pages.capacity < 40)'));
 assert.ok(source.includes('selection = { tiles: baseGeoTiles(), stats: selection.stats }'));
 assert.ok(source.includes('visibleSignature: roots.map(tile => tile.id.key).sort().join(\',\')'));
 assert.ok(source.includes('(sourceKeys.has(tile.id.key) ? 1_000_000 : 0)'));
 assert.ok(source.includes('sourceKeys.has(tile.id.key) ? 10_000 : 10 + tile.id.level'));
 assert.ok(source.includes('const visibleRootCount = Math.max(1, selectVisibleGeodesicTiles('));
 assert.ok(source.includes('remainingSurfaceBodies, visibleRootCount'));
 assert.ok(source.includes('const visibleRatio = Math.max(1 / 20, visibleRootCount / 20)'));
 assert.ok(source.includes('const visibleSelectionTiles = selectVisibleGeodesicTiles('));
 assert.ok(source.includes('let sourceStates = topology.transition?.source ?? []'));
});

test('active WebGPU geodesic system uses screen-error LOD, balanced topology and per-edge stitching',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [system,renderer,meshBuilder,backend,solar]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/tile-mesh.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8')
 ]);
 assert.ok(system.includes('selectGeodesicLod('));
 assert.ok(system.includes('new GeodesicSurfaceRuntime('));
 assert.ok(system.includes('topology.runtime.reconcile('));
 assert.ok(system.includes('state.stitchMask'));
 assert.ok(system.includes('tile, profile.meanRadiusM, this.settings.meshResolution, state.stitchMask'));
 assert.ok(system.includes('topology.runtime.reconcile('));
 assert.ok(system.includes('            selectionBudget\n          );'));
 assert.ok(!system.includes('availablePageBudget - source.length'));
 assert.ok(meshBuilder.includes('buildStitchIndexTemplate'));
 assert.ok(meshBuilder.includes('coarseEdgeMask'));
 assert.ok(renderer.includes('releaseMesh(tileKey: string)'));
 assert.ok(backend.includes('frame.cameraForward'));
 assert.ok(solar.includes('cameraForward:norm(sub(this.target,eye))'));
});


test('active WebGPU geodesic material shader uses energy-conserving GGX PBR terms',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts',import.meta.url),'utf8');
 assert.ok(source.includes('fn distributionGGX'));
 assert.ok(source.includes('fn geometrySmith'));
 assert.ok(source.includes('fn fresnelSchlick'));
 assert.ok(source.includes('let diffuseWeight = (vec3<f32>(1.0) - fresnel) * (1.0 - metallic)'));
 assert.ok(source.includes('let direct = (diffuse + specular) * nDotL'));
 assert.ok(source.includes('let ambientDiffuse = baseColor * diffuseWeight * hemisphere'));
 assert.ok(!source.includes('let exponent = mix(96.0, 5.0, roughness)'));
});


test('WebGPU geodesic tiles smoothly reveal height displacement and mapped normals after upload',async()=>{
 const {readFile}=await import('node:fs/promises');
 const renderer=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts',import.meta.url),'utf8');
 const system=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 assert.ok(renderer.includes('readonly morph?: number'));
 assert.ok(renderer.includes('(heightM * u.params.z + geologicalReliefM + geologicalOreReliefM) * u.params.w'));
 assert.ok(renderer.includes('geologicalOreReliefM'), 'XYZ mineral outcrops must use the same body-wide displacement morph as height and relief');
 assert.ok(renderer.includes('0.28 * clamp(u.params.w, 0.0, 1.0)'), 'mapped normals must add fine detail without overriding displaced XYZ geometry');
 // Every tile on a body must share one displacement clock: asynchronous mesh uploads
 // must not start neighbouring patches at different relief-morph phases.
 assert.ok(system.includes('bodyMorphStartedAt = new Map<string, number>()'));
 assert.ok(system.includes('const bodyMorphStart = this.bodyMorphStartedAt.get(body.id) ?? clockNow()'));
 assert.ok(system.includes('const bodyMorph = Math.min(1, Math.max(0, (clockNow() - bodyMorphStart) / 280))'));
 assert.ok(system.includes('{ morph: bodyMorph }'));
 assert.ok(system.includes('morph: bodyMorph,'));
 assert.ok(!system.includes('meshMorphStartedAt'));
});


test('WebGPU LOD transitions retain the previous complete cover until every target page and mesh is ready',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 assert.ok(source.includes('interface TopologyTransition'));
 assert.ok(source.includes('readonly source: readonly GeodesicTileState[]'));
 assert.ok(source.includes('let sourceStates = topology.transition?.source ?? []'));
 assert.ok(source.includes('const retainedTiles = [...unionByKey.values()]'));
 assert.ok(source.includes('runtime.setVisibleTiles(retainedTiles)'));
 assert.ok(source.includes('const targetReady = targetItems.length > 0 && targetReadyTiles===targetItems.length'));
 assert.ok(source.includes('if (topology.transition)'));
 assert.ok(source.includes('if (!targetReady) {'));
 assert.ok(source.includes("transitionRole: 'depth'"));
 assert.ok(source.includes('if (blend >= 1)'));
 assert.ok(source.includes('const sourceReady = sourceItems.length > 0 && sourceItems.every'));
 assert.ok(source.includes('this.drawTileStates(pass, sourceItems'));
 assert.ok(source.includes('runtime.setVisibleTiles(targetTiles)'));
 assert.ok(source.includes('const additionalTargetPages = visibleSelectionTiles.reduce('));
 assert.ok(source.includes('additionalTargetPages <= availablePageBudget'));
 assert.ok(source.includes('if (source.length > 0 && !canCrossfade)'));
});

test('WebGPU LOD transition keeps source mesh variants and releases them only after target activation',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [system,runtime,cache]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-surface-runtime.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-surface-page-cache.ts',import.meta.url),'utf8')
 ]);
 assert.ok(system.includes('runtime.retainMeshes(retainedMeshKeys)'));
 assert.ok(system.includes('this.desiredMeshes.set(body.id, desired)'));
 assert.ok(system.includes('const allKeys = this.renderer.meshKeys()'));
 assert.ok(system.includes('.filter(key => !desired.has(key))'));
 assert.ok(system.includes('const staleBefore = now - 8000'));
 assert.ok(system.includes('const overBudget = Math.max(0, allKeys.length - 384)'));
 assert.ok(system.includes('Camera reversals are common during planetary inspection'));
 assert.ok(runtime.includes('this.pages.pin(pageKey)'));
 assert.ok(runtime.includes('getPageLayer(tileKey: string)'));
 assert.ok(cache.includes('All WebGPU surface page layers are pinned by visible tiles.'));
});


test('geodesic topology reconciliation enforces a per-transition tile budget including balancing',()=>{
 const runtime=new GeodesicSurfaceRuntime('transition-budget',{maxTiles:128,stitchResolution:8});
 const roots=baseGeoTiles();
 assert.doesNotThrow(()=>runtime.reconcile(roots,new Set(roots.map(tile=>tile.id.key)),20));
 const root=roots[0],refined=[...roots.filter(tile=>tile.id.key!==root.id.key),...childrenOf(root)];
 assert.throws(()=>runtime.reconcile(refined,new Set(refined.map(tile=>tile.id.key)),20),/configured tile budget/);
 assert.doesNotThrow(()=>runtime.reconcile(refined,new Set(refined.map(tile=>tile.id.key)),128));
});

test('geodesic topology accepts a temporary reconciliation budget without changing its persistent planet limit',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/geodesic/geodesic-surface-runtime.ts',import.meta.url),'utf8');
 assert.ok(source.includes('maxTiles=this.options.maxTiles'));
 assert.ok(source.includes('balanceGeodesicTiles([...next.values()],{maxDepth:this.options.maxDepth,maxTiles})'));
});


test('WebGPU geodesic LOD performs a real pixel alpha crossfade after every target tile is ready',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [renderer,system]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(renderer.includes('crossfadePipeline'));
 assert.ok(renderer.includes("srcFactor: 'src-alpha'"));
 assert.ok(renderer.includes("dstFactor: 'one-minus-src-alpha'"));
 assert.ok(renderer.includes('transitionAlpha ?? 1'));
 assert.ok(renderer.includes('clamp(u.lightDirection.w, 0.0, 1.0)'));
 assert.ok(system.includes('const LOD_CROSSFADE_MS = 420'));
 assert.ok(system.includes('transition.blendStartedAt === null'));
 assert.ok(system.includes('transitionAlpha: blend'));
 assert.ok(system.includes('forceMorph: true'));
 assert.ok(system.includes('this.drawTileStates(pass, sourceItems'));
 assert.ok(system.indexOf('this.drawTileStates(pass, sourceItems')<system.indexOf('transitionAlpha: blend'));
 assert.ok(system.includes('if (!targetReady) {'));
 assert.ok(system.includes("transitionRole: 'depth'"));
 assert.ok(system.includes('if (blend >= 1)'));
});


test('reconciliation keeps balance-only leaves out of the visible draw set',()=>{
 const roots=baseGeoTiles(),root=roots[0],adjacent=roots[ICOSAHEDRON_ADJACENCY[0].edges[0].face];
 const adjacentChildren=childrenOf(adjacent);
 const touching=findTileNeighbors([root,...adjacentChildren]).links.find(link=>link.tile.id.key===root.id.key)!.neighbor;
 const uneven=[...roots.filter(tile=>tile.id.key!==adjacent.id.key),...adjacentChildren.filter(tile=>tile.id.key!==touching.id.key),...childrenOf(touching)];
 const runtime=new GeodesicSurfaceRuntime('visible-cover',{maxDepth:8,maxTiles:2048,stitchResolution:8});
 runtime.reconcile(uneven,new Set([root.id.key]),2048);
 const states=runtime.getTileStates();
 const visible=states.filter(state=>state.visible);
 assert.ok(states.length>uneven.length,'balancing should refine coarse neighbors');
 assert.ok(visible.length>0,'visible root must remain covered by balanced descendants');
 assert.ok(visible.every(state=>state.tile.id.face===root.id.face),'balance-only leaves from other faces must not be rendered');
 assert.ok(visible.length<states.length,'topology-only leaves must not enter the GPU draw set');
});

test('reconciliation defaults to showing the requested cover when no visibility set is supplied',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('default-visible',{maxTiles:128,stitchResolution:8});
 runtime.reconcile(roots);
 assert.equal(runtime.getTileStates().filter(state=>state.visible).length,20);
});


test('tile frustum culling includes diagonal screen corners and rejects separated caps',()=>{
 const direction=(horizontal:number,elevation:number):Vec3=>{
  const x=Math.sin(horizontal)*Math.cos(elevation),y=Math.sin(elevation),z=-Math.cos(horizontal)*Math.cos(elevation);
  return[x,y,z];
 };
 const inside=direction(40*Math.PI/180,25*Math.PI/180);
 const outside=direction(52*Math.PI/180,36*Math.PI/180);
 assert.equal(isAngularCapPotentiallyVisibleInFrustum(inside,.01,[0,0,-1],Math.PI/3,1600,900),true);
 assert.equal(isAngularCapPotentiallyVisibleInFrustum(outside,.01,[0,0,-1],Math.PI/3,1600,900),false);
});


test('unchanged geodesic cover skips repeated balance and neighbor-topology rebuilds',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('stable-cover',{maxTiles:128,stitchResolution:8});
 runtime.reconcile(roots);
 const version=runtime.version,fullRebuilds=runtime.topologyStats.fullRebuilds;
 runtime.reconcile([...roots],new Set(roots.map(tile=>tile.id.key)));
 assert.equal(runtime.version,version);
 assert.equal(runtime.topologyStats.fullRebuilds,fullRebuilds);
 runtime.reconcile([...roots],new Set([roots[0].id.key]));
 assert.equal(runtime.version,version,'visibility-only changes must not rebuild topology');
 assert.equal(runtime.getTileStates().filter(state=>state.visible).length,1);
 const refined=[...roots.slice(1),...childrenOf(roots[0])];
 runtime.reconcile(refined,new Set(refined.map(tile=>tile.id.key)));
 assert.ok(runtime.version>version,'a changed desired cover must rebuild topology');
});


test('Io sulfur-rich volcanic geology stays deterministic with broad material provinces',()=>{
 const ioProfile:SurfaceProfile={...profile,bodyId:'io',kind:'volcanic',temperatureK:130,pressurePa:0,
  waterFraction:0,iceFraction:0,ironFraction:.25,silicateFraction:.55,volatileFraction:.08,sulfurFraction:.42,
  tectonicActivity:.25,volcanicActivity:1,erosion:.02,age:.05,algorithmVersion:7};
 const ioRequest=request({planetId:'io',seed:ioProfile.seed,profile:ioProfile,resolution:32});
 const first=generateSurfaceTile(ioRequest),second=generateSurfaceTile(ioRequest);
 assert.deepEqual(first.albedo,second.albedo);
 assert.deepEqual(first.materialId,second.materialId);
 assert.deepEqual(first.height,second.height);
 
});

test('surface generator exposes its true physical relief envelope for coverage ordering',()=>{
 const earth=surfaceHeightEnvelope(profile);
 assert.deepEqual(earth,{minHeightM:-11000,maxHeightM:9000});
 const phobos=surfaceHeightEnvelope({...profile,bodyId:'phobos',meanRadiusM:11266});
 assert.ok(phobos.minHeightM<0&&phobos.maxHeightM>0);
 assert.ok(Math.abs(phobos.minHeightM)<=11266*.08);
 assert.ok(Math.abs(phobos.maxHeightM)<=11266*.08);
});


test('surface page edge samples match across all icosahedron root-face seams',()=>{
 const roots=baseGeoTiles(),links=findTileNeighbors(roots).links,resolution=33;
 const edgeSample=(tile:typeof roots[number],edge:number,index:number)=>edge===0
  ?surfacePageSampleDirection(tile,index,0,resolution)
  :edge===1?surfacePageSampleDirection(tile,resolution-1,index,resolution)
  :surfacePageSampleDirection(tile,0,resolution-1-index,resolution);
 const distance=(a:Vec3,b:Vec3)=>Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
 let checked=0;
 for(const link of links){
  if(link.tile.id.key>link.neighbor.id.key)continue;
  for(let index=0;index<resolution;index++){
   const otherIndex=link.tile.triangle[['a','b','c'][link.edge] as 'a'|'b'|'c']===link.neighbor.triangle[['a','b','c'][(link.neighborEdge+1)%3] as 'a'|'b'|'c']?resolution-1-index:index;
   const a=edgeSample(link.tile,link.edge,index),b=edgeSample(link.neighbor,link.neighborEdge,otherIndex);
   assert.ok(distance(a,b)<1e-6,'root seam '+link.tile.id.key+'/'+link.edge+' ↔ '+link.neighbor.id.key+'/'+link.neighborEdge+' at '+index);
   checked++;
  }
 }
 assert.equal(checked,30*resolution);
});

test('stitched child boundary vertices coincide with parent boundary vertices',()=>{
 const root=baseGeoTiles()[0],children=childrenOf(root),resolution=16;
 const parentMesh=buildGeodesicTileMesh(root,resolution,1);
 const childMeshes=children.map(child=>buildGeodesicTileMesh(child,resolution,1));
 const direction=(mesh:ReturnType<typeof buildGeodesicTileMesh>,row:number,column:number):Vec3=>{
  const offset=triangleGridVertexIndex(resolution,row,column)*3;
  return[mesh.directions[offset],mesh.directions[offset+1],mesh.directions[offset+2]];
 };
 const close=(a:Vec3,b:Vec3,label:string)=>{
  const error=Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
  assert.ok(error<1e-6,label+' direction mismatch '+error);
 };
 for(let k=0;k<=resolution/2;k++){
  // Parent edge AB: child 0 covers A→AB, child 1 covers AB→B.
  close(direction(parentMesh,0,k),direction(childMeshes[0],0,2*k),'AB first half '+k);
  close(direction(parentMesh,0,resolution/2+k),direction(childMeshes[1],0,2*k),'AB second half '+k);
  // Parent edge BC: child 1 covers B→BC, child 2 covers BC→C.
  close(direction(parentMesh,k,resolution-k),direction(childMeshes[1],2*k,resolution-2*k),'BC first half '+k);
  close(direction(parentMesh,resolution/2+k,resolution-(resolution/2+k)),direction(childMeshes[2],2*k,resolution-2*k),'BC second half '+k);
  // Parent edge CA: child 2 covers C→CA, child 0 covers CA→A.
  close(direction(parentMesh,resolution-k,0),direction(childMeshes[2],resolution-2*k,0),'CA first half '+k);
  close(direction(parentMesh,resolution/2-k,0),direction(childMeshes[0],resolution-2*k,0),'CA second half '+k);
 }
});



test('XYZ terrain lighting follows displaced geometry and samples the upper crust densely', async () => {
 const renderer = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts', import.meta.url), 'utf8');
 assert.ok(renderer.includes('f32(sampleIndex) * 0.5'),
  'the geological material column must sample at half-voxel intervals through the upper crust');
 assert.ok(renderer.includes('mix(geometricNormal, mapNormal, 0.28 * clamp(u.params.w, 0.0, 1.0))'),
  'displaced XYZ geometry must dominate macro lighting while map normals remain fine detail');
 assert.ok(renderer.includes('cross(dpdx(input.worldPosition), dpdy(input.worldPosition))'),
  'lighting normals must be reconstructed from the actually displaced triangle surface');
});
