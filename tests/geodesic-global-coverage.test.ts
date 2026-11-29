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

test('geodesic LOD retains a bounded amount of previously refined detail on the far side', () => {
  const radius=6_371_000,roots=baseGeoTiles();
  const frontRoot=roots.reduce((best,tile)=>{
   const z=(tile.triangle.a[2]+tile.triangle.b[2]+tile.triangle.c[2])/3;
   const bestZ=(best.triangle.a[2]+best.triangle.b[2]+best.triangle.c[2])/3;
   return z>bestZ?tile:best;
  },roots[0]);
  const selection=selectGeodesicLod({
   positionM:[0,0,-radius*3],forward:[0,0,1],
   verticalFovRadians:Math.PI/3,viewportWidthPx:1600,viewportHeightPx:900
  },{
   planetRadiusM:radius,targetErrorPx:1000,maxDepth:10,maxTiles:256,
   previousSplitKeys:new Set([frontRoot.id.key])
  });
  const retained=selection.tiles.filter(tile=>tile.id.face===frontRoot.id.face);
  assert.equal(retained.length,4,'the old split must remain as four child faces after the camera turns away');
  assert.ok(retained.every(tile=>tile.id.level===1));
  assert.ok(selection.tiles.length<=256,'retained back-side detail must respect the global page budget');
  assert.equal(new Set(selection.tiles.map(tile=>tile.id.face)).size,20);
});
