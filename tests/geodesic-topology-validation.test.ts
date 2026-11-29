import test from 'node:test';
import assert from 'node:assert/strict';
import { baseGeoTiles, childrenOf } from '../src/rendering/geodesic/icosphere.ts';
import { auditGeodesicTopology, findTileNeighbors } from '../src/rendering/geodesic/tile-neighbors.ts';
import { balanceGeodesicTiles } from '../src/rendering/geodesic/quadtree-balancer.ts';
import { selectGeodesicLod } from '../src/rendering/geodesic/quadtree-selector.ts';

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
