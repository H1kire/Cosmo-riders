/** Screen-space LOD helpers shared by the solar renderer and tests. */
export function selectMeshLod(projectedRadius:number,maxLevel:number):number {
  const requested=projectedRadius>700?3:projectedRadius>160?2:projectedRadius>36?1:0;
  return Math.max(0,Math.min(Math.trunc(maxLevel),requested));
}

/** Fade only heliocentric orbit lines while a selected planet is approached. */
export function planetaryOrbitOpacity(cameraDistance:number,focusRadius:number):number {
  if(!Number.isFinite(cameraDistance)||!Number.isFinite(focusRadius)||focusRadius<=0)return 1;
  const ratio=Math.max(0,cameraDistance)/focusRadius;
  const t=Math.max(0,Math.min(1,(ratio-120)/(2400-120)));
  return t*t*(3-2*t);
}

/** Approximate orbit radius in output pixels for cheap sub-pixel culling. */
export function projectedOrbitRadius(semiMajorAxisAU:number,viewportHeight:number,viewDistance:number):number {
  if(!Number.isFinite(semiMajorAxisAU)||!Number.isFinite(viewportHeight)||!Number.isFinite(viewDistance)||semiMajorAxisAU<=0||viewportHeight<=0||viewDistance<=0)return 0;
  return semiMajorAxisAU*(viewportHeight*0.5)/(Math.tan(Math.PI/6)*Math.max(viewDistance,semiMajorAxisAU));
}

/** Подписи используют ту же плавную кривую, что и орбиты: затухают при приближении. */
export function planetaryLabelOpacity(cameraDistance:number,bodyRadius:number):number {
  if(!Number.isFinite(cameraDistance)||!Number.isFinite(bodyRadius)||bodyRadius<=0)return 1;
  return planetaryOrbitOpacity(cameraDistance,bodyRadius);
}


/** Smoothly introduces heliocentric labels and orbits at the system-map distance. */
export function heliocentricVisibility(distanceAU: number): number {
 if(!Number.isFinite(distanceAU))return 0;
 // Fade begins at 0.15 AU and reaches full opacity exactly at 0.2 AU.
 const t=Math.max(0,Math.min(1,(distanceAU-0.15)/0.05));
 return t*t*t*(t*(t*6-15)+10);
}
/** Satellite detail becomes available at 0.004 AU from the satellite. */
export function satelliteDetailVisibility(distanceAU: number): number {
 if(!Number.isFinite(distanceAU))return 0;
 const t=Math.max(0,Math.min(1,(distanceAU-0.004)/0.0008));return t*t*(3-2*t);
}
/** Expands an orbit centreline into camera-facing triangles for stable MSAA lines. */
export function buildOrbitRibbon(centerline:Float32Array,parentPosition:readonly [number,number,number],eye:readonly [number,number,number],viewportHeight:number,widthPixels=1.7):Float32Array {
 const count=Math.floor(centerline.length/3);if(count<2||!Number.isFinite(viewportHeight)||viewportHeight<=0)return new Float32Array(0);
 const centers=new Float64Array(count*3),sides=new Float64Array(count*3),halfWidths=new Float64Array(count);
 for(let i=0;i<count;i++){centers[i*3]=parentPosition[0]+centerline[i*3];centers[i*3+1]=parentPosition[1]+centerline[i*3+1];centers[i*3+2]=parentPosition[2]+centerline[i*3+2];}
 const norm=(v:readonly number[]):[number,number,number]=>{const n=Math.hypot(v[0],v[1],v[2]);return n>1e-15?[v[0]/n,v[1]/n,v[2]/n]:[1,0,0];};
 let previousSide:[number,number,number]|null=null;
 for(let i=0;i<count;i++){
  const prev=(i-1+count)%count,next=(i+1)%count;
  const tangent=norm([centers[next*3]-centers[prev*3],centers[next*3+1]-centers[prev*3+1],centers[next*3+2]-centers[prev*3+2]]);
  const view=[eye[0]-centers[i*3],eye[1]-centers[i*3+1],eye[2]-centers[i*3+2]];
  const viewSide:[number,number,number]=[tangent[1]*view[2]-tangent[2]*view[1],tangent[2]*view[0]-tangent[0]*view[2],tangent[0]*view[1]-tangent[1]*view[0]];
  const viewSideLength=Math.hypot(...viewSide);
  let side:[number,number,number];
  if(viewSideLength>1e-12){
   side=[viewSide[0]/viewSideLength,viewSide[1]/viewSideLength,viewSide[2]/viewSideLength];
  }else if(previousSide){
   const along=previousSide[0]*tangent[0]+previousSide[1]*tangent[1]+previousSide[2]*tangent[2];
   const projected:[number,number,number]=[previousSide[0]-tangent[0]*along,previousSide[1]-tangent[1]*along,previousSide[2]-tangent[2]*along];
   const projectedLength=Math.hypot(...projected);
   if(projectedLength>1e-12)side=[projected[0]/projectedLength,projected[1]/projectedLength,projected[2]/projectedLength];
   else{
    const reference=Math.abs(tangent[0])<=Math.abs(tangent[1])&&Math.abs(tangent[0])<=Math.abs(tangent[2])?[1,0,0]:Math.abs(tangent[1])<=Math.abs(tangent[2])?[0,1,0]:[0,0,1];
    side=norm([tangent[1]*reference[2]-tangent[2]*reference[1],tangent[2]*reference[0]-tangent[0]*reference[2],tangent[0]*reference[1]-tangent[1]*reference[0]]);
   }
  }else{
   const reference=Math.abs(tangent[0])<=Math.abs(tangent[1])&&Math.abs(tangent[0])<=Math.abs(tangent[2])?[1,0,0]:Math.abs(tangent[1])<=Math.abs(tangent[2])?[0,1,0]:[0,0,1];
   side=norm([tangent[1]*reference[2]-tangent[2]*reference[1],tangent[2]*reference[0]-tangent[0]*reference[2],tangent[0]*reference[1]-tangent[1]*reference[0]]);
  }
  if(previousSide&&side[0]*previousSide[0]+side[1]*previousSide[1]+side[2]*previousSide[2]<0)side=[-side[0],-side[1],-side[2]];
  previousSide=side;sides.set(side,i*3);
  halfWidths[i]=Math.max(1e-9,Math.hypot(...view))*2*Math.tan(Math.PI/6)*(widthPixels*.5)/viewportHeight;
 }
 const out=new Float32Array((count-1)*18);let offset=0;
 const write=(i:number,sign:number)=>{const w=halfWidths[i]*sign;out[offset++]=centers[i*3]+sides[i*3]*w;out[offset++]=centers[i*3+1]+sides[i*3+1]*w;out[offset++]=centers[i*3+2]+sides[i*3+2]*w;};
 for(let i=0;i<count-1;i++){const j=i+1;write(i,1);write(i,-1);write(j,1);write(j,1);write(i,-1);write(j,-1);}
 return out;
}
