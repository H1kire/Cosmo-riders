import test from 'node:test';
import assert from 'node:assert/strict';
import { ICOSAHEDRON_FACES, barycentricDirection, normalizeDirection } from '../src/rendering/geodesic/icosphere.ts';
import { locateGlobalSurfaceCoordinate, globalSurfaceChartForDirection } from '../src/rendering/geodesic/global-surface-atlas.ts';

test('the twenty-face atlas resolves every root-face interior and reconstructs its direction',()=>{
 for(let face=0;face<20;face++){
  const triangle=ICOSAHEDRON_FACES[face];
  const direction=barycentricDirection(triangle,1/3,1/3);
  const coordinate=locateGlobalSurfaceCoordinate(direction);
  assert.equal(coordinate.face,face);
  const reconstructed=barycentricDirection(ICOSAHEDRON_FACES[coordinate.face],coordinate.u,coordinate.v);
  assert.ok(Math.hypot(reconstructed[0]-direction[0],reconstructed[1]-direction[1],reconstructed[2]-direction[2])<1e-10);
 }
});

test('the atlas deterministically covers normalized directions across the full sphere',()=>{
 let seed=0x12345678;
 const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/0x100000000;};
 const seen=new Set<number>();
 for(let i=0;i<4000;i++){
  const y=random()*2-1,angle=random()*Math.PI*2,r=Math.sqrt(1-y*y);
  const direction=normalizeDirection([r*Math.cos(angle),y,r*Math.sin(angle)]);
  const first=locateGlobalSurfaceCoordinate(direction),second=locateGlobalSurfaceCoordinate(direction);
  assert.deepEqual(first,second);
  assert.ok(first.face>=0&&first.face<20);
  assert.ok(first.u>=-1e-9&&first.v>=-1e-9&&first.u+first.v<=1+1e-9);
  assert.equal(globalSurfaceChartForDirection(direction),first.face);
  seen.add(first.face);
 }
 assert.equal(seen.size,20,'all twenty atlas charts must receive spherical directions');
});

test('zero and non-finite directions are rejected instead of silently mapping to a chart',()=>{
 assert.throws(()=>locateGlobalSurfaceCoordinate([0,0,0]),/zero|non-finite/i);
 assert.throws(()=>locateGlobalSurfaceCoordinate([Number.NaN,0,1]),/zero|non-finite/i);
});

test('production Rust tile generation and direct WASM queries share one global directional field',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [surface,wasm,worker,wrapper]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/wasm.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile-worker.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/global-surface-sampler.ts',import.meta.url),'utf8')
 ]);
 assert.ok(surface.includes('fn sample_global_field('));
 assert.ok(surface.includes('let s=sample_global_field(d,p,&plate_set)'));
 assert.ok(surface.includes('let value=sample_global_field(d,p,&plate_set)'));
 assert.ok(wasm.includes('pub fn sample_global_surface('));
 assert.ok(wasm.includes('pub fn locate_geodesic_surface_chart('));
 assert.ok(worker.includes('generate_surface_tile('),'production pages must continue through the Rust/WASM worker generator');
 assert.ok(wrapper.includes('sample_global_surface('));
 assert.ok(wrapper.includes('locate_geodesic_surface_chart('));
});
