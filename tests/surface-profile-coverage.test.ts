import test from 'node:test';
import assert from 'node:assert/strict';
import { SURFACE_PROFILE_BODY_IDS, createGeologicalProfile } from '../src/rendering/geodesic/surface-profile.ts';
import { generateSurfaceTile } from '../src/rendering/geodesic/surface-tile.ts';
import { tileId } from '../src/rendering/geodesic/icosphere.ts';

test('every explicit planetary and natural-satellite profile generates finite global surface channels',()=>{
 assert.ok(SURFACE_PROFILE_BODY_IDS.length>=40,'the audit must cover the complete explicit profile catalog');
 for(const id of SURFACE_PROFILE_BODY_IDS){
  const profile=createGeologicalProfile({id,massKg:5.9e24,meanRadiusM:6.3e6,surfaceSeed:0x5eed} as never);
  const tile=generateSurfaceTile({planetId:id,seed:profile.seed,tile:tileId(0),resolution:8,gutter:1,profile});
  const count=100;
  assert.equal(tile.albedo.length,count*4,id+' albedo dimensions');
  assert.equal(tile.normal.length,count*3,id+' normal dimensions');
  assert.equal(tile.height.length,count,id+' height dimensions');
  assert.equal(tile.roughness.length,count,id+' roughness dimensions');
  assert.equal(tile.materialId.length,count,id+' material dimensions');
  for(const [name,values] of Object.entries({albedo:tile.albedo,normal:tile.normal,height:tile.height,roughness:tile.roughness,materialId:tile.materialId})){
   assert.ok(values.every(Number.isFinite),id+' has non-finite '+name);
  }
  assert.ok(tile.height.every(value=>Math.abs(value)<=Math.max(50000,profile.meanRadiusM*.01)),id+' height exceeds conservative safety envelope');
  assert.ok(tile.materialId.every(value=>value<=24),id+' uses an unknown material id');
 }
});
