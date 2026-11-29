import { ICOSAHEDRON_ADJACENCY, type GeoTile, type Vec3 } from './icosphere.ts';

export interface TileNeighbor {
 readonly tile:GeoTile;
 readonly edge:0|1|2;
 readonly neighbor:GeoTile;
 readonly neighborEdge:0|1|2;
}
export interface TileNeighborMap {
 readonly links:readonly TileNeighbor[];
 readonly byTile:ReadonlyMap<string,readonly TileNeighbor[]>;
 readonly comparisons:number;
}
const TOLERANCE=1e-8;
const dot=(a:Vec3,b:Vec3)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a:Vec3,b:Vec3):Vec3=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const length=(v:Vec3)=>Math.hypot(v[0],v[1],v[2]);
const angle=(a:Vec3,b:Vec3)=>Math.acos(Math.max(-1,Math.min(1,dot(a,b))));
const unit=(v:Vec3):Vec3=>{const length=Math.hypot(v[0],v[1],v[2])||1;return[v[0]/length,v[1]/length,v[2]/length];};
const edges=(tile:GeoTile):readonly (readonly [Vec3,Vec3])[]=>[[unit(tile.triangle.a),unit(tile.triangle.b)],[unit(tile.triangle.b),unit(tile.triangle.c)],[unit(tile.triangle.c),unit(tile.triangle.a)]];
function onMinorArc(point:Vec3,segment:readonly [Vec3,Vec3]):boolean{
 const [a,b]=segment,normal=cross(a,b),normalLength=length(normal);
 if(normalLength<TOLERANCE||Math.abs(dot(normal,point))/normalLength>TOLERANCE)return false;
 const ab=angle(a,b),sum=angle(a,point)+angle(point,b);
 return Math.abs(sum-ab)<=1e-7;
}
function sameArc(a:readonly [Vec3,Vec3],b:readonly [Vec3,Vec3]):boolean{
 const na=cross(a[0],a[1]),nb=cross(b[0],b[1]),la=length(na),lb=length(nb);
 if(la<TOLERANCE||lb<TOLERANCE)return false;
 if(Math.abs(dot(na,nb)/(la*lb))<1-TOLERANCE)return false;
 const aInsideB=onMinorArc(a[0],b)&&onMinorArc(a[1],b);
 const bInsideA=onMinorArc(b[0],a)&&onMinorArc(b[1],a);
 return (aInsideB||bInsideA)&&Math.min(angle(a[0],a[1]),angle(b[0],b[1]))>TOLERANCE;
}

/** Finds exact shared great-circle edge intervals, including a fine edge contained in a coarse edge. */
export function findTileNeighbors(tiles:readonly GeoTile[]):TileNeighborMap{
 const byFace=new Map<number,GeoTile[]>();
 for(const tile of tiles){const list=byFace.get(tile.id.face)??[];list.push(tile);byFace.set(tile.id.face,list);}
 const links:TileNeighbor[]=[],byTile=new Map<string,TileNeighbor[]>(),seen=new Set<string>();
 let comparisons=0;
 const compareFaces=(faceA:number,faceB:number)=>{
  const a=byFace.get(faceA)??[],b=byFace.get(faceB)??[];
  for(const ta of a)for(const tb of b){
   if(ta.id.key===tb.id.key||(faceA===faceB&&ta.id.key>tb.id.key))continue;
   const ea=edges(ta),eb=edges(tb);
   for(let ia=0;ia<3;ia++)for(let ib=0;ib<3;ib++){
    comparisons++;
    if(!sameArc(ea[ia],eb[ib]))continue;
    const pair=ta.id.key<tb.id.key?ta.id.key+'|'+tb.id.key:tb.id.key+'|'+ta.id.key;
    const identity=pair+':'+ia+':'+ib;
    if(seen.has(identity))continue;seen.add(identity);
    const forward:TileNeighbor={tile:ta,edge:ia as 0|1|2,neighbor:tb,neighborEdge:ib as 0|1|2};
    const reverse:TileNeighbor={tile:tb,edge:ib as 0|1|2,neighbor:ta,neighborEdge:ia as 0|1|2};
    links.push(forward,reverse);
    const listA=byTile.get(ta.id.key)??[];listA.push(forward);byTile.set(ta.id.key,listA);
    const listB=byTile.get(tb.id.key)??[];listB.push(reverse);byTile.set(tb.id.key,listB);
   }
  }
 };
 for(const face of byFace.keys()){
  compareFaces(face,face);
  for(const edge of ICOSAHEDRON_ADJACENCY[face].edges)if(face<edge.face)compareFaces(face,edge.face);
 }
 return{links:Object.freeze(links),byTile,comparisons};
}


export interface GeodesicTopologyAudit {
 readonly valid:boolean; readonly tileCount:number; readonly duplicateKeys:number; readonly invalidTileIds:number;
 readonly parentChildConflicts:number; readonly missingFaces:readonly number[]; readonly faceCoverageError:number;
 readonly uncoveredEdges:number; readonly overcoveredEdges:number; readonly maxEdgeCoverageError:number;
 readonly maxNeighborLevelDifference:number; readonly balanceViolations:number;
}

/** Checks quadtree leaf coverage and every shared great-circle edge interval. */
export function auditGeodesicTopology(tiles:readonly GeoTile[],neighborMap:TileNeighborMap=findTileNeighbors(tiles)):GeodesicTopologyAudit {
 const keys=new Set<string>();let duplicateKeys=0,invalidTileIds=0,parentChildConflicts=0;
 const faceCoverage=new Array<number>(20).fill(0);
 for(const tile of tiles){
  const {face,path,level,key}=tile.id,expectedKey=face.toString(36)+':'+(path||'root');
  if(keys.has(key))duplicateKeys++;else keys.add(key);
  if(!Number.isInteger(face)||face<0||face>=20||!Number.isInteger(level)||level!==path.length||!/^[0-3]*$/.test(path)||key!==expectedKey)invalidTileIds++;
  if(face>=0&&face<20&&Number.isInteger(level)&&level>=0)faceCoverage[face]+=Math.pow(0.25,level);
 }
 for(const tile of tiles)for(let length=0;length<tile.id.path.length;length++){
  const ancestor=tile.id.face.toString(36)+':'+(length===0?'root':tile.id.path.slice(0,length));
  if(keys.has(ancestor)){parentChildConflicts++;break;}
 }
 const missingFaces:number[]=[];let faceCoverageError=0;
 for(let face=0;face<20;face++){const error=Math.abs(faceCoverage[face]-1);faceCoverageError=Math.max(faceCoverageError,error);if(error>1e-8)missingFaces.push(face);}
 const edgeCoverage=new Map<string,{expected:number;covered:number}>();
 for(const tile of tiles){const segments=edges(tile);for(let edge=0;edge<3;edge++)edgeCoverage.set(tile.id.key+':'+edge,{expected:angle(segments[edge][0],segments[edge][1]),covered:0});}
 let maxNeighborLevelDifference=0,balanceViolations=0;
 for(const link of neighborMap.links){
  const own=edgeCoverage.get(link.tile.id.key+':'+link.edge),other=edges(link.neighbor)[link.neighborEdge];
  if(own)own.covered+=Math.min(own.expected,angle(other[0],other[1]));
  const difference=Math.abs(link.tile.id.level-link.neighbor.id.level);
  maxNeighborLevelDifference=Math.max(maxNeighborLevelDifference,difference);if(difference>1)balanceViolations++;
 }
 let uncoveredEdges=0,overcoveredEdges=0,maxEdgeCoverageError=0;
 for(const edge of edgeCoverage.values()){
  const error=edge.covered-edge.expected,relative=Math.abs(error)/Math.max(edge.expected,1e-12);
  maxEdgeCoverageError=Math.max(maxEdgeCoverageError,relative);
  if(error < -Math.max(1e-8,edge.expected*1e-6))uncoveredEdges++;
  else if(error > Math.max(1e-8,edge.expected*1e-6))overcoveredEdges++;
 }
 const valid=tiles.length>0&&duplicateKeys===0&&invalidTileIds===0&&parentChildConflicts===0&&missingFaces.length===0&&uncoveredEdges===0&&overcoveredEdges===0&&balanceViolations===0;
 return Object.freeze({valid,tileCount:tiles.length,duplicateKeys,invalidTileIds,parentChildConflicts,missingFaces:Object.freeze(missingFaces),faceCoverageError,uncoveredEdges,overcoveredEdges,maxEdgeCoverageError,maxNeighborLevelDifference,balanceViolations});
}
