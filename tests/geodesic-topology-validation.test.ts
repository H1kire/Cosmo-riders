import test from 'node:test';
import assert from 'node:assert/strict';
import { baseGeoTiles, childrenOf } from '../src/rendering/geodesic/icosphere.ts';
import { auditGeodesicTopology, findTileNeighbors } from '../src/rendering/geodesic/tile-neighbors.ts';
import { balanceGeodesicTiles } from '../src/rendering/geodesic/quadtree-balancer.ts';
import { selectGeodesicLod } from '../src/rendering/geodesic/quadtree-selector.ts';
import { GeodesicSurfaceRuntime } from '../src/rendering/geodesic/geodesic-surface-runtime.ts';
import { buildGeodesicTileMesh } from '../src/rendering/geodesic/tile-mesh.ts';
import { triangleGridVertexIndex } from '../src/rendering/geodesic/tile-stitching.ts';

test('topology audit accepts the complete twenty-face root icosphere',()=>{
 const roots=baseGeoTiles(),neighbors=findTileNeighbors(roots),audit=auditGeodesicTopology(roots,neighbors);
 assert.equal(neighbors.links.length,60);
 assert.equal(audit.valid,true,JSON.stringify(audit));
 assert.equal(audit.tileCount,20);
 assert.equal(audit.uncoveredEdges,0);
 assert.equal(audit.overcoveredEdges,0);
 assert.equal(audit.balanceViolations,0);
 assert.equal(audit.missingFaces.length,0);
});

test('topology audit detects a missing leaf instead of trusting the root-face count',()=>{
 const roots=baseGeoTiles(),missingRoot=roots[0],children=childrenOf(missingRoot);
 const incomplete=[...roots.slice(1),...children.slice(1)];
 const audit=auditGeodesicTopology(incomplete);
 assert.equal(audit.valid,false);
 assert.ok(audit.missingFaces.includes(0));
 assert.ok(audit.faceCoverageError>0);
 assert.ok(audit.uncoveredEdges>0);
});

test('balanced LOD selections preserve complete face and shared-edge coverage from multiple camera directions',()=>{
 const radius=6_371_000;
 const cameras=[
  {positionM:[0,0,radius*1.2] as const,forward:[0,0,-1] as const},
  {positionM:[radius*1.4,0,0] as const,forward:[-1,0,0] as const},
  {positionM:[0,radius*1.3,0] as const,forward:[0,-1,0] as const},
  {positionM:[-radius*1.1,radius*.2,radius*.8] as const,forward:[1,-.1,-.7] as const}
 ];
 for(const camera of cameras){
  const selection=selectGeodesicLod({...camera,verticalFovRadians:Math.PI/3,viewportWidthPx:1670,viewportHeightPx:944},{
   planetRadiusM:radius,targetErrorPx:2,maxDepth:8,maxTiles:1024
  });
  const balanced=balanceGeodesicTiles(selection.tiles,{maxDepth:8,maxTiles:2048});
  assert.equal(balanced.violations,0);
  const audit=auditGeodesicTopology(balanced.tiles);
  assert.equal(audit.valid,true,JSON.stringify(audit));
  assert.equal(audit.uncoveredEdges,0);
  assert.equal(audit.overcoveredEdges,0);
  assert.equal(audit.missingFaces.length,0);
 }
});


test('runtime split is atomic when the 2:1 balancing refinement exceeds its tile budget',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('atomic-split',{maxDepth:8,maxTiles:26});
 assert.equal(runtime.split(roots[0].id.key),true);
 const before=runtime.activeTiles.map(tile=>tile.id.key).sort();
 const version=runtime.version;
 const links=findTileNeighbors(runtime.activeTiles).links;
 const boundaryChild=links.find(link=>link.tile.id.level===1&&link.neighbor.id.level===0)?.tile;
 assert.ok(boundaryChild,'the first split must expose a level-one leaf next to a coarse root');
 assert.equal(runtime.split(boundaryChild.id.key),false,'the second split needs an additional balancing split beyond the 26-tile budget');
 assert.deepEqual(runtime.activeTiles.map(tile=>tile.id.key).sort(),before,'failed split must preserve the exact active leaf cover');
 assert.equal(runtime.version,version,'failed split must not publish a new topology version');
 assert.equal(runtime.topologyAudit?.valid,true,'the previously committed topology must remain valid');
});
test('runtime merge commits a complete parent only after validating the candidate topology',()=>{
 const root=baseGeoTiles()[0],runtime=new GeodesicSurfaceRuntime('atomic-merge',{maxDepth:8,maxTiles:64});
 assert.equal(runtime.split(root.id.key),true);
 const splitVersion=runtime.version;
 assert.equal(runtime.activeTiles.length,23);
 assert.equal(runtime.merge(root.id.key),true);
 assert.equal(runtime.activeTiles.length,20);
 assert.equal(runtime.activeTiles.some(tile=>tile.id.key===root.id.key),true);
 assert.equal(runtime.version,splitVersion+1);
 assert.equal(runtime.topologyAudit?.valid,true);
 assert.equal(runtime.topologyAudit?.uncoveredEdges,0);
 assert.equal(runtime.topologyAudit?.overcoveredEdges,0);
});

test('runtime split and merge preserve configured visibility across LOD transitions',()=>{
 const root=baseGeoTiles()[0],runtime=new GeodesicSurfaceRuntime('visibility-transitions',{maxDepth:8,maxTiles:64});
 runtime.setVisible(new Set([root.id.key]));
 assert.equal(runtime.split(root.id.key),true);
 const children=childrenOf(root);
 const visibleAfterSplit=runtime.getTileStates().filter(state=>state.tile.id.level===1);
 assert.equal(visibleAfterSplit.length,4);
 assert.ok(visibleAfterSplit.every(state=>state.visible),'all children inherit the visible parent');
 assert.equal(runtime.merge(root.id.key),true);
 const parentState=runtime.getTileStates().find(state=>state.tile.id.key===root.id.key);
 assert.equal(parentState?.visible,true,'merged parent remains visible when its children were visible');

 const hidden=new GeodesicSurfaceRuntime('hidden-visibility-transitions',{maxDepth:8,maxTiles:64});
 hidden.setVisible(new Set());
 assert.equal(hidden.split(root.id.key),true);
 assert.ok(hidden.getTileStates().filter(state=>state.tile.id.level===1).every(state=>!state.visible));
 assert.equal(hidden.merge(root.id.key),true);
 assert.equal(hidden.getTileStates().find(state=>state.tile.id.key===root.id.key)?.visible,false);
});

test('runtime preserves tile priorities across split, merge and reconcile',()=>{
 const root=baseGeoTiles()[0],runtime=new GeodesicSurfaceRuntime('priority-lifecycle',{maxDepth:8,maxTiles:128});
 runtime.setPriority(root.id.key,4);
 assert.equal(runtime.split(root.id.key),true);
 const children=childrenOf(root);
 for(const child of children)assert.equal(runtime.getTileStates().find(state=>state.tile.id.key===child.id.key)?.priority,4,'split descendants inherit parent priority');
 runtime.setPriority(children[0].id.key,12);
 assert.equal(runtime.merge(root.id.key),true);
 assert.equal(runtime.getTileStates().find(state=>state.tile.id.key===root.id.key)?.priority,12,'merged parent inherits the highest child priority');
 const roots=baseGeoTiles();
 runtime.reconcile(roots,new Set(roots.map(tile=>tile.id.key)));
 assert.equal(runtime.getTileStates().find(state=>state.tile.id.key===root.id.key)?.priority,12,'reconcile preserves priority when descendants collapse into a parent');
 const refined=[...roots.filter(tile=>tile.id.key!==root.id.key),...children];
 runtime.reconcile(refined,new Set(refined.map(tile=>tile.id.key)));
 const states=runtime.getTileStates();
 for(const child of children)assert.equal(states.find(state=>state.tile.id.key===child.id.key)?.priority,12,'reconcile descendants inherit parent priority');
 assert.equal(states.length,23,'priority migration must not retain stale inactive keys');
});

test('runtime transfers priorities to leaves created by cross-face balancing refinement',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('priority-cross-face-balance',{maxDepth:8,maxTiles:256});
 for(const root of roots)runtime.setPriority(root.id.key,100+root.id.face);
 assert.equal(runtime.split(roots[0].id.key),true);
 const boundaryLink=findTileNeighbors(runtime.activeTiles).links.find(link=>link.tile.id.face===roots[0].id.face&&link.tile.id.level===1&&link.neighbor.id.level===0);
 assert.ok(boundaryLink,'the first refinement must expose a child beside a coarse neighboring face');
 assert.equal(runtime.split(boundaryLink.tile.id.key),true,'the nested split must trigger balancing on adjacent root faces');
 const states=runtime.getTileStates();
 const balancedLeaves=states.filter(state=>state.tile.id.face!==roots[0].id.face&&state.tile.id.level===1);
 assert.ok(balancedLeaves.length>0,'balancing must refine at least one neighboring root face');
 for(const state of balancedLeaves){
  assert.equal(state.priority,100+state.tile.id.face,'balancing descendants inherit the priority of their former root leaf');
 }
 assert.equal(runtime.topologyAudit?.valid,true,'cross-face priority migration must preserve valid topology');
 assert.equal(runtime.topologyAudit?.balanceViolations,0);
});

test('runtime priorities remain stable through repeated split-merge LOD cycles',()=>{
 const root=baseGeoTiles()[0],roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('priority-repeated-lod',{maxDepth:8,maxTiles:256});
 for(const tile of roots)runtime.setPriority(tile.id.key,10+tile.id.face);
 for(let cycle=0;cycle<12;cycle++){
  const rootPriority=100+cycle*10;
  runtime.setPriority(root.id.key,rootPriority);
  assert.equal(runtime.split(root.id.key),true,'split cycle '+cycle);
  const children=childrenOf(root),afterSplit=runtime.getTileStates();
  for(const child of children){
   assert.equal(afterSplit.find(state=>state.tile.id.key===child.id.key)?.priority,rootPriority,'children inherit the current parent priority in cycle '+cycle);
  }
  const promotedPriority=rootPriority+cycle+1;
  runtime.setPriority(children[cycle%4].id.key,promotedPriority);
  assert.equal(runtime.merge(root.id.key),true,'merge cycle '+cycle);
  const afterMerge=runtime.getTileStates();
  assert.equal(afterMerge.length,20,'merge must not leave stale active leaves in cycle '+cycle);
  assert.equal(afterMerge.find(state=>state.tile.id.key===root.id.key)?.priority,promotedPriority,'parent receives the highest child priority in cycle '+cycle);
  for(const otherRoot of roots.slice(1)){
   assert.equal(afterMerge.find(state=>state.tile.id.key===otherRoot.id.key)?.priority,10+otherRoot.id.face,'unmodified root priorities remain stable in cycle '+cycle);
  }
  assert.equal(runtime.topologyAudit?.valid,true,'topology remains valid in cycle '+cycle);
 }
});

test('runtime repeated split-merge cycles preserve full topology and visible descendants',()=>{
 const root=baseGeoTiles()[0],runtime=new GeodesicSurfaceRuntime('repeated-lod-cycles',{maxDepth:8,maxTiles:128});
 runtime.setVisible(new Set([root.id.key]));
 const assertValid=(stage:string)=>{
  const audit=runtime.topologyAudit;
  assert.equal(audit?.valid,true,stage+': '+JSON.stringify(audit));
  assert.equal(audit?.uncoveredEdges,0,stage+': uncovered edges');
  assert.equal(audit?.overcoveredEdges,0,stage+': overcovered edges');
  assert.equal(audit?.balanceViolations,0,stage+': balance violations');
  assert.equal(runtime.activeTiles.length,audit?.tileCount,stage+': tile count');
  const states=runtime.getTileStates();
  assert.ok(states.filter(state=>state.tile.id.face===root.id.face).every(state=>state.visible),stage+': descendants of the visible root face must remain visible');
  assert.ok(states.filter(state=>state.tile.id.face!==root.id.face).every(state=>!state.visible),stage+': balance-only leaves on other root faces must remain hidden');
 };
 for(let cycle=0;cycle<3;cycle++){
  assert.equal(runtime.split(root.id.key),true,'root split '+cycle);
  assertValid('root split '+cycle);
  const child=childrenOf(root)[cycle%4];
  assert.equal(runtime.split(child.id.key),true,'nested split '+cycle);
  assertValid('nested split '+cycle);
  const grandchildren=childrenOf(child);
  assert.ok(runtime.getTileStates().filter(state=>grandchildren.some(tile=>tile.id.key===state.tile.id.key)).every(state=>state.visible),'grandchildren inherit visibility');
  assert.equal(runtime.merge(child.id.key),true,'nested merge '+cycle);
  assertValid('nested merge '+cycle);
  assert.equal(runtime.merge(root.id.key),true,'root merge '+cycle);
  assertValid('root merge '+cycle);
 }
});

test('runtime stitch masks follow the local edge on both sides of cross-face 2:1 boundaries',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('cross-face-stitch-mask',{maxDepth:8,maxTiles:256});
 assert.equal(runtime.split(roots[0].id.key),true);
 const firstBoundary=findTileNeighbors(runtime.activeTiles).links.find(link=>
  link.tile.id.face===roots[0].id.face&&link.tile.id.level===1&&link.neighbor.id.level===0
 );
 assert.ok(firstBoundary,'root refinement must create a cross-face coarse/fine boundary');
 assert.equal(runtime.split(firstBoundary.tile.id.key),true,'nested refinement must balance the neighboring root face');
 const states=runtime.getTileStates(),stateByKey=new Map(states.map(state=>[state.tile.id.key,state]));
 const links=runtime.neighborMap.links;
 let checkedMixedLevelEdges=0;
 for(const state of states){
  let expectedMask=0;
  for(const link of runtime.neighborMap.byTile.get(state.tile.id.key)??[]){
   const neighborState=stateByKey.get(link.neighbor.id.key);
   assert.ok(neighborState,'every edge neighbor must be an active leaf');
   const difference=state.tile.id.level-neighborState.tile.id.level;
   assert.ok(Math.abs(difference)<=1,'stitching must never bridge an unbalanced LOD edge');
   if(difference>0){
    expectedMask|=1<<link.edge;
    checkedMixedLevelEdges++;
   }
  }
  assert.equal(state.stitchMask,expectedMask,'stitch mask must use the fine tile local edge index for '+state.tile.id.key);
 }
 assert.ok(checkedMixedLevelEdges>0,'scenario must exercise fine edges along a neighboring coarser face');
 assert.equal(runtime.topologyAudit?.valid,true,'stitched topology must retain complete sphere coverage');
 assert.equal(runtime.topologyAudit?.uncoveredEdges,0);
 assert.equal(runtime.topologyAudit?.overcoveredEdges,0);
});


test('cross-face 2:1 stitched mesh edges reuse the exact coarse-neighbor vertex directions',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('cross-face-mesh-continuity',{maxDepth:8,maxTiles:256});
 assert.equal(runtime.split(roots[0].id.key),true);
 const firstBoundary=findTileNeighbors(runtime.activeTiles).links.find(link=>
  link.tile.id.face===roots[0].id.face&&link.tile.id.level===1&&link.neighbor.id.level===0
 );
 assert.ok(firstBoundary,'root split must create a cross-face coarse/fine edge');
 assert.equal(runtime.split(firstBoundary.tile.id.key),true,'nested split must create a balanced cross-face 2:1 boundary');
 const states=runtime.getTileStates(),stateByKey=new Map(states.map(state=>[state.tile.id.key,state]));
 const resolution=16,radiusM=6_371_000;
 const edgeVertex=(edge:0|1|2,step:number):number=>{
  if(edge===0)return triangleGridVertexIndex(resolution,0,step);
  if(edge===1)return triangleGridVertexIndex(resolution,step,resolution-step);
  return triangleGridVertexIndex(resolution,resolution-step,0);
 };
 const direction=(mesh:ReturnType<typeof buildGeodesicTileMesh>,index:number):readonly [number,number,number]=>{
  const offset=index*3;return[mesh.directions[offset],mesh.directions[offset+1],mesh.directions[offset+2]];
 };
 let checked=0;
 for(const state of states){
  for(const link of runtime.neighborMap.byTile.get(state.tile.id.key)??[]){
   const neighbor=stateByKey.get(link.neighbor.id.key);
   assert.ok(neighbor,'cross-face neighbor must be an active leaf');
   if(state.tile.id.level-neighbor.tile.id.level!==1)continue;
   assert.notEqual(state.stitchMask&(1<<link.edge),0,'fine edge must carry its local stitch bit');
   const fineMesh=buildGeodesicTileMesh(state.tile,resolution,radiusM,state.stitchMask);
   const coarseMesh=buildGeodesicTileMesh(neighbor.tile,resolution,radiusM,neighbor.stitchMask);
   const coarseEdge=Array.from({length:resolution+1},(_,step)=>direction(coarseMesh,edgeVertex(link.neighborEdge,step)));
   for(let step=0;step<=resolution;step+=2){
    const fineDirection=direction(fineMesh,edgeVertex(link.edge,step));
    const nearest=Math.min(...coarseEdge.map(candidate=>Math.hypot(
     fineDirection[0]-candidate[0],fineDirection[1]-candidate[1],fineDirection[2]-candidate[2]
    )));
    assert.ok(nearest<1e-6,'stitched fine edge vertex must coincide with a coarse edge vertex; error='+nearest);
   }
   const boundarySegments=(mesh:ReturnType<typeof buildGeodesicTileMesh>,edge:0|1|2)=>{
    const usage=new Map<string,{a:number;b:number;count:number}>();
    for(let offset=0;offset<mesh.indices.length;offset+=3){
     const triangle=[mesh.indices[offset],mesh.indices[offset+1],mesh.indices[offset+2]];
     for(let side=0;side<3;side++){
      const a=triangle[side],b=triangle[(side+1)%3],key=a<b?a+':'+b:b+':'+a;
      const previous=usage.get(key);
      if(previous)previous.count++;
      else usage.set(key,{a,b,count:1});
     }
    }
    const onEdge=(index:number)=>{
     let found:readonly [number,number]|undefined;
     for(let r=0;r<=resolution&&!found;r++)for(let c=0;c<=resolution-r;c++){
      if(triangleGridVertexIndex(resolution,r,c)===index){found=[r,c];break;}
     }
     if(!found)return false;
     const [r,c]=found;
     return edge===0?r===0:edge===1?r+c===resolution:c===0;
    };
    return [...usage.values()].filter(segment=>segment.count===1&&onEdge(segment.a)&&onEdge(segment.b))
     .map(segment=>[direction(mesh,segment.a),direction(mesh,segment.b)] as const);
   };
   const fineSegments=boundarySegments(fineMesh,link.edge),coarseSegments=boundarySegments(coarseMesh,link.neighborEdge);
   assert.equal(fineSegments.length,resolution/2,'fine stitched edge must contain half as many boundary segments');
   assert.equal(coarseSegments.length,resolution,'coarse edge must retain its regular boundary segments');
   const pointKey=(point:readonly number[])=>point.map(value=>Math.round(value*1e7)).join(':');
   const segmentKeys=(segments:readonly (readonly [readonly number[],readonly number[]])[])=>
    segments.map(([a,b])=>[pointKey(a),pointKey(b)].sort().join('|')).sort();
   const finePoints=new Set(fineSegments.flatMap(([a,b])=>[pointKey(a),pointKey(b)]));
   const matchingCoarseSegments=coarseSegments.filter(([a,b])=>finePoints.has(pointKey(a))&&finePoints.has(pointKey(b)));
   assert.equal(matchingCoarseSegments.length,fineSegments.length,'coarse boundary subset must cover the entire fine edge');
   assert.deepEqual(segmentKeys(fineSegments),segmentKeys(matchingCoarseSegments),
    'fine stitched boundary segments must exactly match the corresponding coarse-neighbor segments, regardless of reversed face orientation');
   checked++;
  }
 }
 assert.ok(checked>0,'test must exercise cross-face fine-to-coarse mesh boundaries');
 assert.equal(runtime.topologyAudit?.valid,true);
});
