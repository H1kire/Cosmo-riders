use crate::physics::Vec3;

pub type Triangle=[Vec3;3];
#[derive(Clone,Debug)]
pub struct Tile { pub face:u32,pub path:String,pub level:u32,pub triangle:Triangle }
const PHI:f64=1.618033988749895;
const FACES:[[usize;3];20]=[
[0,11,5],[0,5,1],[0,1,7],[0,7,10],[0,10,11],
[1,5,9],[5,11,4],[11,10,2],[10,7,6],[7,1,8],
[3,9,4],[3,4,2],[3,2,6],[3,6,8],[3,8,9],
[4,9,5],[2,4,11],[6,2,10],[8,6,7],[9,8,1]];
fn normalize(v:Vec3)->Result<Vec3,String>{v.normalized()}
// Keep subdivision midpoints in the affine face plane; barycentric_direction normalizes only sampled directions.
fn midpoint(a:Vec3,b:Vec3)->Result<Vec3,String>{Ok(a.add(b).scale(0.5))}
fn vertices()->Result<[Vec3;12],String>{
 let raw=[(-1.0,PHI,0.0),(1.0,PHI,0.0),(-1.0,-PHI,0.0),(1.0,-PHI,0.0),(0.0,-1.0,PHI),(0.0,1.0,PHI),(0.0,-1.0,-PHI),(0.0,1.0,-PHI),(PHI,0.0,-1.0),(PHI,0.0,1.0),(-PHI,0.0,-1.0),(-PHI,0.0,1.0)];
 let mut out=[Vec3::new(0.0,0.0,0.0);12];for(i,(x,y,z))in raw.iter().enumerate(){out[i]=normalize(Vec3::new(*x,*y,*z))?;}Ok(out)
}
pub fn base_tile(face:u32)->Result<Tile,String>{
 if face>=20{return Err("Geodesic face must be in [0, 19].".into());}
 let v=vertices()?;let f=FACES[face as usize];
 Ok(Tile{face,path:String::new(),level:0,triangle:[v[f[0]],v[f[1]],v[f[2]]]})
}
pub fn subdivide(t:Triangle)->Result<[Triangle;4],String>{
 let ab=midpoint(t[0],t[1])?;let bc=midpoint(t[1],t[2])?;let ca=midpoint(t[2],t[0])?;
 Ok([[t[0],ab,ca],[ab,t[1],bc],[ca,bc,t[2]],[ab,bc,ca]])
}
pub fn resolve_tile(face:u32,path:&str)->Result<Tile,String>{
 if face>=20||!path.chars().all(|c|matches!(c,'0'|'1'|'2'|'3')){return Err("Invalid geodesic tile identifier.".into());}
 let mut tile=base_tile(face)?;
 for digit in path.chars(){let children=subdivide(tile.triangle)?;tile.triangle=children[digit.to_digit(10).unwrap() as usize];tile.path.push(digit);tile.level+=1;}
 Ok(tile)
}
pub fn barycentric_direction(t:Triangle,u:f64,v:f64)->Result<Vec3,String>{
 normalize(t[0].scale(1.0-u-v).add(t[1].scale(u)).add(t[2].scale(v)))
}

/// Resolve a unit-sphere direction to the canonical icosahedron chart.
/// The returned tuple is (face, barycentric weight B, barycentric weight C).
/// Edge ownership is deterministic: the lowest face index wins exact ties.
pub fn locate_face(direction:Vec3)->Result<(u32,f64,f64),String>{
 if !direction.finite()||direction.norm2()<1e-24{return Err("Atlas direction must be finite and non-zero.".into());}
 let d=normalize(direction)?;
 let mut best:Option<(u32,f64,f64,f64)>=None;
 for face in 0..20_u32{
  let tile=base_tile(face)?;let a=tile.triangle[0];let b=tile.triangle[1];let c=tile.triangle[2];
  let ab=b.sub(a);let ac=c.sub(a);let n=ab.cross(ac);let denominator=d.dot(n);let plane=a.dot(n);
  if denominator.abs()<1e-14{continue;}
  let distance=plane/denominator;if distance<=0.0{continue;}
  let point=d.scale(distance);let ap=point.sub(a);
  let dot00=ab.dot(ab);let dot01=ab.dot(ac);let dot11=ac.dot(ac);let dot20=ap.dot(ab);let dot21=ap.dot(ac);
  let determinant=dot00*dot11-dot01*dot01;if determinant.abs()<1e-20{continue;}
  let inverse=1.0/determinant;let u=(dot11*dot20-dot01*dot21)*inverse;let v=(dot00*dot21-dot01*dot20)*inverse;
  let margin=(1.0-u-v).min(u).min(v);
  if margin>=-1e-10{
   let replace=match best{None=>true,Some((best_face,_,_,best_margin))=>margin>best_margin+1e-12||(margin-best_margin).abs()<=1e-12&&face<best_face};
   if replace{best=Some((face,u,v,margin));}
  }
 }
 best.map(|(face,u,v,_)|(face,u,v)).ok_or_else(||"Direction could not be located in the twenty-face spherical atlas.".into())
}
pub struct TileMesh {pub directions:Vec<f32>,pub positions:Vec<f32>,pub normals:Vec<f32>,pub uv:Vec<f32>,pub indices:Vec<u32>}
pub fn build_tile_mesh(tile:&Tile,resolution:u32,radius:f64)->Result<TileMesh,String>{
 if resolution<2||resolution%2!=0||resolution>64{return Err("Geodesic mesh resolution must be an even integer in [2, 64].".into());}
 if !radius.is_finite()||radius<=0.0{return Err("Geodesic mesh radius must be positive metres.".into());}
 let count=((resolution+1)*(resolution+2)/2) as usize;
 let mut directions=Vec::with_capacity(count*3);let mut positions=Vec::with_capacity(count*3);let mut normals=Vec::with_capacity(count*3);let mut uv=Vec::with_capacity(count*2);
 for row in 0..=resolution{for col in 0..=resolution-row{
  let u=col as f64/resolution as f64;let v=row as f64/resolution as f64;let d=barycentric_direction(tile.triangle,u,v)?;
  directions.extend([d.x as f32,d.y as f32,d.z as f32]);normals.extend([d.x as f32,d.y as f32,d.z as f32]);
  // Match the canonical square-page mapping used by the Rust surface sampler:
  // squareToTriangle(x,y) = (x*(1-y),y), so its inverse is x=u/(1-v), y=v.
  // The old q²/v÷q mapping sampled a different point than the texture page at
  // every interior mesh vertex and visibly misregistered tile boundaries.
  let remaining=1.0-v;let tu=if remaining.abs()>1e-12{u/remaining}else{0.5};let tv=v;
  uv.extend([tu as f32,tv as f32]);
  positions.extend([(d.x*radius) as f32,(d.y*radius) as f32,(d.z*radius) as f32]);
 }}
 let idx=|row:u32,col:u32|->u32{row*(resolution+1)-row*row.saturating_sub(1)/2+col};
 let mut indices=Vec::with_capacity((resolution*resolution*3) as usize);
 for row in 0..resolution{for col in 0..resolution-row{
  let a=idx(row,col);let b=idx(row,col+1);let c=idx(row+1,col);
  indices.extend([a,b,c]);if row+col<resolution-1{let d=idx(row+1,col+1);indices.extend([b,d,c]);}
 }}
 Ok(TileMesh{directions,positions,normals,uv,indices})
}


#[cfg(test)]
mod tests {
 use super::*;
 #[test]
 fn icosahedron_has_twenty_root_faces_and_children() {
  let mut roots=Vec::new();for face in 0..20{roots.push(base_tile(face).unwrap());}
  assert_eq!(roots.len(),20);assert_eq!(subdivide(roots[0].triangle).unwrap().len(),4);
 }
 #[test]
 fn child_edge_vertices_match_every_second_parent_edge_vertex() {
  let parent=base_tile(0).unwrap().triangle;
  let children=subdivide(parent).unwrap();
  let resolution=16;
  let distance=|a:Vec3,b:Vec3|a.sub(b).norm();
  for k in 0..=resolution/2 {
   let t=k as f64/resolution as f64;
   assert!(distance(barycentric_direction(parent,t,0.0).unwrap(),barycentric_direction(children[0],2.0*t,0.0).unwrap())<1e-12);
   assert!(distance(barycentric_direction(parent,0.5+t,0.0).unwrap(),barycentric_direction(children[1],2.0*t,0.0).unwrap())<1e-12);
   assert!(distance(barycentric_direction(parent,1.0-t,t).unwrap(),barycentric_direction(children[1],1.0-2.0*t,2.0*t).unwrap())<1e-12);
   assert!(distance(barycentric_direction(parent,0.5-t,0.5+t).unwrap(),barycentric_direction(children[2],1.0-2.0*t,2.0*t).unwrap())<1e-12);
  }
 }

 #[test]
 fn tile_mesh_uv_matches_the_canonical_square_surface_page_mapping(){
  let tile=resolve_tile(7,"213").unwrap();let resolution=16;let mesh=build_tile_mesh(&tile,resolution,1.0).unwrap();
  let mut index=0usize;
  for row in 0..=resolution{for col in 0..=resolution-row{
   let u=col as f64/resolution as f64;let v=row as f64/resolution as f64;
   let remaining=1.0-v;let expected_u=if remaining.abs()>1e-12{u/remaining}else{0.5};
   let actual_u=mesh.uv[index*2] as f64;let actual_v=mesh.uv[index*2+1] as f64;
   assert!((actual_u-expected_u).abs()<1e-6,"UV u mismatch at ({col},{row})");
   assert!((actual_v-v).abs()<1e-6,"UV v mismatch at ({col},{row})");
   index+=1;
  }}
  assert_eq!(index,(mesh.uv.len()/2));
 }

 #[test]
 fn tile_mesh_has_expected_triangular_topology() {
  let tile=resolve_tile(3,"012").unwrap();let mesh=build_tile_mesh(&tile,16,6_371_000.0).unwrap();
  assert_eq!(mesh.directions.len()/3,153);assert_eq!(mesh.indices.len(),16*16*3);assert!(mesh.positions.iter().all(|v|v.is_finite()));
 }
 #[test]
 fn twenty_face_atlas_resolves_every_root_face_center(){
  for face in 0..20{let tile=base_tile(face).unwrap();let direction=barycentric_direction(tile.triangle,1.0/3.0,1.0/3.0).unwrap();let (resolved,u,v)=locate_face(direction).unwrap();assert_eq!(resolved,face);let reconstructed=barycentric_direction(base_tile(resolved).unwrap().triangle,u,v).unwrap();assert!(reconstructed.sub(direction).norm()<1e-10);}
 }
 #[test]
 fn twenty_face_atlas_covers_deterministic_spherical_samples(){
  let mut seed=0x12345678_u32;let mut seen=[false;20];
  for _ in 0..4000{seed=seed.wrapping_mul(1664525).wrapping_add(1013904223);let y=(seed as f64/u32::MAX as f64)*2.0-1.0;seed=seed.wrapping_mul(1664525).wrapping_add(1013904223);let angle=seed as f64/u32::MAX as f64*std::f64::consts::TAU;let r=(1.0-y*y).sqrt();let d=Vec3::new(r*angle.cos(),y,r*angle.sin());let (face,u,v)=locate_face(d).unwrap();assert!(face<20);assert!(u>=-1e-9&&v>=-1e-9&&u+v<=1.0+1e-9);let again=locate_face(d).unwrap();assert_eq!(face,again.0);assert!((u-again.1).abs()<1e-12&&(v-again.2).abs()<1e-12);seen[face as usize]=true;}
  assert!(seen.iter().all(|value|*value));
 }

}


/// Generates a conforming triangular-grid index buffer for coarse-neighbor edges.
/// Edge bits: AB=row 0, BC=row+column=resolution, CA=column 0.
pub fn build_stitch_indices(resolution:u32,mask:u32)->Result<Vec<u32>,String>{
 use std::collections::BTreeMap;
 type Point=(i32,i32);
 type Tri=[Point;3];
 fn orient(a:Point,b:Point,p:Point)->i64{
  ((b.1-a.1) as i64)*((p.0-a.0) as i64)-((b.0-a.0) as i64)*((p.1-a.1) as i64)
 }
 fn edge_key(a:Point,b:Point)->(Point,Point){if a<=b{(a,b)}else{(b,a)}}
 fn vertex_index(resolution:u32,row:u32,column:u32)->u32{
  row*(resolution+1)-row*(row.saturating_sub(1))/2+column
 }
 if resolution<2||resolution%2!=0||resolution>64{return Err("Stitching resolution must be an even integer in [2, 64].".into());}
 if mask>7{return Err("Stitch edge mask must be in [0, 7].".into());}
 if mask==0{
  let mut indices=Vec::with_capacity((resolution*resolution*3) as usize);
  for row in 0..resolution{for column in 0..resolution-row{
   let a=vertex_index(resolution,row,column);let b=vertex_index(resolution,row,column+1);let c=vertex_index(resolution,row+1,column);
   indices.extend([a,b,c]);
   if row+column<resolution-1{let d=vertex_index(resolution,row+1,column+1);indices.extend([b,d,c]);}
  }}
  return Ok(indices);
 }
 let r=resolution as i32;
 let mut triangles:Vec<Tri>=vec![[(0,0),(0,r),(r,0)]];
 for row in 0..=r{for column in 0..=r-row{
  let removed=((mask&1)!=0&&row==0&&column%2==1)
   ||((mask&2)!=0&&row+column==r&&row%2==1)
   ||((mask&4)!=0&&column==0&&row%2==1);
  if removed||((row==0&&column==0)||(row==0&&column==r)||(row==r&&column==0)){continue;}
  let point=(row,column);
  let mut containing:Vec<Tri>=Vec::new();
  for tri in &triangles{
   if orient(tri[0],tri[1],point)>=0&&orient(tri[1],tri[2],point)>=0&&orient(tri[2],tri[0],point)>=0{containing.push(*tri);}
  }
  if containing.is_empty(){return Err("Stitch triangulation could not locate an interior grid point.".into());}
  let mut boundary:BTreeMap<(Point,Point),(Point,Point,u32)> = BTreeMap::new();
  for tri in &containing{for edge in 0..3{
   let from=tri[edge];let to=tri[(edge+1)%3];let k=edge_key(from,to);
   boundary.entry(k).and_modify(|value|value.2+=1).or_insert((from,to,1));
  }}
  triangles.retain(|tri|!containing.contains(tri));
  for (_, (from,to,count)) in boundary{if count!=1{continue;}let winding=orient(from,to,point);
   if winding>0{triangles.push([from,to,point]);}else if winding<0{triangles.push([to,from,point]);}
  }
 }}
 let mut indices=Vec::with_capacity(triangles.len()*3);
 for tri in triangles{
  if orient(tri[0],tri[1],tri[2])<=0{return Err("Stitch triangulation produced invalid winding.".into());}
  for point in tri{indices.push(vertex_index(resolution,point.0 as u32,point.1 as u32));}
 }
 Ok(indices)
}

#[cfg(test)]
mod stitching_tests{
 use super::*;
 #[test]
 fn all_stitch_masks_produce_valid_triangles(){
  for resolution in [8,16,32,48,64]{for mask in 0..8{
   let indices=build_stitch_indices(resolution,mask).unwrap();
   assert!(!indices.is_empty());assert_eq!(indices.len()%3,0);
   let vertex_count=(resolution+1)*(resolution+2)/2;
   assert!(indices.iter().all(|index|*index<vertex_count));
  }}
 }
 #[test]
 fn all_masks_have_conforming_boundary_and_complete_manifold_topology(){
  use std::collections::HashMap;
  for resolution in [8_u32,16,32,64]{for mask in 0..8{
   let mut coordinates=vec![(0_i32,0_i32);((resolution+1)*(resolution+2)/2) as usize];
   for row in 0..=resolution{for column in 0..=resolution-row{
    let index=row*(resolution+1)-row*row.saturating_sub(1)/2+column;
    coordinates[index as usize]=(row as i32,column as i32);
   }}
   let indices=build_stitch_indices(resolution,mask).unwrap();
   let r=resolution as i32;let mut total_area=0_i64;
   let mut edges:HashMap<(u32,u32),u32>=HashMap::new();
   for triangle in indices.chunks_exact(3){
    let a=coordinates[triangle[0] as usize];let b=coordinates[triangle[1] as usize];let c=coordinates[triangle[2] as usize];
    let area=((b.1-a.1) as i64)*((c.0-a.0) as i64)-((b.0-a.0) as i64)*((c.1-a.1) as i64);
    assert!(area>0,"mask {mask} resolution {resolution}: degenerate or reversed triangle");
    total_area+=area;
    for (x,y) in [(triangle[0],triangle[1]),(triangle[1],triangle[2]),(triangle[2],triangle[0])]{
     let key=if x<y{(x,y)}else{(y,x)};*edges.entry(key).or_insert(0)+=1;
    }
   }
   assert_eq!(total_area,(r*r) as i64,"mask {mask} resolution {resolution}: missing or overlapping area");
   let mut boundary_length=0_i32;
   for ((ia,ib),count) in edges{
    assert!(count<=2,"non-manifold edge in mask {mask} resolution {resolution}");
    if count==2{continue;}
    let a=coordinates[ia as usize];let b=coordinates[ib as usize];
    let on_ab=a.0==0&&b.0==0;
    let on_bc=a.0+a.1==r&&b.0+b.1==r;
    let on_ca=a.1==0&&b.1==0;
    assert!(on_ab||on_bc||on_ca,"boundary edge is not on the tile perimeter");
    let (length,coarse)=if on_ab{((a.1-b.1).abs(),mask&1!=0)}else if on_bc{((a.0-b.0).abs(),mask&2!=0)}else{((a.0-b.0).abs(),mask&4!=0)};
    assert_eq!(length,if coarse{2}else{1},"boundary edge has a T-junction for mask {mask} resolution {resolution}");
    boundary_length+=length;
   }
   assert_eq!(boundary_length,3*r,"tile perimeter has a gap or duplicate boundary segment");
  }}
 }
 #[test]
 fn zero_mask_matches_regular_grid_topology(){
  for resolution in [8,16,32,64]{
   let indices=build_stitch_indices(resolution,0).unwrap();
   assert_eq!(indices.len(),(resolution*resolution*3) as usize);
  }
 }
}
