import test from 'node:test';
import assert from 'node:assert/strict';
import { selectGeodesicLod } from '../src/rendering/geodesic/quadtree-selector.ts';

const radius=6_371_000;
const cameraBase={forward:[0,0,-1] as const,verticalFovRadians:Math.PI/3,viewportWidthPx:1670,viewportHeightPx:944};

test('resolved planetary surfaces keep exactly 560 globally distributed geodesic tiles',()=>{
 const first=selectGeodesicLod({...cameraBase,positionM:[0,0,radius*1.15]},{planetRadiusM:radius,targetErrorPx:2,maxDepth:10,maxTiles:560,minTiles:560});
 const orbit=selectGeodesicLod({...cameraBase,positionM:[radius*1.15,0,0],forward:[-1,0,0]},{planetRadiusM:radius,targetErrorPx:2,maxDepth:10,maxTiles:560,minTiles:560});
 assert.equal(first.tiles.length,560);
 assert.equal(orbit.tiles.length,560);
 assert.deepEqual(orbit.tiles.map(tile=>tile.id.key).sort(),first.tiles.map(tile=>tile.id.key).sort());
 assert.equal(new Set(first.tiles.map(tile=>tile.id.face)).size,20);
 assert.equal(first.stats.leaves,560);
});

test('maximum-distance view retains only the twenty canonical root faces',()=>{
 const selection=selectGeodesicLod({...cameraBase,positionM:[0,0,radius*100]},{planetRadiusM:radius,targetErrorPx:2,maxDepth:10,maxTiles:560,minTiles:20});
 assert.equal(selection.tiles.length,20);
 assert.equal(new Set(selection.tiles.map(tile=>tile.id.face)).size,20);
});
