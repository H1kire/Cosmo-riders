import { baseGeoTiles, childrenOf, type GeoTile, type Vec3 } from './icosphere.ts';

export interface GeodesicLodCamera {
 readonly positionM:Vec3;
 readonly forward:Vec3;
 readonly verticalFovRadians:number;
 readonly viewportHeightPx:number;
 readonly viewportWidthPx:number;
}
export interface GeodesicLodOptions {
 readonly planetRadiusM:number;
 readonly targetErrorPx?:number;
 readonly maxDepth?:number;
 readonly maxTiles?:number;
 readonly minTiles?:number;
 readonly previousSplitKeys?:ReadonlySet<string>;
}
export interface GeodesicLodStats {
 readonly tested:number;
 readonly culledFrustum:number;
 readonly culledHorizon:number;
 readonly split:number;
 readonly leaves:number;
 readonly maxLevel:number;
 readonly maxScreenErrorPx:number;
}
export interface GeodesicLodSelection { readonly tiles:readonly GeoTile[]; readonly stats:GeodesicLodStats; }

const dot=(a:Vec3,b:Vec3)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const normalize=(v:Vec3):Vec3=>{const length=Math.hypot(...v)||1;return[v[0]/length,v[1]/length,v[2]/length];};
const angle=(a:Vec3,b:Vec3)=>Math.acos(Math.max(-1,Math.min(1,dot(a,b))));

/** Conservative sphere/frustum test using the angular radius of the rectangular frustum's corner. */
export function isSpherePotentiallyVisibleInFrustum(
 cameraPosition:Vec3,cameraForward:Vec3,radius:number,
 verticalFovRadians:number,viewportWidthPx:number,viewportHeightPx:number
):boolean{
 if(!Number.isFinite(radius)||radius<=0)throw new RangeError('Sphere radius must be positive.');
 if(!Number.isFinite(verticalFovRadians)||verticalFovRadians<=0||verticalFovRadians>=Math.PI)throw new RangeError('Vertical FOV must be between zero and pi.');
 if(!Number.isFinite(viewportWidthPx)||viewportWidthPx<=0||!Number.isFinite(viewportHeightPx)||viewportHeightPx<=0)throw new RangeError('Viewport dimensions must be positive.');
 const distance=Math.hypot(...cameraPosition);
 if(!Number.isFinite(distance)||distance<=radius)return true;
 const directionToCenter=normalize([-cameraPosition[0],-cameraPosition[1],-cameraPosition[2]]);
 const forward=normalize(cameraForward);
 const halfVertical=verticalFovRadians*.5;
 const halfHorizontal=Math.atan(Math.tan(halfVertical)*(viewportWidthPx/viewportHeightPx));
 const cornerCos=Math.cos(halfHorizontal)*Math.cos(halfVertical);
 const cornerAngle=Math.acos(Math.max(-1,Math.min(1,cornerCos)));
 const angularRadius=Math.asin(Math.max(0,Math.min(1,radius/distance)));
 return dot(directionToCenter,forward)>=Math.cos(Math.min(Math.PI,cornerAngle+angularRadius));
}

interface CachedTileGeometry { readonly center: Vec3; readonly angularRadius: number; readonly sagittaFactor: number; }
const tileGeometryCache = new Map<string, CachedTileGeometry>();
function tileGeometry(tile:GeoTile):CachedTileGeometry {
 const cached=tileGeometryCache.get(tile.id.key);if(cached)return cached;
 const a=normalize(tile.triangle.a),b=normalize(tile.triangle.b),c=normalize(tile.triangle.c);
 const center=normalize([a[0]+b[0]+c[0],a[1]+b[1]+c[1],a[2]+b[2]+c[2]]);
 const minDot=Math.max(-1,Math.min(1,Math.min(dot(center,a),dot(center,b),dot(center,c))));
 const angularRadius=Math.acos(minDot);
 const value={center,angularRadius,sagittaFactor:1-Math.cos(angularRadius*0.5)};
 if(tileGeometryCache.size>65536)tileGeometryCache.clear();
 tileGeometryCache.set(tile.id.key,value);return value;
}
/** Maximum dot(direction, cameraDirection) over a spherical cap around center. */
export function horizonCapUpperBound(center:Vec3,cameraDirection:Vec3,angularRadius:number):number{
 const c=normalize(center),v=normalize(cameraDirection),alpha=Math.max(0,Math.min(Math.PI,angularRadius));
 const centerDot=Math.max(-1,Math.min(1,dot(c,v))),theta=Math.acos(centerDot);
 if(theta<=alpha)return 1;
 return Math.cos(theta-alpha);
}

/** Консервативна кутова оболонка прямокутного frustum включає його діагональні кути. */
export function isAngularCapPotentiallyVisibleInFrustum(
 directionToCenter:Vec3,angularRadius:number,cameraForward:Vec3,
 verticalFovRadians:number,viewportWidthPx:number,viewportHeightPx:number
):boolean{
 if(!Number.isFinite(angularRadius)||angularRadius<0)throw new RangeError('Angular radius must be finite and non-negative.');
 if(!Number.isFinite(verticalFovRadians)||verticalFovRadians<=0||verticalFovRadians>=Math.PI)throw new RangeError('Vertical field of view must be between zero and pi.');
 if(!Number.isFinite(viewportWidthPx)||viewportWidthPx<=0||!Number.isFinite(viewportHeightPx)||viewportHeightPx<=0)throw new RangeError('Viewport dimensions must be positive.');
 const halfVertical=verticalFovRadians*.5,aspect=viewportWidthPx/viewportHeightPx;
 const halfHorizontal=Math.atan(Math.tan(halfVertical)*aspect);
 const cornerAngle=Math.acos(Math.max(-1,Math.min(1,Math.cos(halfVertical)*Math.cos(halfHorizontal))));
 const halfAngle=Math.min(Math.PI,cornerAngle+angularRadius);
 return dot(normalize(directionToCenter),normalize(cameraForward))>=Math.cos(halfAngle);
}

/** A cap is culled only when even its most camera-facing point is below the geometric horizon. */
export function isTilePotentiallyVisibleFromHorizon(center:Vec3,angularRadius:number,cameraPositionM:Vec3,radiusM:number):boolean{
 if(!Number.isFinite(radiusM)||radiusM<=0)throw new RangeError('Planet radius must be positive metres.');
 const distance=Math.hypot(...cameraPositionM);
 if(!Number.isFinite(distance)||distance<=radiusM)return true;
 const cameraDirection=normalize(cameraPositionM);
 const upperBound=horizonCapUpperBound(center,cameraDirection,angularRadius);
 const horizonCosine=radiusM/distance;
 return upperBound+1e-12>=horizonCosine;
}

/** Filters a complete geodesic cover to tiles that can contribute pixels in the current view.
 * The full cover remains intact for topology; only front-facing, in-frustum pages are uploaded.
 */
export function selectVisibleGeodesicTiles(
 tiles:readonly GeoTile[],
 camera:GeodesicLodCamera,
 planetRadiusM:number
):GeoTile[]{
 if(!Number.isFinite(planetRadiusM)||planetRadiusM<=0)throw new RangeError('Planet radius must be positive metres.');
 return tiles.filter(tile=>{
  const geometry=tileGeometry(tile);
  const tileOffset:Vec3=[
   geometry.center[0]*planetRadiusM-camera.positionM[0],
   geometry.center[1]*planetRadiusM-camera.positionM[1],
   geometry.center[2]*planetRadiusM-camera.positionM[2]
  ];
  const distanceToTile=Math.hypot(...tileOffset);
  const projectedRadius=distanceToTile>1e-6
   ?Math.asin(Math.min(1,planetRadiusM*Math.sin(geometry.angularRadius)/distanceToTile))
   :Math.PI;
  return isAngularCapPotentiallyVisibleInFrustum(
   normalize(tileOffset),projectedRadius,camera.forward,
   camera.verticalFovRadians,camera.viewportWidthPx,camera.viewportHeightPx
  )&&isTilePotentiallyVisibleFromHorizon(
   geometry.center,geometry.angularRadius,camera.positionM,planetRadiusM
  );
 });
}
/** Selects a complete icosphere leaf cover with an optional deterministic minimum tile count. */
export function selectGeodesicLod(camera:GeodesicLodCamera,options:GeodesicLodOptions):GeodesicLodSelection{
 const radius=options.planetRadiusM,target=Math.max(.1,options.targetErrorPx??2),maxDepth=Math.max(0,Math.min(20,Math.trunc(options.maxDepth??12)));
 const maxTiles=Math.max(20,Math.trunc(options.maxTiles??4096));
 const minTiles=Math.max(20,Math.min(maxTiles,Math.trunc(options.minTiles??20)));
 if(!Number.isFinite(radius)||radius<=0)throw new RangeError('Planet radius must be positive metres.');
 if(!Number.isFinite(camera.viewportHeightPx)||camera.viewportHeightPx<=0||!Number.isFinite(camera.viewportWidthPx)||camera.viewportWidthPx<=0)throw new RangeError('Viewport dimensions must be positive.');
 if(!Number.isFinite(camera.verticalFovRadians)||camera.verticalFovRadians<=0||camera.verticalFovRadians>=Math.PI)throw new RangeError('Vertical field of view must be between zero and pi.');
 const focalPixels=camera.viewportHeightPx/(2*Math.tan(camera.verticalFovRadians/2));
 const surfaceDistance=Math.max(1,Math.hypot(...camera.positionM)-radius);
 type Candidate={tile:GeoTile;errorPx:number;threshold:number;canSplit:boolean};
 const leaves:Candidate[]=[];
 const stats={tested:0,culledFrustum:0,culledHorizon:0,split:0,leaves:0,maxLevel:0,maxScreenErrorPx:0};
 const measure=(tile:GeoTile):Candidate=>{
  stats.tested++;
  const geometry=tileGeometry(tile);
  const sagitta=radius*geometry.sagittaFactor;
  const errorPx=sagitta*focalPixels/surfaceDistance;
  stats.maxScreenErrorPx=Math.max(stats.maxScreenErrorPx,errorPx);
  const wasSplit=options.previousSplitKeys?.has(tile.id.key)??false;
  return{tile,errorPx,threshold:target*(wasSplit?0.8:1.2),canSplit:tile.id.level<maxDepth};
 };
 for(const tile of baseGeoTiles())leaves.push(measure(tile));
 // Refine the globally highest-error leaf first. This distributes the fixed
 // minimum over the whole sphere instead of exhausting the first icosahedron face.
 while(leaves.length+3<=maxTiles){
  const forceMinimum=leaves.length<minTiles;
  let bestIndex=-1,bestScore=Number.NEGATIVE_INFINITY;
  for(let i=0;i<leaves.length;i++){
   const candidate=leaves[i];
   if(!candidate.canSplit||(!forceMinimum&&candidate.errorPx<=candidate.threshold))continue;
   if(candidate.errorPx>bestScore){bestScore=candidate.errorPx;bestIndex=i;}
  }
  if(bestIndex<0)break;
  const [parent]=leaves.splice(bestIndex,1);
  stats.split++;
  for(const child of childrenOf(parent.tile))leaves.push(measure(child));
 }
 leaves.sort((a,b)=>a.tile.id.key.localeCompare(b.tile.id.key));
 stats.leaves=leaves.length;
 stats.maxLevel=leaves.reduce((level,item)=>Math.max(level,item.tile.id.level),0);
 return{tiles:leaves.map(item=>item.tile),stats:Object.freeze(stats)};
}
