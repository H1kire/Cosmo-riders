import test from 'node:test';
import assert from 'node:assert/strict';
import { selectGeodesicLod } from '../src/rendering/geodesic/quadtree-selector.ts';
import { baseGeoTiles } from '../src/rendering/geodesic/icosphere.ts';

test('geodesic LOD keeps coarse coverage for all twenty icosahedron faces', () => {
  const radius = 6_371_000;
  const selection = selectGeodesicLod({
    positionM: [0, 0, radius * 3],
    forward: [0, 0, -1],
    verticalFovRadians: Math.PI / 3,
    viewportWidthPx: 1670,
    viewportHeightPx: 944
  }, {
    planetRadiusM: radius,
    targetErrorPx: 2,
    maxDepth: 10,
    maxTiles: 1024
  });

  const coveredFaces = new Set(selection.tiles.map(tile => tile.id.face));
  assert.equal(coveredFaces.size, 20, 'every icosahedron root face must retain a surface leaf');
  assert.ok(selection.tiles.length >= 20);
  assert.ok(selection.tiles.length <= 1024);
  assert.equal(new Set(selection.tiles.map(tile => tile.id.key)).size, selection.tiles.length);
  for (const root of baseGeoTiles()) {
    assert.ok(selection.tiles.some(tile => tile.id.face === root.id.face),
      'root face ' + root.id.face + ' must have coarse or detailed coverage');
  }
});

test('geodesic LOD preserves one complete full-sphere cover on every camera side', () => {
  const radius=6_371_000,roots=baseGeoTiles();
  const frontRoot=roots[0];
  const camera={verticalFovRadians:Math.PI/3,viewportWidthPx:1600,viewportHeightPx:900};
  const options={planetRadiusM:radius,targetErrorPx:2,maxDepth:10,maxTiles:256,previousSplitKeys:new Set([frontRoot.id.key])};
  const nearSide=selectGeodesicLod({...camera,positionM:[0,0,radius*3],forward:[0,0,-1]},options);
  const farSide=selectGeodesicLod({...camera,positionM:[0,0,-radius*3],forward:[0,0,1]},options);
  const keys=(tiles:typeof nearSide.tiles)=>tiles.map(tile=>tile.id.key).sort();
  assert.deepEqual(keys(farSide.tiles),keys(nearSide.tiles),'camera side must not alter the planetary tile cover');
  assert.equal(new Set(nearSide.tiles.map(tile=>tile.id.face)).size,20);
  assert.ok(nearSide.tiles.length<=256,'the fixed cover must respect the page budget');
  assert.equal(nearSide.stats.culledHorizon,0);
});
