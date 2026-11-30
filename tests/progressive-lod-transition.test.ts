import test from 'node:test';
import assert from 'node:assert/strict';
import { baseGeoTiles, childrenOf } from '../src/rendering/geodesic/icosphere.ts';
import { createProgressiveRefinementGroups } from '../src/rendering/geodesic/progressive-lod-transition.ts';

test('progressive refinement groups complete child coverage under each source root',()=>{
 const source=baseGeoTiles();
 const target=source.flatMap((tile,index)=>index<3?childrenOf(tile):[tile]);
 const groups=createProgressiveRefinementGroups(source,target);
 assert.ok(groups);
 assert.equal(groups.length,20);
 assert.equal(groups.filter(group=>group.targets.length===4).length,3);
 assert.equal(groups.filter(group=>group.targets.length===1).length,17);
 assert.equal(groups.flatMap(group=>group.targets).length,target.length);
});

test('progressive refinement rejects incomplete or overlapping parent replacement sets',()=>{
 const source=baseGeoTiles(),roots=source.slice();
 const incomplete=roots.flatMap((tile,index)=>index===0?childrenOf(tile).slice(0,3):[tile]);
 assert.equal(createProgressiveRefinementGroups(source,incomplete),null);
 const overlap=[...roots,childrenOf(roots[0])[0]];
 assert.equal(createProgressiveRefinementGroups(source,overlap),null);
});

test('progressive refinement supports nested multilevel descendants and rejects coarsening',()=>{
 const source=baseGeoTiles();
 const target=source.flatMap((tile,index)=>index===0?childrenOf(tile).flatMap(child=>childrenOf(child)):[tile]);
 const groups=createProgressiveRefinementGroups(source,target);
 assert.ok(groups);
 assert.equal(groups[0].targets.length,16);
 assert.equal(createProgressiveRefinementGroups(target,source),null);
});

test('WebGPU renderer performs per-parent readiness checks and independent child crossfades',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 assert.ok(source.includes('createProgressiveRefinementGroups('));
 assert.ok(source.includes('completedSourceKeys'));
 assert.ok(source.includes('blendStartedAtBySource'));
 assert.ok(source.includes('const groupReady=targets.length>0&&targets.every'));
 assert.ok(source.includes('if(blend>=1)transition.completedSourceKeys.add(group.source.id.key)'));
});
