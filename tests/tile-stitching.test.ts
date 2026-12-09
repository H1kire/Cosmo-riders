import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStitchIndexTemplate, triangleGridVertexIndex } from '../src/rendering/geodesic/tile-stitching.ts';

test('stitch templates preserve a manifold triangular disk and collapse only coarse-neighbor edge samples',()=>{
 const resolution=8;
 for(let mask=1;mask<=7;mask++){
  const indices=buildStitchIndexTemplate(resolution,mask);
  const coordinates=new Map<number,readonly [number,number]>();
  for(let row=0;row<=resolution;row++)for(let column=0;column<=resolution-row;column++){
   coordinates.set(triangleGridVertexIndex(resolution,row,column),[row,column]);
  }
  const removed=(row:number,column:number)=>
   ((mask&1)!==0&&row===0&&column%2===1)||
   ((mask&2)!==0&&row+column===resolution&&row%2===1)||
   ((mask&4)!==0&&column===0&&row%2===1);
  const expectedVertices=[...coordinates].filter(([,point])=>!removed(point[0],point[1]));
  const usedVertices=new Set<number>();
  const edgeUse=new Map<string,{a:number;b:number;count:number}>();
  for(let offset=0;offset<indices.length;offset+=3){
   const triangle=[indices[offset],indices[offset+1],indices[offset+2]];
   assert.equal(new Set(triangle).size,3,'triangles must not repeat a vertex');
   const [a,b,c]=triangle.map(index=>coordinates.get(index)!);
   const winding=(b[1]-a[1])*(c[0]-a[0])-(b[0]-a[0])*(c[1]-a[1]);
   assert.ok(winding>0,'every triangle must retain positive winding');
   for(const index of triangle)usedVertices.add(index);
   for(let edge=0;edge<3;edge++){
    const from=triangle[edge],to=triangle[(edge+1)%3],key=from<to?from+':'+to:to+':'+from;
    const existing=edgeUse.get(key);
    if(existing)existing.count++;
    else edgeUse.set(key,{a:from,b:to,count:1});
   }
  }
  assert.equal(usedVertices.size,expectedVertices.length,'every retained lattice point must participate in the triangulation');
  assert.deepEqual([...usedVertices].sort((a,b)=>a-b),expectedVertices.map(([index])=>index).sort((a,b)=>a-b),
   'only odd samples on stitched edges may be removed');

  let boundaryEdgeCount=0;
  const sideSegments=[0,0,0];
  for(const edge of edgeUse.values()){
   assert.ok(edge.count===1||edge.count===2,'an edge must be boundary or shared by exactly two triangles');
   if(edge.count!==1)continue;
   boundaryEdgeCount++;
   const [a,b]=[coordinates.get(edge.a)!,coordinates.get(edge.b)!];
   const sides=[
    a[0]===0&&b[0]===0?0:-1,
    a[0]+a[1]===resolution&&b[0]+b[1]===resolution?1:-1,
    a[1]===0&&b[1]===0?2:-1
   ];
   const side=sides.find(value=>value>=0);
   assert.notEqual(side,undefined,'every boundary edge must lie on the outer triangle');
   const span=side===0?Math.abs(a[1]-b[1]):Math.abs(a[0]-b[0]);
   const stitched=(mask&(1<<side!))!==0;
   assert.equal(span,stitched?2:1,'boundary segments must match the neighbor edge resolution');
   sideSegments[side!]+=span;
  }
  assert.deepEqual(sideSegments,[resolution,resolution,resolution],'all three outer edges must remain completely covered');
  const vertexCount=expectedVertices.length;
  const edgeCount=edgeUse.size;
  const faceCount=indices.length/3;
  assert.equal(vertexCount-edgeCount+faceCount,1,'the stitched mesh must remain a topological disk');
  assert.equal(boundaryEdgeCount,3*resolution-(mask.toString(2).replace(/0/g,'').length)*(resolution/2),
   'stitching must remove exactly one boundary segment per omitted odd sample');
 }
});
