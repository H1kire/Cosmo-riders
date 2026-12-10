use crate::geometry::{barycentric_direction,resolve_tile};
use crate::physics::Vec3;
use serde::Deserialize;

#[derive(Clone,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct SurfaceProfile{
 pub body_id:String,pub seed:u64,pub kind:String,pub mass_kg:f64,pub mean_radius_m:f64,pub gravity_m_s2:f64,
 pub temperature_k:f64,pub pressure_pa:f64,pub water_fraction:f64,pub ice_fraction:f64,pub iron_fraction:f64,
 pub silicate_fraction:f64,pub volatile_fraction:f64,pub sulfur_fraction:f64,pub tectonic_activity:f64,
 pub volcanic_activity:f64,pub erosion:f64,pub age:f64,#[serde(default)] pub life_enabled:bool,
}
#[derive(Clone,Copy)]
struct Plate{direction:Vec3,elevation:f64}
#[derive(Clone,Copy)]
struct Sample{color:[f64;3],height:f64,rough:f64,material:u8}
pub struct TileOutput{pub albedo:Vec<u8>,pub normal:Vec<u8>,pub height:Vec<f32>,pub roughness:Vec<u8>,pub material:Vec<u8>}
fn clamp(x:f64,a:f64,b:f64)->f64{x.max(a).min(b)}
fn smooth(a:f64,b:f64,x:f64)->f64{let t=clamp((x-a)/(b-a),0.0,1.0);t*t*(3.0-2.0*t)}
fn normalize(v:Vec3)->Vec3{v.normalized().unwrap_or(Vec3::new(0.0,1.0,0.0))}
fn hash(x:i32,y:i32,z:i32,seed:u32)->f64{
 let mut h=x.wrapping_mul(374761393).wrapping_add(y.wrapping_mul(668265263)).wrapping_add(z.wrapping_mul(2147483647)).wrapping_add((seed as i32).wrapping_mul(1274126177));
 h=((h as u32)^((h as u32)>>13)) as i32;h=h.wrapping_mul(1274126177);h=((h as u32)^((h as u32)>>16)) as i32;(h as u32) as f64/4294967295.0
}
fn value_noise(p:Vec3,seed:u32)->f64{
 let(ix,iy,iz)=(p.x.floor() as i32,p.y.floor() as i32,p.z.floor() as i32);let(fx,fy,fz)=(p.x-ix as f64,p.y-iy as f64,p.z-iz as f64);
 let(sx,sy,sz)=(fx*fx*(3.0-2.0*fx),fy*fy*(3.0-2.0*fy),fz*fz*(3.0-2.0*fz));
 let(a,b,c,d)=(hash(ix,iy,iz,seed),hash(ix+1,iy,iz,seed),hash(ix,iy+1,iz,seed),hash(ix+1,iy+1,iz,seed));
 let(e,f,g,h)=(hash(ix,iy,iz+1,seed),hash(ix+1,iy,iz+1,seed),hash(ix,iy+1,iz+1,seed),hash(ix+1,iy+1,iz+1,seed));
 let low=(a+(b-a)*sx)+((c+(d-c)*sx)-(a+(b-a)*sx))*sy;
 let high=(e+(f-e)*sx)+((g+(h-g)*sx)-(e+(f-e)*sx))*sy;low+(high-low)*sz
}
fn fbm(p:Vec3,seed:u32,octaves:u32)->f64{
 let(mut sum,mut amp,mut norm)=(0.0,0.5,0.0);let mut q=p;
 for i in 0..octaves{sum+=value_noise(q,seed.wrapping_add(i*101))*amp;norm+=amp;q=Vec3::new(q.x*2.03+17.1,q.y*2.03+9.2,q.z*2.03+13.7);amp*=0.5;}sum/norm
}
fn plates(seed:u32,p:&SurfaceProfile)->Vec<Plate>{
 let count=10+(p.tectonic_activity*10.0).round() as u32;let mut out=Vec::new();
 for i in 0..count{let y=1.0-2.0*(i as f64+0.5)/count as f64;let angle=i as f64*2.399963229728653+hash(i as i32,3,7,seed)*0.7;let r=(1.0-y*y).sqrt();
 out.push(Plate{direction:Vec3::new(angle.cos()*r,y,angle.sin()*r),elevation:(hash(i as i32,19,13,seed)-0.5)*0.12});}out
}
/// Small, material-specific relief accents reuse fields already evaluated by geology().
/// Values stay in normalized height space and are converted to metres by generate_tile().
fn material_relief(material:u8,province:f64,detail:f64,frost:f64,volcanic:f64,micro:f64)->f64{
 match material{
  11=>(province-0.5)*0.010+(detail-0.5)*0.003, // sulfur crust
  12=>(detail-0.5)*0.009+(micro-0.5)*0.003, // hydrocarbon dune grains
  13=>(frost-0.5)*0.012+(detail-0.5)*0.004, // fractured water ice
  14=>(province-0.5)*0.010+(detail-0.5)*0.005, // iron-rich crust
  15=>(frost-0.5)*0.009+(micro-0.5)*0.003, // volatile frost crust
  16=>(detail-0.5)*0.014+(micro-0.5)*0.005, // granular impact regolith
  17=>(province-0.5)*0.006+(micro-0.5)*0.003, // dense vegetation mat
  18=>(volcanic-0.5)*0.016+(micro-0.5)*0.003, // molten flow ridges
  19=>(volcanic-0.5)*0.004+(micro-0.5)*0.002, // smooth glassy obsidian
  20=>(volcanic-0.5)*0.014+(detail-0.5)*0.008+(micro-0.5)*0.004, // fractured cooled basalt crust
  21=>(detail-0.5)*0.003+(micro-0.5)*0.001, // hydrothermal quartz silica
  22=>(province-0.5)*0.012+(detail-0.5)*0.006, // hydrothermal iron oxide
  23=>(detail-0.5)*0.011+(micro-0.5)*0.002, // hydrothermal sulfide fracture relief
  24=>(province-0.5)*0.007+(detail-0.5)*0.004+(micro-0.5)*0.0015, // layered carbonate beds
  25=>(province-0.5)*0.004+(detail-0.5)*0.003+(micro-0.5)*0.001, // sulfate crust plates
  26=>(province-0.5)*0.002+(detail-0.5)*0.002+(micro-0.5)*0.001, // salt-pan crust polygons
  _=>0.0
 }
}

/// Material-specific micro-roughness reuses geological fields already sampled in direction space.
fn material_roughness(material:u8,base:f64,detail:f64,frost:f64,volcanic:f64)->f64{
 let (target,variation)=match material{
  11=>(0.78,(detail-0.5)*0.12), // sulfur deposits
  12=>(0.20,(detail-0.5)*0.08), // hydrocarbon-rich surface
  13=>(0.16,(frost-0.5)*0.08), // water ice
  14=>(0.86,(detail-0.5)*0.06), // iron oxide crust
  15=>(0.12,(frost-0.5)*0.06), // volatile frost
  16=>(0.94,(detail-0.5)*0.08), // impact-broken regolith
  17=>(0.82,(detail-0.5)*0.10), // vegetation cover
  18=>(0.28,(volcanic-0.5)*0.10), // molten lava
  19=>(0.12,(detail-0.5)*0.025), // glassy obsidian
  20=>(0.80,(detail-0.5)*0.14+(volcanic-0.5)*0.04), // fractured cooled basalt
  21=>(0.18,(detail-0.5)*0.035), // silica-rich quartz veins
  22=>(0.72,(detail-0.5)*0.09), // iron oxide crust
  23=>(0.88,(detail-0.5)*0.08), // sulfide mineral crust
  24=>(0.62,(detail-0.5)*0.07), // weathered carbonate limestone
  25=>(0.78,(detail-0.5)*0.06), // granular sulfate evaporite
  26=>(0.42,(detail-0.5)*0.055), // compact mixed salt crust
  _=>return base
 };
 clamp(base*0.35+target*0.65+variation,0.0,1.0)
}

/// Seeded directional relief uses a global spherical axis and adds no noise samples.
fn material_directional_relief(d:Vec3,seed:u32,material:u8)->f64{
 let (frequency,amplitude,mode)=match material{
  12=>(18.0,0.006,1), // hydrocarbon dune ridges
  13=>(13.0,0.008,2), // long ice fracture troughs
  15=>(20.0,0.004,1), // volatile frost bands
  18=>(11.0,0.007,1), // lava-flow bands
  19=>(0.0,0.0,0), // smooth obsidian surface
  20=>(16.0,0.006,3), // aligned basalt ridges
  21=>(0.0,0.0,0), // compact quartz veins
  22=>(12.0,0.003,2), // iron alteration bands
  23=>(19.0,0.004,3), // sulfide fracture bands
  24=>(14.0,0.003,2), // carbonate bedding and solution grooves
  25=>(11.0,0.0025,2), // sulfate crust plates and shrinkage cracks
  26=>(17.0,0.0018,3), // compact salt-pan polygons
  _=>return 0.0
 };
 let axis_seed=seed.wrapping_add(material as u32*37);
 let raw=Vec3::new(hash(0,0,0,axis_seed)*2.0-1.0,hash(1,0,0,axis_seed)*2.0-1.0,hash(0,1,0,axis_seed)*2.0-1.0);
 let axis=normalize(raw);
 let phase=hash(3,5,7,axis_seed)*std::f64::consts::PI*2.0;
 let wave=(d.dot(axis)*frequency*std::f64::consts::PI+phase).sin();
 if mode==2{let ridge=smooth(0.82,0.98,1.0-wave.abs());(0.12-ridge)*amplitude}
 else if mode==3{let ridge=smooth(0.78,0.97,1.0-wave.abs());(ridge-0.1)*amplitude}
 else{wave*amplitude}
}

// Secondary alteration changes carbonate, iron-rich and sulfide-rich surface deposits.
fn mineral_weathering_factor(water_exposure:f64,atmospheric_weathering:f64,wind_activity:f64,ice_fraction:f64)->f64{
 let moisture=clamp(water_exposure*0.65+atmospheric_weathering*0.35,0.0,1.0);
 let exposure=clamp((1.0-ice_fraction*0.75)*(0.35+atmospheric_weathering*0.35+wind_activity*0.30),0.0,1.0);
 clamp(moisture*exposure,0.0,1.0)
}

// Evaporite crusts are fragile: liquid-water cycling dissolves them and wind abrasion removes exposed deposits.
fn evaporite_retention_factor(wet_exposure:f64,wind_activity:f64,ice_fraction:f64)->f64{
 let ice=clamp(ice_fraction,0.0,1.0);
 let wet_dissolution=clamp(wet_exposure*(1.0-ice*0.7),0.0,1.0);
 let aeolian_abrasion=clamp(wind_activity*(1.0-ice*0.55),0.0,1.0);
 clamp(1.0-wet_dissolution*0.48-aeolian_abrasion*0.58,0.18,1.0)
}

// Bounded secondary precipitation from transported weathering products.
fn secondary_precipitation_factor(weathering:f64,environmental_window:f64,source:f64,lens:f64,transport:f64)->f64{
 clamp(weathering*environmental_window*source*lens*(0.35+0.65*transport),0.0,1.0)
}

// Runoff and aeolian transport concentrate available silicate sediment in low-relief basins.
fn sediment_transport_factor(runoff:f64,wind:f64,source:f64,basin:f64)->f64{
 clamp((runoff*0.65+wind*0.35)*source*basin,0.0,1.0)
}

/// Seeded volcanic edifice with a summit caldera and raised collapse rim; reuses hash only.
fn volcanic_edifice_relief(d:Vec3,seed:u32)->(f64,f64,f64,f64){
 let axis_seed=seed.wrapping_add(2029);
 let y=hash(0,0,0,axis_seed)*1.4-0.7;
 let angle=hash(1,0,0,axis_seed)*std::f64::consts::PI*2.0;
 let radial=(1.0-y*y).sqrt();
 let axis=Vec3::new(angle.cos()*radial,y,angle.sin()*radial);
 let distance=(2.0-2.0*d.dot(axis)).max(0.0).sqrt();
 let normalized=distance/0.24;
 let flank=(1.0-normalized).max(0.0).powf(1.4);
 let caldera=1.0-smooth(0.015,0.09,normalized);
 let rim=smooth(0.045,0.075,normalized)*(1.0-smooth(0.10,0.14,normalized));
 let relief=flank*0.055-caldera*0.018+rim*0.012;
 (relief,caldera,rim,flank)
}

/// Seeded impact crater with a terraced wall, central uplift, raised rim and ejecta blanket.
/// The crater center and radius are hash-derived; no additional noise field is sampled.
fn impact_crater_relief(d:Vec3,seed:u32)->(f64,f64,f64,f64,f64){
 let axis_seed=seed.wrapping_add(2053);
 let y=hash(0,0,0,axis_seed)*1.3-0.65;
 let angle=hash(1,0,0,axis_seed)*std::f64::consts::PI*2.0;
 let radial=(1.0-y*y).sqrt();
 let axis=Vec3::new(angle.cos()*radial,y,angle.sin()*radial);
 let distance=(2.0-2.0*d.dot(axis)).max(0.0).sqrt();
 let radius=0.12+hash(2,0,0,axis_seed)*0.08;
 let normalized=distance/radius;
 let basin=1.0-smooth(0.52,0.96,normalized);
 let terrace=smooth(0.55,0.66,normalized)*(1.0-smooth(0.80,0.92,normalized));
 let rim=smooth(0.88,0.96,normalized)*(1.0-smooth(1.03,1.14,normalized));
 let ejecta=smooth(1.02,1.18,normalized)*(1.0-smooth(1.75,2.35,normalized));
 let central_peak=1.0-smooth(0.0,0.18,normalized);
 (basin,terrace,rim,ejecta,central_peak)
}

fn geology(d:Vec3,p:&SurfaceProfile,plate_set:&[Plate])->Sample{
 let seed=p.seed as u32;let macro_n=fbm(d.scale(3.1),seed,5);let regional=fbm(d.scale(11.0),seed.wrapping_add(31),4);
 let mut nearest=2.0;let mut second=2.0;let mut first=None;
 for plate in plate_set{let q=1.0-d.dot(plate.direction);if q<nearest{second=nearest;nearest=q;first=Some(*plate);}else if q<second{second=q;}}
 let boundary=1.0-smooth(0.006,0.055,second-nearest);let plate=first.unwrap_or(Plate{direction:d,elevation:0.0});
 let io_like_volcanism=p.volcanic_activity>0.85&&p.sulfur_fraction>0.25;
 let mut lava_flow=0.0;let mut lava_flow_edge=0.0;
 let volcanic_frequency=if io_like_volcanism{9.0}else{19.0};
 let volcanic=fbm(d.scale(volcanic_frequency),seed.wrapping_add(71),4)*p.volcanic_activity;
 let latitude=d.y.abs();
 let cold_retention=1.0-smooth(235.0,360.0,p.temperature_k);
 let volatile_retention=1.0-smooth(150.0,320.0,p.temperature_k)*(1.0-clamp(p.volatile_fraction,0.0,1.0));
 let frost=clamp(smooth(0.68,0.96,latitude)*(p.ice_fraction*(0.28+0.72*cold_retention)+p.water_fraction*0.06*cold_retention+p.volatile_fraction*0.04*volatile_retention),0.0,1.0);
 let atmospheric_weathering=clamp((1.0+p.pressure_pa.max(0.0)).log10()/7.0,0.0,1.0);
 // Composition-derived generator controls reuse existing fields and noise samples.
 // Moon keeps the exact prior values and its dedicated impact-weathering path.
 let impact_retention=if p.body_id=="moon"{p.age}else{clamp(p.age*(1.0-p.erosion*0.55)*(1.0-atmospheric_weathering*0.25),0.0,1.0)};
 let crustal_complexity=if p.body_id=="moon"{p.tectonic_activity}else{clamp(p.tectonic_activity*(0.55+p.silicate_fraction*0.3+p.iron_fraction*0.15),0.0,1.0)};
 let mineral_diversity=if p.body_id=="moon"{0.0}else{clamp(p.iron_fraction*0.35+p.sulfur_fraction*0.8+p.volatile_fraction*0.4+p.silicate_fraction*0.25,0.0,1.0)};
 let wind_activity=if p.body_id=="moon"{0.0}else{clamp(p.erosion*(0.25+atmospheric_weathering*0.75)*(1.0-p.ice_fraction*0.55),0.0,1.0)};
 let cryovolcanic_activity=if p.body_id=="moon"{p.volcanic_activity}else{clamp(p.volcanic_activity*0.25+p.tectonic_activity*p.ice_fraction*0.6+p.volatile_fraction*0.18,0.0,1.0)};
 let tectonic=boundary*crustal_complexity;
 let detail=fbm(d.scale(47.0),seed.wrapping_add(97),3);
 let material_province=fbm(d.scale(4.2),seed.wrapping_add(1981),4)*0.78+fbm(d.scale(8.4),seed.wrapping_add(1983),3)*0.22;
 // One world-space relief field at every LOD; varying octaves per tile creates parent/child edge cracks.
 let micro=fbm(d.scale(24.0),seed.wrapping_add(401),3);
 let mut height:f64;let mut color:[f64;3];let mut rough:f64;let mut material:u8;
 if p.kind=="oceanic"{
  let continental=smooth(-0.08,0.13,macro_n-0.48+plate.elevation+tectonic*0.09);let trench=boundary*boundary*p.tectonic_activity*0.11;let mountains=boundary.powf(0.7)*p.tectonic_activity*0.16;
  height=(macro_n-0.5)*0.18+(regional-0.5)*0.065+mountains-trench+volcanic*0.035;
  let land=[0.12+detail*0.12,0.22+detail*0.14,0.075+detail*0.05];let ocean=[0.006+regional*0.012,0.035+regional*0.035,0.12+regional*0.075];
  color=[0,1,2].map(|i|ocean[i]+(land[i]-ocean[i])*continental);rough=0.12+continental*0.76;material=if continental>0.5{2}else{3};
 }else if p.kind=="icy"||p.kind=="ice-giant"{
  let fracture=1.0-(fbm(d.scale(24.0),seed.wrapping_add(151),4)-0.5).abs()*2.0;
  // Narrow contour bands form one continuous spherical network, shared by every geodesic face.
  let crack_noise=fbm(d.scale(52.0),seed.wrapping_add(157),3);
  let crack_contour=1.0-(crack_noise-0.5).abs()*2.0;
  let crack_network=smooth(0.72,0.94,crack_contour)*clamp(p.ice_fraction,0.0,1.0)*(0.25+crustal_complexity*0.75);
  let crater_field=fbm(d.scale(7.5),seed.wrapping_add(163),5);
  let crater_basin=1.0-smooth(0.28,0.62,crater_field);let crater_rim=smooth(0.48,0.72,crater_field)*(1.0-smooth(0.76,0.94,crater_field));
  let ridge=1.0-(fbm(d.scale(38.0),seed.wrapping_add(173),4)*2.0-1.0).abs();
  let cryovolcanic=fbm(d.scale(16.0),seed.wrapping_add(181),4)*(p.volcanic_activity+cryovolcanic_activity*0.2);
  let ice=clamp(p.ice_fraction,0.0,1.0);let rock=clamp(p.silicate_fraction*0.72+p.iron_fraction*0.55,0.0,1.0);
  height=(macro_n-0.5)*(0.045+rock*0.05)+fracture*crustal_complexity*0.045+ridge*crustal_complexity*0.035
   -crater_basin*impact_retention*0.055+crater_rim*impact_retention*0.018+cryovolcanic*0.04-crack_network*0.009;
  let ice_tone=0.24+ice*0.48+detail*0.1;
  color=[ice_tone*(0.78+rock*0.22),ice_tone*(0.9-rock*0.18),ice_tone*(1.02-rock*0.3)];
  color=color.map(|value|value*(1.0-rock*0.38)+0.085*rock);
  color[0]=color[0]+(0.075-0.085)*rock;
  color[2]=color[2]+(0.095-0.085)*rock;
  let fracture_shade=clamp(fracture*crustal_complexity*0.42,0.0,1.0);
  color=color.map(|value|value*(1.0-fracture_shade*0.3)+0.035*fracture_shade);
  color=color.map(|value|value*(1.0-crack_network*0.58)+0.035*crack_network);
  let cryo_blend=clamp(cryovolcanic*0.16,0.0,1.0);
  color=[color[0]+(0.72-color[0])*cryo_blend,color[1]+(0.82-color[1])*cryo_blend,color[2]+(0.94-color[2])*cryo_blend];
  rough=clamp(0.24+(1.0-ice)*0.58+impact_retention*0.08+wind_activity*0.04+crack_network*0.18,0.0,1.0);
  // Cryovolcanic domes and frozen flow lobes are limited to ice-rich solid worlds.
  if p.kind=="icy" && p.ice_fraction>0.25 {
   let cryo_activity=clamp(cryovolcanic_activity*(0.35+0.65*ice)*(0.45+0.55*p.volatile_fraction+0.35*p.tectonic_activity),0.0,1.0);
   let cryo_phase=regional*5.2+macro_n*1.4;let cryo_fraction=cryo_phase-cryo_phase.floor();
   let cryo_dome=smooth(0.035,0.13,cryo_fraction)*(1.0-smooth(0.24,0.32,cryo_fraction));
   let cryo_flank=smooth(0.12,0.22,cryo_fraction)*(1.0-smooth(0.32,0.42,cryo_fraction));
   let cryo_vent=smooth(0.27,0.31,cryo_fraction)*(1.0-smooth(0.34,0.39,cryo_fraction));
   let cryo_flow=smooth(0.46,0.56,cryo_fraction)*(1.0-smooth(0.72,0.84,cryo_fraction));
   let cryo_toe=smooth(0.82,0.88,cryo_fraction)*(1.0-smooth(0.94,0.99,cryo_fraction));
   let dome_relief=cryo_activity*(cryo_dome*0.0062+cryo_flank*0.0024-cryo_vent*0.0011);
   let flow_relief=cryo_activity*(cryo_flow*0.0028+cryo_toe*0.0014);
   height+=dome_relief+flow_relief;
   let dome_blend=clamp(cryo_activity*(cryo_dome+cryo_flank*0.55)*0.16,0.0,0.12);
   let flow_blend=clamp(cryo_activity*(cryo_flow+cryo_toe*0.6)*0.18,0.0,0.14);
   let dome_tone=[0.72,0.83,0.94];let flow_tone=[0.62,0.76,0.89];
   color=[0,1,2].map(|i|color[i]*(1.0-dome_blend)+dome_tone[i]*dome_blend);
   color=[0,1,2].map(|i|color[i]*(1.0-flow_blend)+flow_tone[i]*flow_blend);
   rough=clamp(rough+cryo_activity*(cryo_dome*0.055+cryo_flow*0.075+cryo_toe*0.045),0.0,1.0);
  }
  material=4;
 }else if p.kind=="volcanic"{
  let lava_frequency=if io_like_volcanism{7.0}else{13.0};
  let lava=smooth(0.62,0.86,fbm(d.scale(lava_frequency),seed.wrapping_add(181),5)+volcanic*0.4);
  let flow_noise=fbm(d.scale(lava_frequency*2.4),seed.wrapping_add(189),3);
  let flow_channel=(1.0-(flow_noise-0.5).abs()*2.0);
  let flow=smooth(0.42,0.82,flow_channel+volcanic*0.28)*volcanic;
  let flow_signal=flow_channel+volcanic*0.28;
  lava_flow=smooth(0.62,0.84,flow_signal)*volcanic;
  lava_flow_edge=smooth(0.38,0.54,flow_signal)*(1.0-smooth(0.54,0.7,flow_signal))*volcanic;
  let sulfur=clamp(p.sulfur_fraction*1.4,0.0,1.0);
  height=(macro_n-0.5)*0.08+volcanic*0.16+boundary*0.035+flow*0.012;
  color=[0.13+lava*0.48+flow*0.22+sulfur*0.12,0.09+lava*0.17+flow*0.12+sulfur*0.11,0.055+lava*0.04+flow*0.025+sulfur*0.02];
  let (edifice_relief,caldera,rim,flank)=volcanic_edifice_relief(d,seed);
   let edifice_activity=clamp(p.volcanic_activity,0.0,1.0);
   height+=lava_flow*0.006-lava_flow_edge*0.0015+edifice_relief*edifice_activity;
   color[0]=clamp(color[0]-caldera*edifice_activity*0.075+rim*edifice_activity*0.055,0.0,1.0);
   color[1]=clamp(color[1]-caldera*edifice_activity*0.065+rim*edifice_activity*0.028,0.0,1.0);
   color[2]=clamp(color[2]-caldera*edifice_activity*0.055+rim*edifice_activity*0.012,0.0,1.0);
   rough=clamp(0.58-flow*0.22+lava_flow_edge*0.12-lava_flow*0.08+rim*0.12+flank*0.035,0.0,1.0);material=5;
 }else{
  let mountains=(1.0-(fbm(d.scale(8.0),seed.wrapping_add(211),5)-0.5).abs()*2.0).powi(2);
  let crater=1.0-smooth(0.18,0.42,fbm(d.scale(9.0),seed.wrapping_add(223),4));
  height=(macro_n-0.5)*0.13+mountains*crustal_complexity*0.16-crater*impact_retention*(0.075-0.018*atmospheric_weathering)+volcanic*0.035;
  let oxide=clamp(p.iron_fraction*0.75+detail*0.2,0.0,1.0);let hydration=clamp(p.water_fraction*0.16+p.volatile_fraction*0.12,0.0,1.0);
  color=[0.22+oxide*0.35+regional*0.08+hydration*0.035,0.19+oxide*0.12+detail*0.05+hydration*0.045,0.16+detail*0.04+hydration*0.055];
  rough=clamp(0.82-atmospheric_weathering*0.18,0.0,1.0);material=1;
 }
 if p.kind=="desert"{let dune=fbm(Vec3::new(d.x*55.0,d.y*13.0,d.z*55.0),seed.wrapping_add(241),3);height+=(dune-0.5)*(0.04+wind_activity*0.06);color=[0.48+dune*(0.16+wind_activity*0.08),0.27+dune*(0.11+wind_activity*0.04),0.12+dune*0.07];rough=clamp(0.90+wind_activity*0.1,0.0,1.0);material=6;}
 if p.kind!="gas-giant"&&p.kind!="ice-giant"&&frost>0.02{
  color=[color[0]+(0.84-color[0])*frost,color[1]+(0.9-color[1])*frost,color[2]+(0.96-color[2])*frost];
  height*=1.0-frost*0.3;rough=rough*(1.0-frost)+0.32*frost;material=4;
 }
 height*=clamp(1.0-p.erosion*0.55,0.2,1.2)*clamp(1.0-atmospheric_weathering*0.12,0.75,1.0)*clamp((9.81/p.gravity_m_s2.max(0.15)).sqrt(),0.45,1.7);
 height+=(micro-0.5)*0.003;
 let micro_tone=(micro-0.5)*0.055;
 color=color.map(|value|clamp(value*(1.0+micro_tone),0.0,1.0));
 rough=clamp(rough+(micro-0.5)*0.045,0.0,1.0);
 height+=(detail-0.5)*0.006;
 let mut terrain_mask=0.0;
 if p.kind!="gas-giant"&&p.kind!="ice-giant" {
  let (varied_height,terrain_rough,mask)=terrain_variation(d,p,seed,height);
  terrain_mask=mask;
  height=varied_height;
  rough=clamp(rough*(1.0-terrain_mask*0.22)+terrain_rough*terrain_mask*0.22,0.0,1.0);
  // Non-Moon airless rocky and icy bodies retain prominent impact structures.
  if p.body_id!="moon" && (p.kind=="rocky"||p.kind=="icy"||p.kind=="desert") {
   let impact_activity=clamp(impact_retention*(1.0-smooth(500.0,50000.0,p.pressure_pa))*(1.0-p.erosion*0.45),0.0,1.0);
   if impact_activity>0.025 {
    let (basin,terrace,rim,ejecta,central_peak)=impact_crater_relief(d,seed);
    height+=impact_activity*(-basin*0.010+terrace*0.0016+rim*0.0035+ejecta*0.0018+central_peak*0.0028);
    let icy_crust=p.kind=="icy";
    let floor_tone=if icy_crust{[0.24,0.29,0.36]}else{[0.20,0.17,0.14]};
    let rim_tone=if icy_crust{[0.68,0.76,0.86]}else{[0.48,0.39,0.30]};
    let ejecta_tone=if icy_crust{[0.56,0.65,0.76]}else{[0.39,0.31,0.24]};
    let floor_blend=clamp(impact_activity*basin*0.12,0.0,0.12);
    let rim_blend=clamp(impact_activity*(rim+terrace*0.55+central_peak*0.35)*0.16,0.0,0.16);
    let ejecta_blend=clamp(impact_activity*ejecta*0.18,0.0,0.14);
    color=[0,1,2].map(|i|color[i]*(1.0-floor_blend)+floor_tone[i]*floor_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-rim_blend)+rim_tone[i]*rim_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-ejecta_blend)+ejecta_tone[i]*ejecta_blend);
    rough=clamp(rough+impact_activity*(basin*0.045+terrace*0.035+rim*0.065+ejecta*0.035),0.0,1.0);
   }
  }
  // Stable material IDs: 11 sulfur deposit, 12 hydrocarbon liquid, 13 volatile ice,
  // 14 iron-rich deposit, 15 cryogenic frost, 16 fractured/impact terrain,
  // 17 vegetation (explicit life profile), 18 exposed magma, 19 cooled obsidian.
  // Sedimentary beds are restricted to weathered, silicate-rich rocky hosts.
  // Broad body-space contours create exposed layers without tile-local or extra FBM sampling.
  let sedimentary_host=(p.kind=="rocky"||p.kind=="oceanic"||p.kind=="desert")
   &&p.silicate_fraction>0.35&&p.ice_fraction<0.45&&p.volcanic_activity<0.58;
  if sedimentary_host {
   let sediment_activity=clamp((p.water_fraction*0.48+atmospheric_weathering*0.30+p.erosion*0.22)
    *clamp((p.silicate_fraction-0.25)/0.65,0.0,1.0),0.0,1.0);
   // Existing body-space fields vary bed thickness and resistance without tile-local noise.
   let strata_thickness=clamp(0.82+(macro_n-0.5)*0.34+(regional-0.5)*0.22+(terrain_mask-0.5)*0.16,0.62,1.18);
   let strata_strength=clamp(0.84+(regional-0.5)*0.24+(terrain_mask-0.5)*0.18+p.tectonic_activity*0.12,0.68,1.12);
   let strata_phase=macro_n*7.0+regional*0.85;
   let strata_fraction=strata_phase-strata_phase.floor();
   let strata_ridge=1.0-(strata_fraction-0.5).abs()*2.0;
   let strata_band=smooth(0.805-0.105*strata_thickness,0.805+0.105*strata_thickness,strata_ridge);
   let strata_step=smooth(0.43,0.57,strata_fraction);
   let strata_riser=smooth(0.44,0.49,strata_fraction)*(1.0-smooth(0.51,0.56,strata_fraction));
   let strata_lens=smooth(0.54,0.76,regional)*(0.35+0.65*smooth(0.22,0.58,macro_n));
   let strata_exposure=sediment_activity*(0.08+strata_lens*0.92)*(0.12+smooth(0.12,0.52,terrain_mask+p.erosion*0.28)*0.88);
   // Iron/sulfur-rich beds read warmer; hydrated and volatile-rich beds stay cooler.
   // Pigment contrast is stronger on exposed strata without introducing new noise samples.
   let iron_oxide=clamp(p.iron_fraction*0.85,0.0,1.0);
   let sulfur_mineral=clamp(p.sulfur_fraction*1.8,0.0,1.0);
   let silicate_mineral=clamp(p.silicate_fraction*0.75,0.0,1.0);
   let bed_tone=[0.075+p.iron_fraction*0.11+p.sulfur_fraction*0.075+iron_oxide*0.045+sulfur_mineral*0.025,
    0.045+p.water_fraction*0.075+p.silicate_fraction*0.025+sulfur_mineral*0.045+silicate_mineral*0.012,
    0.028+p.volatile_fraction*0.075+p.water_fraction*0.025+silicate_mineral*0.025-iron_oxide*0.012];
   // Silicate/iron/sulfur-rich beds resist erosion; hydrated/volatile-rich beds weather faster.
   // The smooth alternating layer term represents compacted versus weaker sediment packages.
   let strata_hardness=clamp(0.28+p.silicate_fraction*0.34+p.iron_fraction*0.22
    +p.sulfur_fraction*0.16-p.water_fraction*0.18-p.volatile_fraction*0.14,0.0,1.0);
   let layer_hardness=clamp(strata_hardness+(strata_step-0.5)*0.32+(strata_strength-1.0)*0.18,0.0,1.0);
   let resistance_scale=0.55+layer_hardness*0.9;
   // Erosion rounds weak beds first; compact, iron-rich layers preserve sharper scarps.
   let strata_erosion=clamp(p.erosion*(1.0-layer_hardness),0.0,1.0);
   let scarp_persistence=1.0-strata_erosion*0.72;
   let strata_scarp=strata_riser*strata_exposure*smooth(0.18,0.62,terrain_mask+p.erosion*0.36)*resistance_scale*scarp_persistence;
   height+=(strata_step-0.5)*0.0018*strata_exposure*resistance_scale*strata_thickness*scarp_persistence
    +strata_scarp*0.0032*strata_strength;
   let strata_pigment=strata_band*strata_exposure*(0.22+(1.0-layer_hardness)*0.08)*(0.9+strata_thickness*0.1);
   color=[0,1,2].map(|i|color[i]*(1.0-strata_pigment)+bed_tone[i]*strata_pigment);
   // Weak, moisture-exposed beds fade toward a muted weathered mineral tone.
   let weathering_moisture=clamp(p.water_fraction*0.65+atmospheric_weathering*0.35,0.0,1.0);
   let strata_weathering=clamp(strata_erosion*(0.35+weathering_moisture*0.65),0.0,1.0);
   let weathered_tone=[0.38-weathering_moisture*0.06,0.31-weathering_moisture*0.015,0.23+weathering_moisture*0.025];
   let weathering_blend=strata_band*strata_exposure*strata_weathering*0.24;
   color=[0,1,2].map(|i|color[i]*(1.0-weathering_blend)+weathered_tone[i]*weathering_blend);
   color=color.map(|value|value*(1.0-strata_scarp*0.12*strata_strength));
   rough=clamp(rough+strata_exposure*(strata_band*0.15-0.02)
    +(1.0-layer_hardness)*strata_band*strata_exposure*0.08+strata_erosion*strata_exposure*0.035+strata_scarp*0.14*strata_strength+weathering_blend*0.12,0.0,1.0);
   // Alluvial and aeolian sediment gathers in broad lowlands and along convergent drainage bands.
   let runoff=clamp(p.water_fraction*(1.0-p.ice_fraction*0.8)*smooth(245.0,330.0,p.temperature_k)
    *smooth(611.0,12000.0,p.pressure_pa),0.0,1.0);
   let lowland=1.0-smooth(0.035,0.24,height.abs());
   let drainage=1.0-(regional-0.5).abs()*2.0;
   let basin_lens=smooth(0.38,0.7,macro_n)*(0.3+0.7*lowland)
    *(0.28+0.72*smooth(0.48,0.82,drainage));
   let sediment_source=clamp(p.silicate_fraction*0.72+p.iron_fraction*0.18+p.volatile_fraction*0.10,0.0,1.0);
   let alluvial=sediment_transport_factor(runoff,wind_activity,sediment_source,basin_lens)
    *sediment_activity;
   if alluvial>0.035 {
    let deposit_blend=clamp(alluvial*0.34,0.0,0.24);
    let sediment_tone=[0.46+p.iron_fraction*0.10,0.34+p.water_fraction*0.035,0.23+p.volatile_fraction*0.035];
    color=[0,1,2].map(|i|color[i]*(1.0-deposit_blend)+sediment_tone[i]*deposit_blend);
    height+=alluvial*0.0022*(0.65+lowland*0.35);
    rough=clamp(rough+alluvial*0.09-deposit_blend*0.025,0.0,1.0);
    if alluvial>0.16&&material!=3&&material!=4&&material!=5&&material!=11&&material!=12&&material!=13&&material!=17&&material!=18&&material!=19 { material=6; }
   }
   // Fluvial landform proxy: continuous body-space channel bands, not a simulated flow network.
   let channel_core=smooth(0.72,0.90,drainage)*(1.0-smooth(0.96,0.995,drainage));
   let channel_banks=smooth(0.50,0.72,drainage)*(1.0-smooth(0.90,0.97,drainage));
   let fluvial_activity=runoff*sediment_activity*clamp(0.35+p.erosion*0.65,0.0,1.0);
   let channel=channel_core*fluvial_activity*(0.25+0.75*lowland);
   if channel>0.012 {
    let incision=channel*0.0034;
    height-=incision;
    height+=channel_banks*fluvial_activity*0.00065;
    let channel_blend=clamp(channel*0.22,0.0,0.16);
    let channel_tone=[0.16+p.iron_fraction*0.035,0.145+p.water_fraction*0.025,0.12+p.volatile_fraction*0.025];
    color=[0,1,2].map(|i|color[i]*(1.0-channel_blend)+channel_tone[i]*channel_blend);
    rough=clamp(rough+channel*0.035-channel_banks*fluvial_activity*0.018,0.0,1.0);
   }
   // Low-gradient channel mouths broaden into depositional delta fans.
   let delta_fan=channel_core*basin_lens*fluvial_activity*(0.20+0.80*lowland);
   if delta_fan>0.018 {
    let delta_blend=clamp(delta_fan*0.18,0.0,0.12);
    let delta_tone=[0.48+p.iron_fraction*0.08,0.36+p.water_fraction*0.04,0.25+p.volatile_fraction*0.03];
    color=[0,1,2].map(|i|color[i]*(1.0-delta_blend)+delta_tone[i]*delta_blend);
    height+=delta_fan*0.0015;
    rough=clamp(rough+delta_fan*0.045-delta_blend*0.02,0.0,1.0);
   }
   // Alluvial fans form at slope breaks away from permanent shoreline mouths.
   let fan_source=sediment_source*runoff*sediment_activity*(0.25+0.75*clamp(p.erosion+tectonic*0.25,0.0,1.0))*(1.0-p.ice_fraction*0.8);
   let fan_phase=regional*4.9+macro_n*1.3;let fan_fraction=fan_phase-fan_phase.floor();
   let fan_apex=smooth(0.05,0.16,fan_fraction)*(1.0-smooth(0.20,0.28,fan_fraction));
   let fan_lobe=smooth(0.24,0.34,fan_fraction)*(1.0-smooth(0.58,0.68,fan_fraction));
   let fan_toe=smooth(0.66,0.76,fan_fraction)*(1.0-smooth(0.90,0.98,fan_fraction));
   let alluvial_fan=fan_source*(0.25+0.75*lowland)*(fan_apex*0.55+fan_lobe*0.85+fan_toe*0.45);
   if alluvial_fan>0.014 {
    height+=alluvial_fan*(fan_apex*0.0010+fan_lobe*0.0028+fan_toe*0.0012);
    let fan_blend=clamp(alluvial_fan*0.20,0.0,0.15);
    let fan_tone=[0.47+p.iron_fraction*0.09,0.35+p.water_fraction*0.035,0.24+p.volatile_fraction*0.035];
    color=[0,1,2].map(|i|color[i]*(1.0-fan_blend)+fan_tone[i]*fan_blend);
    rough=clamp(rough+alluvial_fan*0.065-fan_blend*0.025,0.0,1.0);
   }
   // Coastal abrasion and sorted beach sediment share the global continental contour.
   // This is a bounded shoreline proxy, not a wave or tide simulation.
   let shoreline_signal=macro_n-0.48+plate.elevation+tectonic*0.09;
   let shoreline_band=smooth(-0.025,0.035,shoreline_signal)*(1.0-smooth(0.13,0.24,shoreline_signal));
   let liquid_water_window=clamp(p.water_fraction*(1.0-p.ice_fraction)*smooth(245.0,278.0,p.temperature_k)
    *(1.0-smooth(360.0,390.0,p.temperature_k))*smooth(611.0,8000.0,p.pressure_pa),0.0,1.0);
   let wave_exposure=clamp(0.25+0.75*wind_activity,0.0,1.0);
   let coastal_source=clamp(p.silicate_fraction*0.58+p.iron_fraction*0.18+p.volatile_fraction*0.08,0.0,1.0);
   let coastal_abrasion=shoreline_band*liquid_water_window*clamp(p.erosion,0.0,1.0)*(0.3+0.7*wave_exposure);
   let beach_sorting=shoreline_band*liquid_water_window*sediment_activity*coastal_source
    *(0.3+0.7*smooth(0.42,0.78,drainage))*(1.0-wave_exposure*0.35);
   if coastal_abrasion>0.008||beach_sorting>0.008 {
    height-=coastal_abrasion*0.0016;
    height+=beach_sorting*0.0018;
    let abrasion_blend=clamp(coastal_abrasion*0.12,0.0,0.09);
    let beach_blend=clamp(beach_sorting*0.22,0.0,0.16);
    let beach_tone=[0.49+p.iron_fraction*0.07,0.38+p.water_fraction*0.035,0.27+p.volatile_fraction*0.03];
    color=[0,1,2].map(|i|color[i]*(1.0-abrasion_blend)+[0.34,0.36,0.37][i]*abrasion_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-beach_blend)+beach_tone[i]*beach_blend);
    rough=clamp(rough+coastal_abrasion*0.045-beach_sorting*0.055,0.0,1.0);
    if beach_sorting>0.12&&material!=3&&material!=4&&material!=5&&material!=11&&material!=12&&material!=13&&material!=17&&material!=18&&material!=19 { material=6; }
   }
   // Karst dissolution: carbonate-hosted closed depressions, solution grooves and subtle sinkhole rims.
   // The pattern is conditioned by liquid-water availability, runoff and existing limestone material.
   let karst_host=if material==24 {1.0}else{0.0};
   let karst_water=runoff*p.water_fraction*(1.0-p.ice_fraction*0.75)*smooth(248.0,278.0,p.temperature_k)
    *(1.0-smooth(355.0,390.0,p.temperature_k))*smooth(611.0,8000.0,p.pressure_pa);
   let karst_activity=karst_host*karst_water*clamp(p.erosion,0.0,1.0)*(0.35+0.65*sediment_activity);
   let karst_phase=regional*5.0+macro_n*1.7;
   let karst_fraction=karst_phase-karst_phase.floor();
   let karst_doline=smooth(0.08,0.20,karst_fraction)*(1.0-smooth(0.42,0.58,karst_fraction));
   let karst_rim=smooth(0.48,0.56,karst_fraction)*(1.0-smooth(0.66,0.76,karst_fraction));
   let karst_solution=smooth(0.72,0.86,drainage)*(1.0-smooth(0.94,0.99,drainage));
   let karst_basin=karst_doline*(0.35+0.65*basin_lens);
   let karst_collapse=karst_activity*karst_basin;
   let karst_rim_deposit=karst_activity*karst_rim*(0.25+0.75*lowland);
   let karst_lapiaz=karst_activity*karst_solution*(0.25+0.75*p.erosion);
   if karst_activity>0.018 {
    height-=karst_collapse*0.0042;
    height+=karst_rim_deposit*0.0011;
    height-=karst_lapiaz*0.0014;
    let karst_blend=clamp((karst_collapse+karst_lapiaz)*0.12,0.0,0.14);
    let karst_tone=[0.38+p.iron_fraction*0.045,0.39+p.silicate_fraction*0.035,0.36+p.volatile_fraction*0.025];
    color=[0,1,2].map(|i|color[i]*(1.0-karst_blend)+karst_tone[i]*karst_blend);
    rough=clamp(rough+karst_collapse*0.075+karst_lapiaz*0.095-karst_rim_deposit*0.025,0.0,1.0);
   }
  }
  // Extensional tectonic proxy: rift grabens and paired horst shoulders follow plate-boundary stress.
  // This is a deterministic relief accent, not a full plate-kinematics solver.
  if p.kind=="rocky"||p.kind=="oceanic"||p.kind=="desert" {
   let rift_activity=boundary*crustal_complexity*clamp(p.tectonic_activity,0.0,1.0)
    *(0.35+0.65*clamp(p.silicate_fraction,0.0,1.0));
   let rift_phase=macro_n*8.0+regional*1.35;
   let rift_fraction=rift_phase-rift_phase.floor();
   let rift_offset=(rift_fraction-0.5).abs();
   let graben_core=1.0-smooth(0.025,0.12,rift_offset);
   let horst_shoulders=smooth(0.12,0.19,rift_offset)*(1.0-smooth(0.22,0.31,rift_offset));
   let graben=graben_core*rift_activity;
   let horst=horst_shoulders*rift_activity;
   if rift_activity>0.025 {
    height-=graben*0.0042;
    height+=horst*0.0021;
    let rift_blend=clamp(graben*0.16,0.0,0.12);
    let horst_blend=clamp(horst*0.12,0.0,0.09);
    let rift_tone=[0.19+p.iron_fraction*0.025,0.17+p.silicate_fraction*0.02,0.15+p.volatile_fraction*0.02];
    let horst_tone=[0.43+p.iron_fraction*0.045,0.35+p.silicate_fraction*0.035,0.27+p.volatile_fraction*0.025];
    color=[0,1,2].map(|i|color[i]*(1.0-rift_blend)+rift_tone[i]*rift_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-horst_blend)+horst_tone[i]*horst_blend);
    rough=clamp(rough+graben*0.055+horst*0.035,0.0,1.0);
   }
  }
  // Glacial geomorphology proxy: broad ice-scoured troughs and marginal moraine ridges.
  // It reuses the global drainage contour and climate/composition fields; no flow solver is implied.
  if (p.kind=="rocky"||p.kind=="oceanic"||p.kind=="desert") && p.ice_fraction>0.08 {
   let glacial_drainage=1.0-(regional-0.5).abs()*2.0;
   let glacial_lowland=1.0-smooth(0.035,0.24,height.abs());
   let glacial_activity=clamp(p.ice_fraction*cold_retention*(0.25+p.erosion*0.75)
    *(0.35+0.65*clamp(p.silicate_fraction,0.0,1.0)),0.0,1.0);
   let glacial_trough=smooth(0.38,0.66,glacial_drainage)*(1.0-smooth(0.90,0.98,glacial_drainage));
   let moraine_ridge=smooth(0.25,0.43,glacial_drainage)*(1.0-smooth(0.52,0.66,glacial_drainage));
   let glacial_scour=glacial_trough*glacial_activity*(0.35+0.65*glacial_lowland);
   let moraine=moraine_ridge*glacial_activity*(0.3+0.7*glacial_lowland);
   if glacial_activity>0.035 {
    height-=glacial_scour*0.0038;
    height+=moraine*0.0015;
    let scour_blend=clamp(glacial_scour*0.18,0.0,0.14);
    let moraine_blend=clamp(moraine*0.20,0.0,0.16);
    let glacial_tone=[0.47,0.52,0.56];
    let moraine_tone=[0.40+p.iron_fraction*0.035,0.38+p.silicate_fraction*0.025,0.34+p.volatile_fraction*0.02];
    color=[0,1,2].map(|i|color[i]*(1.0-scour_blend)+glacial_tone[i]*scour_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-moraine_blend)+moraine_tone[i]*moraine_blend);
    rough=clamp(rough+glacial_scour*0.045+moraine*0.065,0.0,1.0);
   }
  }
  // Periglacial frost-weathering proxy: freeze-thaw cracking and downslope talus reuse existing global fields.
  // It is strongest near the seasonal freezing window, not on permanently frozen ice-sheet surfaces.
  if p.kind=="rocky"||p.kind=="oceanic"||p.kind=="desert" {
   let freeze_thaw_window=smooth(238.0,258.0,p.temperature_k)*(1.0-smooth(278.0,292.0,p.temperature_k));
   let available_moisture=clamp(p.water_fraction*0.72+p.ice_fraction*0.28,0.0,1.0);
   let ice_sheet_suppression=1.0-smooth(0.58,0.90,p.ice_fraction)*0.55;
   let frost_weathering_activity=freeze_thaw_window*available_moisture*clamp(p.erosion,0.0,1.0)
    *clamp(p.silicate_fraction,0.0,1.0)*ice_sheet_suppression;
   let frost_fracture_band=smooth(0.36,0.68,1.0-(regional-0.5).abs()*2.0);
   let frost_drainage=1.0-(regional-0.5).abs()*2.0;
   let frost_lowland=1.0-smooth(0.035,0.24,height.abs());
   let talus_foot=smooth(0.22,0.44,frost_drainage)*(1.0-smooth(0.58,0.76,frost_drainage));
   let frost_shatter=frost_fracture_band*frost_weathering_activity*(0.35+0.65*terrain_mask);
   let talus_deposit=talus_foot*frost_weathering_activity*(0.25+0.75*frost_lowland);
   if frost_weathering_activity>0.018 {
    height-=frost_shatter*0.0012;
    height+=talus_deposit*0.00085;
    let fracture_blend=clamp(frost_shatter*0.16,0.0,0.12);
    let talus_blend=clamp(talus_deposit*0.18,0.0,0.13);
    let frost_tone=[0.43,0.45,0.44];
    let talus_tone=[0.37+p.iron_fraction*0.04,0.34+p.silicate_fraction*0.04,0.30+p.volatile_fraction*0.03];
    color=[0,1,2].map(|i|color[i]*(1.0-fracture_blend)+frost_tone[i]*fracture_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-talus_blend)+talus_tone[i]*talus_blend);
    rough=clamp(rough+frost_shatter*0.055+talus_deposit*0.045,0.0,1.0);
   }
  }
  // Aeolian dunes: asymmetric stoss slopes and narrow lee slip-faces reuse global fields.
  // Atmospheric transport is bounded by the existing wind proxy; no extra noise or flow solver is added.
  if (p.kind=="rocky"||p.kind=="oceanic"||p.kind=="desert") && p.body_id!="moon" {
   let dune_source=clamp(p.silicate_fraction*0.72+p.iron_fraction*0.18+p.volatile_fraction*0.10,0.0,1.0);
   let dune_activity=wind_activity*dune_source*(1.0-p.water_fraction*0.65)*(1.0-p.ice_fraction*0.65);
   let dune_phase=regional*7.0+macro_n*1.35;
   let dune_fraction=dune_phase-dune_phase.floor();
   let dune_stoss=smooth(0.06,0.72,dune_fraction);
   let dune_lee=smooth(0.72,0.79,dune_fraction)*(1.0-smooth(0.88,0.97,dune_fraction));
   let dune_swale=smooth(0.08,0.22,dune_fraction)*(1.0-smooth(0.34,0.48,dune_fraction));
   let dune_crest=dune_lee*(0.35+0.65*dune_stoss);
   let dune_deposit=dune_activity*(dune_crest*0.85+dune_stoss*0.15);
   let dune_deflation=dune_activity*dune_swale;
   if dune_activity>0.025 {
    height+=dune_deposit*0.0032-dune_deflation*0.0011;
    let dune_blend=clamp(dune_deposit*0.24,0.0,0.18);
    let dune_tone=[0.56+p.iron_fraction*0.08,0.43+p.volatile_fraction*0.06,0.29+p.silicate_fraction*0.035];
    color=[0,1,2].map(|i|color[i]*(1.0-dune_blend)+dune_tone[i]*dune_blend);
    rough=clamp(rough+dune_activity*0.055-dune_crest*dune_activity*0.025,0.0,1.0);
    if dune_deposit>0.16&&material!=3&&material!=4&&material!=5&&material!=11&&material!=12&&material!=13&&material!=17&&material!=18&&material!=19 { material=6; }
   }
  }
  // Yardangs: wind-aligned abrasion ridges and intervening deflation grooves on dry rocky terrain.
  if (p.kind=="rocky"||p.kind=="desert") && p.body_id!="moon" {
   let yardang_source=clamp(p.silicate_fraction*0.72+p.iron_fraction*0.18+p.volatile_fraction*0.10,0.0,1.0);
   let yardang_activity=wind_activity*yardang_source*clamp(p.erosion,0.0,1.0)*(1.0-p.water_fraction*0.75)*(1.0-p.ice_fraction*0.85);
   let wind_angle=hash(3,1,7,seed.wrapping_add(2063))*std::f64::consts::PI*2.0;
   let crosswind=d.x*wind_angle.cos()+d.z*wind_angle.sin();
   let wind_wave=(crosswind*58.0+regional*2.1+macro_n*0.8).sin().abs();
   let yardang_ridge=smooth(0.84,0.99,1.0-wind_wave);
   let yardang_swale=smooth(0.84,0.99,wind_wave);
   if yardang_activity>0.018 {
    height+=yardang_activity*(yardang_ridge*0.0026-yardang_swale*0.0011);
    let ridge_blend=clamp(yardang_activity*yardang_ridge*0.16,0.0,0.12);
    let swale_blend=clamp(yardang_activity*yardang_swale*0.12,0.0,0.10);
    let ridge_tone=[0.57+p.iron_fraction*0.07,0.43+p.volatile_fraction*0.05,0.29+p.silicate_fraction*0.035];
    let swale_tone=[0.27+p.iron_fraction*0.045,0.24+p.silicate_fraction*0.035,0.21+p.volatile_fraction*0.025];
    color=[0,1,2].map(|i|color[i]*(1.0-ridge_blend)+ridge_tone[i]*ridge_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-swale_blend)+swale_tone[i]*swale_blend);
    rough=clamp(rough+yardang_ridge*yardang_activity*0.055+yardang_swale*yardang_activity*0.025,0.0,1.0);
   }
  }
  // Mass wasting: slope failure scarps, downslope slide tracks and rockfall aprons.
  // A bounded geomorphic proxy reuses terrain, tectonic, climate and gravity fields.
  if (p.kind=="rocky"||p.kind=="oceanic"||p.kind=="desert") && p.body_id!="moon" {
   let gravity_factor=clamp((p.gravity_m_s2.max(0.15)/9.81).sqrt(),0.45,1.7);
   let slope_driver=clamp(terrain_mask*0.52+tectonic*0.28+p.erosion*0.20,0.0,1.0);
   let water_weakening=clamp(p.water_fraction*0.55+p.ice_fraction*0.18,0.0,1.0);
   let mass_wasting_activity=clamp(slope_driver*(0.25+0.75*p.erosion)*gravity_factor
    *(0.72+water_weakening*0.55)*(0.55+0.45*p.silicate_fraction),0.0,1.0);
   let failure_phase=regional*6.0+macro_n*1.1;
   let failure_fraction=failure_phase-failure_phase.floor();
   let head_scarp=smooth(0.08,0.18,failure_fraction)*(1.0-smooth(0.24,0.34,failure_fraction));
   let slide_track=smooth(0.30,0.40,failure_fraction)*(1.0-smooth(0.62,0.72,failure_fraction));
   let toe_lobe=smooth(0.74,0.83,failure_fraction)*(1.0-smooth(0.92,0.98,failure_fraction));
   let slope_exposure=smooth(0.34,0.68,slope_driver+tectonic*0.12);
   let failure=mass_wasting_activity*slope_exposure;
   let scarp_cut=failure*head_scarp;
   let debris_transport=failure*slide_track*(0.35+0.65*water_weakening);
   let rockfall_apron=failure*toe_lobe*(0.35+0.65*clamp(p.erosion+p.ice_fraction*0.25,0.0,1.0));
   if failure>0.018 {
    height-=scarp_cut*0.00165+debris_transport*0.00042;
    height+=rockfall_apron*0.00175;
    let scarp_blend=clamp(scarp_cut*0.16,0.0,0.12);
    let debris_blend=clamp((debris_transport+rockfall_apron)*0.15,0.0,0.14);
    let scarp_tone=[0.30+p.iron_fraction*0.06,0.29+p.silicate_fraction*0.05,0.27+p.volatile_fraction*0.035];
    let debris_tone=[0.39+p.iron_fraction*0.045,0.35+p.silicate_fraction*0.045,0.31+p.volatile_fraction*0.03];
    color=[0,1,2].map(|i|color[i]*(1.0-scarp_blend)+scarp_tone[i]*scarp_blend);
    color=[0,1,2].map(|i|color[i]*(1.0-debris_blend)+debris_tone[i]*debris_blend);
    rough=clamp(rough+scarp_cut*0.07+debris_transport*0.045+rockfall_apron*0.085,0.0,1.0);
   }
  }
  let sulfur_deposit_frequency=if io_like_volcanism{7.0}else{17.0};
  if p.sulfur_fraction>0.12 && material_province*0.72+fbm(d.scale(sulfur_deposit_frequency),seed.wrapping_add(1901),3)*0.28>0.62 { material=11; }
  else if p.volatile_fraction>0.12 && p.temperature_k>=88.0 && p.temperature_k<=100.0 && material_province*0.72+fbm(d.scale(9.0),seed.wrapping_add(1913),3)*0.28>0.58 { material=12; }
  else if p.ice_fraction>0.35 && p.temperature_k<180.0 && material_province*0.72+fbm(d.scale(22.0),seed.wrapping_add(1921),3)*0.28>0.68 { material=13; }
  else if p.iron_fraction>0.35 && material_province*0.72+fbm(d.scale(25.0),seed.wrapping_add(1931),3)*0.28>0.72 { material=14; }
  else if p.volatile_fraction>0.3 && p.temperature_k<120.0 && material_province*0.72+fbm(d.scale(14.0),seed.wrapping_add(1949),3)*0.28>0.66 { material=15; }
  else if terrain_mask>0.78 { material=16; }
  else if p.volcanic_activity>0.75 && material_province*0.72+fbm(d.scale(if io_like_volcanism{6.0}else{11.0}),seed.wrapping_add(1951),4)*0.28>0.7 { material=18; }
  let mut cooling_flow_edge=lava_flow_edge;
  if p.kind!="volcanic" && p.volcanic_activity>0.22 {
   let flow_channel=1.0-(regional-0.5).abs()*2.0;
   let flow_signal=flow_channel+volcanic*0.28;
   cooling_flow_edge=smooth(0.38,0.54,flow_signal)*(1.0-smooth(0.54,0.7,flow_signal))*volcanic;
  }
  if p.kind=="volcanic" && lava_flow>0.24 {
   let blend=clamp(lava_flow*0.72,0.0,0.72);
   color=[color[0]+(0.98-color[0])*blend,color[1]+(0.24-color[1])*blend,color[2]+(0.035-color[2])*blend];material=18;
  }else if cooling_flow_edge>0.10 {
   let blend=clamp(cooling_flow_edge*0.82,0.0,0.68);
   let glass_mask=smooth(0.58,0.82,micro)*(0.65+0.35*smooth(0.18,0.62,p.silicate_fraction));
   let cooling_crack=smooth(0.82,0.96,1.0-(detail-0.5).abs()*2.0);
   let obsidian_color=[0.025,0.022,0.028];let basalt_color=[0.075,0.045,0.04];
   let cooled_color=[0,1,2].map(|i|basalt_color[i]+(obsidian_color[i]-basalt_color[i])*glass_mask);
   color=[0,1,2].map(|i|color[i]+(cooled_color[i]-color[i])*blend);
   height+=cooling_flow_edge*0.0025-cooling_crack*0.0012;rough=clamp(rough+cooling_crack*0.12,0.0,1.0);material=if glass_mask>0.58{19}else{20};
  }
  if p.life_enabled && p.water_fraction>0.2 && p.temperature_k>=240.0 && p.temperature_k<=330.0 && p.pressure_pa>=1000.0 {
   let vegetation=fbm(d.scale(5.5),seed.wrapping_add(1973),4);
   let forest_mask=smooth(0.54,0.72,vegetation)*smooth(0.2,0.65,p.water_fraction);
   if forest_mask>0.35 { color=[color[0]*(1.0-forest_mask)+0.035*forest_mask,color[1]*(1.0-forest_mask)+0.22*forest_mask,color[2]*(1.0-forest_mask)+0.055*forest_mask]; material=17; rough=clamp(rough*(1.0-forest_mask*0.25)+forest_mask*0.88,0.0,1.0); }
  }
 }
 if p.body_id=="moon" {
  // Body-space impact weathering shared by every geodesic face and LOD.
  let impact_scale=clamp(520000.0/p.mean_radius_m.max(1.0),2.5,72.0);
  let impact_field=fbm(d.scale(impact_scale),seed.wrapping_add(2203),5);
  let impact_basin=1.0-smooth(0.28,0.52,impact_field);
  let impact_rim=smooth(0.43,0.61,impact_field)*(1.0-smooth(0.70,0.88,impact_field));
  let ejecta_field=fbm(d.scale(impact_scale*2.3),seed.wrapping_add(2213),3);
  let ejecta_rays=clamp((ejecta_field-0.43)*2.1,0.0,1.0);
  let fracture_field=1.0-(fbm(d.scale(impact_scale*1.65),seed.wrapping_add(2221),4)-0.5).abs()*2.0;
  let fracture_mask=smooth(0.70,0.91,fracture_field);
  let resurfacing=clamp(p.tectonic_activity*0.62+p.volcanic_activity*0.9+p.erosion*0.18,0.0,1.0);
  let impact_strength=clamp(p.age,0.0,1.0)*(1.0-resurfacing*0.72);
  let icy_crust=p.kind=="icy";
  let basin_shade=impact_basin*impact_strength*(if icy_crust{0.12}else{0.22});
  let rim_lift=impact_rim*impact_strength*(if icy_crust{0.14}else{0.105});
  let ejecta_tint=ejecta_rays*impact_strength*(if icy_crust{0.035}else{0.075});
  color=[
   clamp(color[0]*(1.0-basin_shade)+rim_lift*0.82+ejecta_tint*0.9,0.0,1.0),
   clamp(color[1]*(1.0-basin_shade*0.78)+rim_lift*0.9+ejecta_tint*0.82,0.0,1.0),
   clamp(color[2]*(1.0-basin_shade*0.55)+rim_lift+ejecta_tint*0.72,0.0,1.0)
  ];
  let fracture_strength=impact_strength*(p.ice_fraction*0.48+p.tectonic_activity*0.52);
  height+=-impact_basin*impact_strength*(if icy_crust{0.052}else{0.068})
   +impact_rim*impact_strength*(if icy_crust{0.036}else{0.046})
   +(ejecta_field-0.5)*impact_strength*0.012
   +fracture_mask*fracture_strength*(if icy_crust{0.028}else{0.009});
  if icy_crust {
   color=[
    clamp(color[0]+fracture_mask*fracture_strength*0.012,0.0,1.0),
    clamp(color[1]+fracture_mask*fracture_strength*0.025,0.0,1.0),
    clamp(color[2]+fracture_mask*fracture_strength*0.04,0.0,1.0)
   ];
  }else{
   let regolith=fbm(d.scale(impact_scale*4.1),seed.wrapping_add(2243),3);
   let weathered_tone=(regolith-0.5)*impact_strength*0.075;
   color=color.map(|value|clamp(value+weathered_tone,0.0,1.0));
  }
  rough=clamp(rough+impact_strength*(if icy_crust{0.08}else{0.12})+impact_basin*impact_strength*0.06,0.0,1.0);
  color=enrich_terrain_detail(color,d,p,material);
 
 } else {
  // Reuse the existing crater/erosion mask instead of adding another FBM height field.
  let aged_patina=clamp(terrain_mask*p.age*0.16,0.0,1.0);
  let aged_tone=if p.kind=="icy"{[0.035,0.045,0.06]}else if p.kind=="volcanic"{[0.04,0.018,0.008]}else{[0.035,0.024,0.016]};
  color=[0,1,2].map(|index|clamp(color[index]*(1.0-aged_patina*0.18)+aged_tone[index]*aged_patina,0.0,1.0));
 }
 if p.body_id!="moon"{
  // Shared multi-scale visual detail reuses fields already sampled above.
  // No extra per-texel FBM work and no added geometric relief spikes.
  let regional_contrast=(regional-0.5)*0.16;
  let grain_contrast=(detail-0.5)*0.075+(micro-0.5)*0.045;
  let mineral_contrast=(material_province-0.5)*mineral_diversity*0.12;
  color=[
   clamp(color[0]*(1.0+regional_contrast+grain_contrast)+mineral_contrast*0.82+grain_contrast*0.018,0.0,1.0),
   clamp(color[1]*(1.0+regional_contrast*0.68+grain_contrast*0.78)+mineral_contrast*0.34+grain_contrast*0.012,0.0,1.0),
   clamp(color[2]*(1.0+regional_contrast*0.42+grain_contrast*0.58)-mineral_contrast*0.26+grain_contrast*0.02,0.0,1.0)
  ];
  rough=clamp(rough+(detail-0.5)*0.06+(micro-0.5)*0.025+wind_activity*0.035,0.0,1.0);
 }
 // Pan's broad equatorial ice-and-dust ridge is formed by ring accretion.
 if p.body_id=="pan"{
  let ridge=(-((d.y/0.11).powi(2))).exp();
  let ring_dust=(-(((d.y.abs()-0.19)/0.055).powi(2))).exp();
  height+=ridge*0.55-ring_dust*0.025;
  let ridge_blend=clamp(ridge*0.34,0.0,1.0);
  color=[color[0]+(0.68-color[0])*ridge_blend,color[1]+(0.59-color[1])*ridge_blend,color[2]+(0.47-color[2])*ridge_blend];
  color=color.map(|value|clamp(value*(1.0-ring_dust*0.06),0.0,1.0));
  rough=clamp(rough+ridge*0.04,0.0,1.0);
  material=4;
 }

 // Named Solar-System geology signatures. These are deterministic regional
 // structures layered over the shared global field, not random per-tile decals.
 // Keep every term in body-space direction coordinates so all 20 faces agree.
 match p.body_id.to_lowercase().as_str(){
  "mercury"=>{
   let hollows=smooth(0.68,0.9,fbm(d.scale(31.0),seed.wrapping_add(2301),4));
   let ejecta=smooth(0.58,0.86,fbm(d.scale(13.0),seed.wrapping_add(2303),4));
   height+=hollows*0.012-ejecta*impact_retention*0.018;
   color=[color[0]*0.68+detail*0.035,color[1]*0.7+detail*0.03,color[2]*0.72+detail*0.025];
   color=[color[0]+ejecta*0.12,color[1]+ejecta*0.105,color[2]+ejecta*0.085];
   material=if hollows>0.72{14}else if ejecta>0.68{16}else{1};rough=0.88;
  },
  "venus"=>{
   let tesserae=1.0-(fbm(d.scale(8.0),seed.wrapping_add(2311),5)-0.5).abs()*2.0;
   let corona=smooth(0.64,0.9,fbm(d.scale(4.0),seed.wrapping_add(2317),4));
   let lava_flow=smooth(0.62,0.88,fbm(d.scale(17.0),seed.wrapping_add(2321),4)*0.72+volcanic*0.28);
   height+=tesserae*0.035+corona*0.045-lava_flow*0.012;
   color=[0.34+regional*0.12+corona*0.12,0.19+regional*0.075+corona*0.075,0.09+regional*0.045+corona*0.035];
   color=[color[0]+lava_flow*0.08,color[1]+lava_flow*0.035,color[2]+lava_flow*0.012];
   material=if lava_flow>0.7{19}else{5};rough=0.78+tesserae*0.12;
  },
  "earth"=>{
   let ocean=1.0-smooth(0.43,0.57,macro_n+regional*0.12);
   let vegetation=if p.life_enabled && p.water_fraction>0.2 && p.temperature_k>=240.0 && p.temperature_k<=330.0 && p.pressure_pa>=1000.0 { smooth(0.42,0.68,fbm(d.scale(5.7),seed.wrapping_add(2333),4))*(1.0-frost) } else { 0.0 };
   let arid=smooth(0.58,0.78,fbm(d.scale(9.0),seed.wrapping_add(2339),4));
   color=[color[0]*(1.0-ocean*0.72),color[1]*(1.0-ocean*0.62),color[2]*(1.0-ocean*0.28)];
   color=[color[0]*(1.0-vegetation*0.42)+vegetation*0.035,color[1]*(1.0-vegetation*0.28)+vegetation*0.19,color[2]*(1.0-vegetation*0.48)+vegetation*0.055];
   color=[color[0]+arid*0.13,color[1]+arid*0.075,color[2]+arid*0.025];
   if ocean>0.55{material=3;rough=0.16;}else if vegetation>0.42{material=17;rough=0.82;}else{material=if arid>0.62{6}else{2};}
  },
  "mars"=>{
   let dust=fbm(d.scale(6.5),seed.wrapping_add(2341),4);
   let basalt=1.0-smooth(0.62,0.84,fbm(d.scale(15.0),seed.wrapping_add(2347),4));
   let polar=smooth(0.78,0.97,d.y.abs())*clamp((190.0-p.temperature_k)/90.0,0.0,1.0);
   let hematite=clamp(p.iron_fraction*0.72+dust*0.28,0.0,1.0);
   height+=(dust-0.5)*0.018+basalt*tectonic*0.012;
   color=[0.19+hematite*0.31+dust*0.08,0.075+hematite*0.12+dust*0.035,0.035+hematite*0.045+dust*0.02];
   color=[color[0]+polar*0.48,color[1]+polar*0.48,color[2]+polar*0.46];
   material=if polar>0.35{15}else if basalt>0.72{19}else{14};rough=0.86;
  },
  "io"=>{
   let sulfur=smooth(0.34,0.72,fbm(d.scale(12.0),seed.wrapping_add(2351),4));
   let hot=smooth(0.7,0.91,fbm(d.scale(22.0),seed.wrapping_add(2357),4));
   let silicate=1.0-sulfur;
   height+=hot*0.055+volcanic*0.025;
   color=[0.52+0.32*sulfur+0.28*hot,0.24+0.48*sulfur+0.12*hot,0.045+0.12*sulfur+0.025*hot];
   color=[color[0]*silicate+0.08*silicate,color[1]*silicate+0.055*silicate,color[2]*silicate+0.04*silicate];
   material=if hot>0.7{18}else if sulfur>0.58{11}else{5};rough=0.62;
  },
  "europa"=>{
   let lineae=smooth(0.62,0.86,1.0-(fbm(d.scale(28.0),seed.wrapping_add(2363),4)-0.5).abs()*2.0);
   let chaos=smooth(0.61,0.88,fbm(d.scale(7.0),seed.wrapping_add(2369),4));
   let salt=smooth(0.55,0.82,fbm(d.scale(18.0),seed.wrapping_add(2371),3));
   height+=lineae*0.018+chaos*0.028;
   color=[0.64+chaos*0.13+salt*0.08,0.78-lineae*0.14+salt*0.025,0.88-lineae*0.18+salt*0.015];
   color=[color[0]+lineae*0.12,color[1]-lineae*0.045,color[2]-lineae*0.025];
   material=if lineae>0.58{16}else if salt>0.65{11}else{4};rough=0.28;
  },
  "ganymede"=>{
   let grooved=smooth(0.48,0.78,1.0-(fbm(d.scale(19.0),seed.wrapping_add(2381),4)-0.5).abs()*2.0);
   let dark_terrain=smooth(0.42,0.7,fbm(d.scale(5.0),seed.wrapping_add(2383),4));
   height+=grooved*0.035-impact_retention*0.012;
   color=[0.52+grooved*0.16-dark_terrain*0.2,0.57+grooved*0.17-dark_terrain*0.19,0.62+grooved*0.18-dark_terrain*0.17];
   material=if grooved>0.6{16}else{4};rough=0.42+dark_terrain*0.18;
  },
  "callisto"=>{
   let cratered=smooth(0.32,0.68,fbm(d.scale(9.0),seed.wrapping_add(2391),5));
   let basin=smooth(0.62,0.86,fbm(d.scale(2.8),seed.wrapping_add(2393),4));
   height-=cratered*impact_retention*0.035; height+=basin*0.012;
   color=[0.25+cratered*0.12,0.23+cratered*0.11,0.21+cratered*0.1];
   material=if basin>0.68{16}else{4};rough=0.86;
  },
  "titan"=>{
   let tholin=smooth(0.34,0.7,fbm(d.scale(4.5),seed.wrapping_add(2401),4));
   let dune=fbm(Vec3::new(d.x*39.0,d.y*12.0,d.z*39.0),seed.wrapping_add(2407),4);
   let lake=smooth(0.72,0.91,fbm(d.scale(8.0),seed.wrapping_add(2411),4))*(1.0-smooth(96.0,110.0,p.temperature_k));
   height+=(dune-0.5)*0.025-lake*0.008;
   color=[0.31+tholin*0.22+dune*0.06,0.19+tholin*0.12+dune*0.045,0.085+tholin*0.055+dune*0.025];
   color=[color[0]*(1.0-lake*0.82),color[1]*(1.0-lake*0.76),color[2]*(1.0-lake*0.62)];
   material=if lake>0.35{12}else{if tholin>0.58{13}else{6}};rough=if lake>0.35{0.08}else{0.82};
  },
  "enceladus"=>{
   let tiger= smooth(0.68,0.9,1.0-(fbm(d.scale(34.0),seed.wrapping_add(2421),4)-0.5).abs()*2.0);
   let plume_deposit=smooth(0.56,0.82,fbm(d.scale(11.0),seed.wrapping_add(2423),4));
   height+=tiger*0.032+cryovolcanic_activity*0.018;
   color=[0.78+plume_deposit*0.15,0.84+plume_deposit*0.12,0.91+plume_deposit*0.08];
   color=[color[0]-tiger*0.1,color[1]-tiger*0.035,color[2]+tiger*0.015];
   material=if tiger>0.55{16}else{15};rough=0.24;
  },
  "iapetus"=>{
   let dark_leading=smooth(0.08,0.82,d.x*0.5+d.z*0.5+fbm(d.scale(3.0),seed.wrapping_add(2431),3)*0.18);
   let ridge=(-((d.y/0.12).powi(2))).exp();
   height+=ridge*0.035;
   color=[0.72-dark_leading*0.54+ridge*0.05,0.74-dark_leading*0.55+ridge*0.045,0.78-dark_leading*0.57+ridge*0.035];
   material=if dark_leading>0.55{13}else{4};rough=0.58;
  },
  "miranda"=>{
   let corona=smooth(0.55,0.82,fbm(d.scale(5.0),seed.wrapping_add(2441),4));
   let chevron=1.0-(fbm(d.scale(22.0),seed.wrapping_add(2447),4)-0.5).abs()*2.0;
   height+=corona*0.065+chevron*tectonic*0.025;
   color=[0.42+corona*0.24,0.44+corona*0.25,0.49+corona*0.27];
   material=if corona>0.62{16}else{4};rough=0.48;
  },
  "triton"=>{
   let nitrogen_frost=smooth(0.62,0.9,fbm(d.scale(4.0),seed.wrapping_add(2451),4));
   let cantaloupe=1.0-(fbm(d.scale(13.0),seed.wrapping_add(2453),4)-0.5).abs()*2.0;
   height+=cantaloupe*0.018-nitrogen_frost*0.012;
   color=[0.42+nitrogen_frost*0.38,0.34+nitrogen_frost*0.39,0.31+nitrogen_frost*0.4];
   material=if nitrogen_frost>0.55{15}else{16};rough=0.32;
  },
  _=>{}
 }
 // Global mineral veins follow one spherical fracture-like field shared by every geodesic tile.
 let vein_field=fbm(d.scale(33.0),seed.wrapping_add(1987),4);
 let vein_contour=1.0-(vein_field-0.5).abs()*2.0;
 let vein_network=smooth(0.78,0.96,vein_contour);
 let mineral_exposure=0.35+boundary*0.65;
 let iron_vein=vein_network*clamp((p.iron_fraction-0.16)*2.2,0.0,1.0)*(0.3+crustal_complexity*0.7)*mineral_exposure;
 let sulfur_vein=vein_network*clamp((p.sulfur_fraction-0.06)*3.0,0.0,1.0)*(0.3+volcanic*0.45+cryovolcanic_activity*0.25)*mineral_exposure;
 // Water-rock alteration forms broad halos around active mineralized fractures.
 let alteration_activity=clamp(p.water_fraction*(0.25+p.tectonic_activity*0.55+p.volcanic_activity*0.2)*(1.0-p.ice_fraction*0.85),0.0,1.0);
 let alteration_halo=smooth(0.42,0.78,vein_contour)*alteration_activity;
 let hydrothermal_activity=clamp(alteration_activity*(0.35+p.tectonic_activity*0.35+p.volcanic_activity*0.3),0.0,1.0);
 let quartz_deposit=vein_network*hydrothermal_activity*clamp((p.silicate_fraction-0.28)*2.2,0.0,1.0)*clamp((p.water_fraction-0.08)*2.4,0.0,1.0);
 let iron_hydrothermal=vein_network*hydrothermal_activity*clamp((p.iron_fraction-0.18)*2.4,0.0,1.0)*clamp((0.72-p.sulfur_fraction)*1.8,0.0,1.0);
 let sulfide_hydrothermal=vein_network*hydrothermal_activity*clamp((p.sulfur_fraction-0.035)*4.2,0.0,1.0)*clamp((p.iron_fraction-0.08)*1.8,0.0,1.0);
 color=[
  clamp(color[0]+iron_vein*0.105+sulfur_vein*0.16,0.0,1.0),
  clamp(color[1]+iron_vein*0.045+sulfur_vein*0.105,0.0,1.0),
  clamp(color[2]+iron_vein*0.012-sulfur_vein*0.035,0.0,1.0)
 ];
 let alteration_blend=alteration_halo*0.14;
 color=[color[0]+(0.62-color[0])*alteration_blend,color[1]+(0.43-color[1])*alteration_blend,color[2]+(0.22-color[2])*alteration_blend];
 height-=alteration_halo*alteration_activity*0.0015;
 height+=iron_vein*0.004+sulfur_vein*0.003+quartz_deposit*0.002+iron_hydrothermal*0.003+sulfide_hydrothermal*0.003;
 rough=clamp(rough+iron_vein*0.18+sulfur_vein*0.12+alteration_halo*0.035,0.0,1.0);
 if sulfide_hydrothermal>0.24 && (material==1||material==5||material==11){material=23;color=[color[0]+sulfide_hydrothermal*0.13,color[1]+sulfide_hydrothermal*0.105,color[2]+sulfide_hydrothermal*0.035];}
 else if quartz_deposit>0.26 && (material==1||material==14){material=21;color=[color[0]+quartz_deposit*0.17,color[1]+quartz_deposit*0.18,color[2]+quartz_deposit*0.19];}
 else if iron_hydrothermal>0.24 && (material==1||material==14){material=22;color=[color[0]+iron_hydrothermal*0.16,color[1]+iron_hydrothermal*0.075,color[2]+iron_hydrothermal*0.025];}
 // Carbonate is a bounded geological proxy, not a measured calcium/carbonate abundance.
 // Liquid-water availability, silicate host potential, volatile supply and exposure gate deposits.
 let liquid_water_availability=p.water_fraction*(1.0-p.ice_fraction*0.9)*smooth(245.0,330.0,p.temperature_k)*(0.35+smooth(1000.0,100000.0,p.pressure_pa)*0.65);
 let carbonate_source_proxy=clamp((p.silicate_fraction-0.28)*1.8,0.0,1.0)*clamp(0.25+p.volatile_fraction*2.5,0.0,1.0);
 let carbonate_exposure=0.3+p.erosion*0.45+p.tectonic_activity*0.25;
 let carbonate_potential=clamp(liquid_water_availability*carbonate_source_proxy*carbonate_exposure,0.0,1.0);
 let carbonate_lens=smooth(0.48,0.76,regional)*(0.35+0.65*smooth(0.25,0.62,macro_n));
 let carbonate_deposit=carbonate_potential*carbonate_lens;
 if carbonate_deposit>0.045 && (material==1||material==2||material==4||material==6||material==14){
  material=24;
  color=[color[0]+(0.78-color[0])*carbonate_deposit*0.42,color[1]+(0.72-color[1])*carbonate_deposit*0.42,color[2]+(0.56-color[2])*carbonate_deposit*0.42];
  height+=carbonate_deposit*0.0028-carbonate_deposit*p.erosion*0.00045;
  rough=clamp(rough+carbonate_deposit*0.12,0.0,1.0);
 }
 // Evaporites require surface liquid water followed by net evaporation; species are proxies,
 // because the current body catalogue does not expose measured sulfate, sodium or chloride abundances.
 let evaporative_stress=smooth(270.0,330.0,p.temperature_k)*(1.0-smooth(1.0e6,1.0e7,p.pressure_pa));
 let evaporation_potential=clamp(liquid_water_availability*evaporative_stress*(0.35+0.65*p.erosion),0.0,1.0);
 // Residual wet exposure dissolves salts; wind activity abrades exposed crusts.
 // This is an environmental preservation proxy, not a time-stepped geology simulation.
 let evaporite_wet_exposure=liquid_water_availability*(1.0-evaporative_stress*0.72);
 let evaporite_retention=evaporite_retention_factor(evaporite_wet_exposure,wind_activity,p.ice_fraction);
 let evaporite_weathering=1.0-evaporite_retention;
 let evaporite_lens=smooth(0.43,0.73,regional)*(0.4+0.6*smooth(0.22,0.58,macro_n));
 let sulfate_source_proxy=clamp(p.sulfur_fraction*4.0+p.volatile_fraction*1.8,0.0,1.0);
 let mixed_salt_source_proxy=clamp(p.volatile_fraction*2.2+p.silicate_fraction*0.45,0.0,1.0);
 let sulfate_deposit=evaporation_potential*sulfate_source_proxy*evaporite_lens*evaporite_retention;
 let mixed_salt_deposit=evaporation_potential*mixed_salt_source_proxy*evaporite_lens*evaporite_retention;
 let evaporite_host=material==1||material==2||material==4||material==6||material==14||material==24;
 if evaporite_host&&sulfate_deposit>0.0025{
  material=25;
  color=[color[0]+(0.82-color[0])*sulfate_deposit*0.65,color[1]+(0.78-color[1])*sulfate_deposit*0.65,color[2]+(0.66-color[2])*sulfate_deposit*0.65];
  height+=sulfate_deposit*0.0022-sulfate_deposit*p.erosion*0.00025;
  rough=clamp(rough+sulfate_deposit*0.16,0.0,1.0);
 }else if evaporite_host&&mixed_salt_deposit>0.006{
  material=26;
  color=[color[0]+(0.84-color[0])*mixed_salt_deposit*0.58,color[1]+(0.88-color[1])*mixed_salt_deposit*0.58,color[2]+(0.94-color[2])*mixed_salt_deposit*0.58];
  height+=mixed_salt_deposit*0.0015-mixed_salt_deposit*p.erosion*0.00018;
  rough=clamp(rough-mixed_salt_deposit*0.08,0.0,1.0);
 }
 if material==25||material==26{
  // Weathered deposits become thinner, duller and more granular before the host is exposed.
  color=[color[0]*(1.0-evaporite_weathering*0.10),color[1]*(1.0-evaporite_weathering*0.14),color[2]*(1.0-evaporite_weathering*0.18)];
  height-=evaporite_weathering*0.00045;
  rough=clamp(rough+evaporite_weathering*0.075,0.0,1.0);
 }
 // Carbonate dissolution and iron/sulfide oxidation use a bounded environmental proxy.
 let mineral_weathering=mineral_weathering_factor(liquid_water_availability,atmospheric_weathering,wind_activity,p.ice_fraction);
 match material{
  24=>{
   let blend=mineral_weathering*0.14;
   color=[color[0]+(0.38-color[0])*blend,color[1]+(0.34-color[1])*blend,color[2]+(0.28-color[2])*blend];
   height-=mineral_weathering*0.00065;
   rough=clamp(rough+mineral_weathering*0.06,0.0,1.0);
  },
  22=>{
   let blend=mineral_weathering*0.12;
   color=[color[0]+(0.52-color[0])*blend,color[1]+(0.24-color[1])*blend,color[2]+(0.10-color[2])*blend];
   height-=mineral_weathering*0.00022;
   rough=clamp(rough+mineral_weathering*0.04,0.0,1.0);
  },
  23=>{
   let blend=mineral_weathering*0.16;
   color=[color[0]+(0.48-color[0])*blend,color[1]+(0.36-color[1])*blend,color[2]+(0.19-color[2])*blend];
   height-=mineral_weathering*0.00038;
   rough=clamp(rough+mineral_weathering*0.07,0.0,1.0);
  },
  _=>{}
 }
 // Weathering products can migrate and reprecipitate as thin secondary mineral coatings.
 // These are bounded visual proxies; no unmodelled dissolved-ion chemistry is assumed.
 let secondary_host=material==1||material==2||material==4||material==6||material==14||material==24;
 let carbonate_reprecipitation=secondary_precipitation_factor(mineral_weathering,evaporative_stress,carbonate_source_proxy,carbonate_lens,wind_activity);
 if secondary_host&&material!=25&&material!=26&&carbonate_reprecipitation>0.0018{
  let blend=clamp(carbonate_reprecipitation*7.0,0.0,0.16);
  color=[color[0]+(0.78-color[0])*blend,color[1]+(0.74-color[1])*blend,color[2]+(0.62-color[2])*blend];
  height+=carbonate_reprecipitation*0.0020;
  rough=clamp(rough+carbonate_reprecipitation*0.06,0.0,1.0);
  material=24;
 }
 let iron_source_proxy=clamp(p.iron_fraction*1.4,0.0,1.0);
 let iron_lens=smooth(0.38,0.68,regional)*(0.45+0.55*smooth(0.28,0.62,macro_n));
 let iron_staining=secondary_precipitation_factor(mineral_weathering,atmospheric_weathering,iron_source_proxy,iron_lens,wind_activity);
 if secondary_host&&material!=25&&material!=26&&iron_staining>0.004{
  let blend=clamp(iron_staining*7.0,0.0,0.18);
  color=[color[0]+(0.58-color[0])*blend,color[1]+(0.28-color[1])*blend,color[2]+(0.12-color[2])*blend];
  height+=iron_staining*0.0008;
  rough=clamp(rough+iron_staining*0.035,0.0,1.0);
  if iron_staining>0.018&&material!=24{material=22;}
 }
 let sulfate_reprecipitation=secondary_precipitation_factor(mineral_weathering,evaporative_stress,sulfate_source_proxy,evaporite_lens,wind_activity);
 if secondary_host&&material!=25&&material!=26&&sulfate_reprecipitation>0.0022{
  let blend=clamp(sulfate_reprecipitation*8.0,0.0,0.22);
  color=[color[0]+(0.84-color[0])*blend,color[1]+(0.80-color[1])*blend,color[2]+(0.69-color[2])*blend];
  height+=sulfate_reprecipitation*0.0018;
  rough=clamp(rough+sulfate_reprecipitation*0.08,0.0,1.0);
  material=25;
 }
 if p.kind!="gas-giant"&&p.kind!="ice-giant"&&p.body_id!="moon"{
  // Sulfur/mineral deposits, frost, fractured crust, magma and cooled basalt
  // receive shallow relief; the normal channel is derived from this same height field.
  height+=material_relief(material,material_province,detail,frost,volcanic,micro);
  height+=material_directional_relief(d,seed,material);
 }
 rough=material_roughness(material,rough,detail,frost,volcanic);
 color=enrich_palette(color,d,p,material);
 Sample{color,height,rough,material}
}

/// Coherent multi-scale colour detail shared by every solid-world surface class.
/// Direction-space sampling keeps the same mineral/grain pattern across tile and face borders.
fn enrich_terrain_detail(input:[f64;3],d:Vec3,p:&SurfaceProfile,material:u8)->[f64;3]{
 let seed=p.seed as u32;
 let macro_field=fbm(d.scale(3.6),seed.wrapping_add(2003),4);
 let regional=fbm(d.scale(17.0),seed.wrapping_add(2011),4);
 let mineral=fbm(d.scale(41.0),seed.wrapping_add(2027),3);
 let grain=fbm(d.scale(103.0),seed.wrapping_add(2039),3);
 let speck=fbm(d.scale(211.0),seed.wrapping_add(2053),2);
 let striation=1.0-(fbm(d.scale(34.0),seed.wrapping_add(2063),4)-0.5).abs()*2.0;
 let broad=(macro_field-0.5)*0.24+(regional-0.5)*0.18;
 let fine=(mineral-0.5)*0.14+(grain-0.5)*0.07+(speck-0.5)*0.035;
 let contrast=1.0+broad+fine;
 let tint=(striation-0.5)*0.035;
 let accent=match material{
  2|6=>[0.012,0.006,-0.004],3|9=>[-0.003,0.004,0.015],4=>[0.012,0.016,0.026],
  5|11|18|20=>[0.02,0.008,-0.006],14=>[0.018,0.01,-0.004],_=>[0.004,0.003,0.002]
 };
 [
  clamp(input[0]*contrast+tint*0.7+(regional-0.5)*0.012+accent[0]*fine*4.0,0.0,1.0),
  clamp(input[1]*contrast-tint*0.12+(grain-0.5)*0.012+accent[1]*fine*4.0,0.0,1.0),
  clamp(input[2]*contrast-tint*0.5+(mineral-0.5)*0.012+accent[2]*fine*4.0,0.0,1.0)
 ]
}

/// Seeded chromatic palette variation. Keeps material identity intact while
/// separating planetary regions with richer, bounded colour ramps.
fn enrich_palette(mut c:[f64;3], d:Vec3, p:&SurfaceProfile, material:u8)->[f64;3]{
 let seed=p.seed as u32;
 let palette=hash((seed as i32).wrapping_add(17),31,73,seed);
 let regional=fbm(d.scale(2.7),seed.wrapping_add(1709),3);
 let detail=fbm(d.scale(13.0),seed.wrapping_add(1741),3);
 let shift=if palette<0.2{[0.085,0.018,-0.035]}
  else if palette<0.4{[0.07,0.035,-0.045]}
  else if palette<0.6{[0.012,0.022,0.018]}
  else if palette<0.8{[-0.035,0.018,0.085]}
  else{[0.045,-0.025,0.085]};
 let saturation=1.16+(palette*0.2);
 let luma=c[0]*0.2126+c[1]*0.7152+c[2]*0.0722;
 for i in 0..3 { c[i]=luma+(c[i]-luma)*saturation+shift[i]*(0.35+regional*0.65); }
 // Material-specific accents: preserve dark crust and bright frost while
 // making sand, sulfur, ocean and mineral regions easier to distinguish.
 match material {
  2|6 => { c[0]+=0.025+detail*0.035; c[1]+=detail*0.018; }
  3|9 => { c[2]+=0.025+regional*0.035; }
  4 => { c[1]+=0.018; c[2]+=0.035; }
  5 => { c[0]+=0.035; c[1]+=0.012; }
  7 => { c[0]+=0.025; c[1]+=0.018; }
  10 => { c[1]+=0.012; c[2]+=0.025; }
  11 => { c[0]+=0.075+detail*0.035; c[1]+=0.045+detail*0.025; c[2]-=0.025; }
  12 => { c[0]-=0.035; c[1]-=0.015; c[2]+=0.012; }
  13 => { c[1]+=0.035+detail*0.02; c[2]+=0.075+regional*0.025; }
  14 => { c[0]+=0.075+detail*0.025; c[1]+=0.018; c[2]-=0.018; }
  15 => { c[0]-=0.005; c[1]+=0.045+detail*0.02; c[2]+=0.075+regional*0.02; }
  16 => { c[0]-=0.025; c[1]-=0.018; c[2]-=0.012; }
  17 => { c[0]-=0.018; c[1]+=0.045+detail*0.02; c[2]-=0.012; }
  18 => { c[0]+=0.085+detail*0.025; c[1]+=0.025; c[2]-=0.025; }
  19 => { c[0]-=0.055; c[1]-=0.05; c[2]-=0.04; }
  20 => { c[0]+=0.018; c[1]+=0.006; c[2]-=0.008; }
  21 => { c[0]+=0.045+detail*0.025; c[1]+=0.055+detail*0.025; c[2]+=0.075+regional*0.025; } // quartz silica
  22 => { c[0]+=0.085+detail*0.035; c[1]+=0.035+detail*0.018; c[2]-=0.018; } // iron oxide
  23 => { c[0]+=0.035+detail*0.02; c[1]+=0.045+detail*0.02; c[2]+=0.055+regional*0.025; } // sulfide mineral
  24 => { c[0]+=0.095+detail*0.025; c[1]+=0.075+detail*0.02; c[2]+=0.035+regional*0.018; } // carbonate limestone
  25 => { c[0]+=0.105+detail*0.02; c[1]+=0.095+regional*0.018; c[2]+=0.065+detail*0.012; } // sulfate evaporite
  26 => { c[0]+=0.12+detail*0.018; c[1]+=0.13+regional*0.02; c[2]+=0.15+detail*0.025; } // mixed salt crust
  _ => {}
 }
 c.map(|v|clamp(v,0.0,1.0))
}

/// Adds coherent, seed-stable terrain provinces at multiple spatial scales.
/// All fields are sampled in global unit-sphere direction space for seam safety.
fn terrain_variation(d:Vec3,p:&SurfaceProfile,seed:u32,base_height:f64)->(f64,f64,f64){
 let macro_field=fbm(d.scale(2.1),seed.wrapping_add(1801),4);
 let regional=fbm(d.scale(6.8),seed.wrapping_add(1811),4);
 let ridges=1.0-(fbm(d.scale(12.0),seed.wrapping_add(1823),4)*2.0-1.0).abs();
 let fine=fbm(d.scale(31.0),seed.wrapping_add(1831),3);
 let cells=fbm(d.scale(8.5),seed.wrapping_add(1847),4);
 let crater=1.0-smooth(0.27,0.53,cells);
 let rim=smooth(0.43,0.66,cells)*(1.0-smooth(0.72,0.9,cells));
 let giant_field=fbm(d.scale(1.35),seed.wrapping_add(1861),5);
 let giant_event=smooth(0.62,0.91,hash(37,41,43,seed));
 let giant_basin=(1.0-smooth(0.34,0.56,giant_field))*giant_event*p.age;
 let dunes=fbm(Vec3::new(d.x*42.0,d.y*10.0,d.z*42.0),seed.wrapping_add(1877),3);
 let cracks=1.0-(fbm(d.scale(27.0),seed.wrapping_add(1889),4)-0.5).abs()*2.0;
 let activity=clamp(p.tectonic_activity,0.0,1.0);
 let volcanic=clamp(p.volcanic_activity,0.0,1.0);
 let relief=(macro_field-0.5)*0.035+(regional-0.5)*0.025
  +ridges*activity*0.045-crater*p.age*0.055+rim*p.age*0.022
  -giant_basin*0.075+giant_basin*rim*0.035
  +(dunes-0.5)*0.018+cracks*activity*0.012+fine*0.006
  +volcanic*(1.0-smooth(0.55,0.82,regional))*0.035;
 let rough=clamp((dunes-0.5)*0.16+(cracks-0.5)*0.12+0.5,0.0,1.0);
 let mask=clamp(crater*0.42+giant_basin*0.35+volcanic*0.23,0.0,1.0);
 (base_height+relief*0.4,rough,mask)
}

fn height_limits(p:&SurfaceProfile)->(f64,f64){
 // Gas/ice-giant values are temporary atmospheric altitude accents, not solid terrain relief.
 if p.kind=="gas-giant"||p.kind=="ice-giant"{
  let atmospheric=(p.mean_radius_m*0.003).max(10.0).min(50000.0);
  return(atmospheric,atmospheric);
 }
 let known=match p.body_id.to_lowercase().as_str(){
  "earth"=>Some((11000.0,9000.0)),"mars"=>Some((22000.0,22000.0)),"moon"=>Some((11000.0,11000.0)),
  "mercury"=>Some((10000.0,10000.0)),"venus"=>Some((12000.0,12000.0)),"io"=>Some((17000.0,17000.0)),
  "europa"=>Some((3000.0,3000.0)),"ganymede"=>Some((10000.0,10000.0)),"callisto"=>Some((10000.0,10000.0)),
  "titan"=>Some((5000.0,5000.0)),"triton"=>Some((2000.0,2000.0)),"phobos"=>Some((5000.0,5000.0)),
  "deimos"=>Some((3000.0,3000.0)),"pan"=>Some((1800.0,1800.0)),_=>None
 };
 let kind_scale=match p.kind.as_str(){
  "rocky"|"oceanic"=>(1.0,1.0),"desert"=>(0.82,0.62),"icy"=>(0.58,0.78),
  "volcanic"=>(1.28,0.82),_=>(0.85,0.85)
 };
 let gravity_scale=(9.81/p.gravity_m_s2).sqrt().max(0.35).min(4.0);
 let radius_scale=(p.mean_radius_m/6_371_000.0).sqrt().max(0.2).min(3.0);
 let body_scale=gravity_scale*radius_scale;
 let positive_base=known.map(|v|v.1).unwrap_or(9000.0*kind_scale.0*body_scale);
 let negative_base=known.map(|v|v.0).unwrap_or(11000.0*kind_scale.1*body_scale);
 let cap=p.mean_radius_m*0.08;
 (negative_base.min(cap),positive_base.min(cap))
}
fn atmosphere(d:Vec3,p:&SurfaceProfile)->Sample{
 let latitude=d.y;let seed=p.seed as u32;
 if p.body_id.to_lowercase()=="sun"{
  let granulation=fbm(Vec3::new(d.x*92.0,d.y*92.0,d.z*92.0),seed.wrapping_add(701),3);
  let cell_detail=fbm(Vec3::new(d.x*218.0,d.y*218.0,d.z*218.0),seed.wrapping_add(733),2);
  let plume=fbm(Vec3::new(d.x*13.0,d.y*13.0,d.z*13.0),seed.wrapping_add(761),4);
  let brightness=clamp(0.58+granulation*0.34+cell_detail*0.08+plume*0.05,0.0,1.0);
  let color=[brightness,clamp(brightness*(0.72+granulation*0.12),0.0,1.0),clamp(brightness*(0.36+cell_detail*0.12),0.0,1.0)];
  return Sample{color,height:(granulation-0.5)*0.012+(cell_detail-0.5)*0.003,rough:clamp(0.22+cell_detail*0.28,0.0,1.0),material:18};
 }
 let flow=fbm(Vec3::new(d.x*5.0,d.y*17.0,d.z*5.0),seed.wrapping_add(301),5);
 let cloud=fbm(Vec3::new(d.x*19.0,d.y*39.0,d.z*19.0),seed.wrapping_add(331),4);
 let vortex=fbm(Vec3::new(d.x*8.0+flow,d.y*5.0,d.z*8.0-flow),seed.wrapping_add(367),5);
 let jet=((latitude*(if p.kind=="gas-giant"{38.0}else{25.0})+flow*0.13)*std::f64::consts::TAU).sin();
 let bands=smooth(-0.4,0.55,jet+(flow-0.5)*0.8);let storm=smooth(0.67,0.9,cloud+vortex*0.18);
 let color=match p.body_id.as_str(){
  "saturn"=>[0.48+bands*0.22+storm*0.08,0.36+bands*0.18+storm*0.04,0.22+bands*0.12],
  "jupiter"=>[0.28+bands*0.42+storm*0.22,0.16+bands*0.28+storm*0.08,0.09+bands*0.17],
  "uranus"=>[0.12+bands*0.08+cloud*0.08,0.36+bands*0.2+cloud*0.08,0.48+bands*0.24+cloud*0.1],
  _=>[0.045+bands*0.1+storm*0.12,0.12+bands*0.18+storm*0.14,0.32+bands*0.3+storm*0.2]
 };
 let rough=match p.body_id.as_str(){"saturn"=>0.76,"jupiter"=>0.72,"uranus"=>0.7,_=>0.68};
 let mut atmospheric=color;
 let composition_blue=clamp(p.volatile_fraction*0.42,0.0,1.0);
 let composition_haze=clamp(p.sulfur_fraction*0.35+p.volatile_fraction*0.18,0.0,1.0);
 atmospheric[0]=atmospheric[0]*(1.0-composition_blue*0.18)+composition_haze*0.035;
 atmospheric[1]=atmospheric[1]*(1.0-composition_haze*0.08)+composition_blue*0.045;
 atmospheric[2]=atmospheric[2]*(1.0-composition_blue*0.12)+composition_blue*0.075;
 let cloud_top=(bands-0.5)*0.01+(storm-0.35)*0.02+(flow-0.5)*0.004;
 let storm_roughness=clamp(rough+storm*0.18-cloud*0.12,0.0,1.0);
 let material=if storm>0.42{12}else if bands>0.5{11}else{10};
 atmospheric=enrich_palette(atmospheric,d,p,material);
 Sample{color:atmospheric,height:cloud_top,rough:storm_roughness,material}
}
fn sample_global_field(d:Vec3,p:&SurfaceProfile,plate_set:&[Plate])->Sample{
 if p.kind=="gas-giant"||p.kind=="ice-giant"{atmosphere(d,p)}else{geology(d,p,plate_set)}
}

/// Stable output of the canonical global surface field at one body-space direction.
#[derive(Clone,Copy,Debug)]
pub struct GlobalSurfaceSample{
 pub albedo:[f64;3],pub height_m:f64,pub roughness:f64,pub material_id:u8
}

/// The single authoritative sampler used by tile generation and direct global queries.
/// All macro, biome, material and micro-detail fields are evaluated in normalized
/// body-space direction, never in tile-local UV coordinates.
pub fn sample_global_direction(direction:Vec3,p:&SurfaceProfile)->Result<GlobalSurfaceSample,String>{
 if !direction.finite()||direction.norm2()<1e-24{return Err("Global surface direction must be finite and non-zero.".into());}
 if !p.mean_radius_m.is_finite()||p.mean_radius_m<=0.0||!p.gravity_m_s2.is_finite()||p.gravity_m_s2<=0.0{return Err("Surface profile radius and gravity must be positive.".into());}
 let d=normalize(direction);
 let plate_set=if p.kind=="gas-giant"||p.kind=="ice-giant"{Vec::new()}else{plates(p.seed as u32,p)};
 let value=sample_global_field(d,p,&plate_set);
 let (negative_limit,positive_limit)=height_limits(p);
 let limit=if value.height<0.0{negative_limit}else{positive_limit};
 let fraction=clamp(value.height*limit/p.mean_radius_m,-negative_limit/p.mean_radius_m,positive_limit/p.mean_radius_m);
 Ok(GlobalSurfaceSample{albedo:value.color,height_m:fraction*p.mean_radius_m,roughness:clamp(value.rough,0.0,1.0),material_id:value.material})
}
fn set_u8(dst:&mut Vec<u8>,values:&[f64]){for v in values{dst.push((clamp(*v,0.0,1.0)*255.0).round() as u8);}}
pub fn generate_tile(face:u32,path:&str,resolution:u32,gutter:u32,p:&SurfaceProfile)->Result<TileOutput,String>{
 if resolution<8||resolution>1024{return Err("Surface tile resolution must be in [8, 1024].".into());}
 if gutter>16{return Err("Surface tile gutter must be in [0, 16].".into());}
 if !p.mean_radius_m.is_finite()||p.mean_radius_m<=0.0||!p.gravity_m_s2.is_finite()||p.gravity_m_s2<=0.0{return Err("Surface profile radius and gravity must be positive.".into());}
 let tile=resolve_tile(face,path)?;let width=resolution+2*gutter;let count=(width*width) as usize;
 let mut out=TileOutput{albedo:Vec::with_capacity(count*4),normal:Vec::with_capacity(count*3),height:Vec::with_capacity(count),roughness:Vec::with_capacity(count),material:Vec::with_capacity(count)};
 let plate_set=if p.kind=="gas-giant"||p.kind=="ice-giant"{Vec::new()}else{plates(p.seed as u32,p)};
 let(negative_limit,positive_limit)=height_limits(p);
 // Процедурна висота масштабується до фізичного діапазону конкретного небесного тіла.
 let height_fraction=|v:f64|clamp(v*(if v<0.0{negative_limit}else{positive_limit})/p.mean_radius_m,-negative_limit/p.mean_radius_m,positive_limit/p.mean_radius_m);
 let mut directions=Vec::with_capacity(count);
 let mut displaced_positions=Vec::with_capacity(count);
 let mut samples=Vec::with_capacity(count);

 // Перший прохід: один дорогий геологічний семпл на texel.
 for row in -(gutter as i32)..(resolution as i32+gutter as i32){for col in -(gutter as i32)..(resolution as i32+gutter as i32){
  // Вузли сторінки збігаються з UV-вузлами геодезичного mesh displacement.
  let px=col as f64/(resolution as f64-1.0);let py=row as f64/(resolution as f64-1.0);
  // Shared geodesic edges use linear, orientation-independent sample spacing.
  let u=px*(1.0-py);let v=py;
  let d=barycentric_direction(tile.triangle,u,v)?;let s=sample_global_field(d,p,&plate_set);
  let height_m=height_fraction(s.height)*p.mean_radius_m;
  let radius_scale=1.0+height_m/p.mean_radius_m;
  directions.push(d);
  displaced_positions.push(d.scale(radius_scale));
  samples.push(s);
  out.height.push(height_m as f32);
 }}

 // Другий прохід: нормаль із похідних готової зміщеної геометрії.
 // Не повторюємо fbm/пошук тектонічних плит чотири рази для кожного texel.
 let width=width as usize;
 for row in 0..width{for col in 0..width{
  let left=row*width+col.saturating_sub(1);
  let right=row*width+(col+1).min(width-1);
  let up=row.saturating_sub(1)*width+col;
  let down=(row+1).min(width-1)*width+col;
  let dx=displaced_positions[right].sub(displaced_positions[left]);
  let dy=displaced_positions[down].sub(displaced_positions[up]);
  let direction=directions[row*width+col];
  let mut normal=dx.cross(dy);
  if normal.dot(direction)<0.0{normal=normal.scale(-1.0);}
  normal=if normal.norm2()<1e-24{direction}else{normalize(normal)};
  let s=samples[row*width+col];
  set_u8(&mut out.albedo,&[s.color[0],s.color[1],s.color[2],1.0]);
  set_u8(&mut out.normal,&[normal.x*0.5+0.5,normal.y*0.5+0.5,normal.z*0.5+0.5]);
  out.roughness.push((clamp(s.rough,0.0,1.0)*255.0).round() as u8);
  out.material.push(s.material);
 }}
 // Match the TypeScript fixed-footprint normal stencil in the narrow page seam band.
 // This keeps Rust/WASM output byte-identical while removing LOD-dependent finite-difference spacing.
 let seam_position=|direction:Vec3|->Vec3{
  let sample=sample_global_field(direction,p,&plate_set);
  let height_m=height_fraction(sample.height)*p.mean_radius_m;
  direction.scale(1.0+height_m/p.mean_radius_m)
 };
 let seam_step=1.0/4096.0;
 let core_max=gutter as usize+resolution as usize-1;
 for row in 0..width{
  for col in 0..width{
   if col>gutter as usize+1&&col<core_max-1&&row>gutter as usize+1&&row<core_max-1{continue;}
   let pixel=row*width+col;
   let direction=directions[pixel];
   let canonical=normalize(Vec3::new(
    (direction.x*1e6).round()/1e6,
    (direction.y*1e6).round()/1e6,
    (direction.z*1e6).round()/1e6
   ));
   let reference=if canonical.y.abs()<0.9{Vec3::new(0.0,1.0,0.0)}else{Vec3::new(1.0,0.0,0.0)};
   let tangent=normalize(reference.cross(canonical));
   let bitangent=normalize(canonical.cross(tangent));
   let offset=|axis:Vec3,sign:f64|->Vec3{normalize(canonical.add(axis.scale(seam_step*sign)))};
   let plus_t=seam_position(offset(tangent,1.0));
   let minus_t=seam_position(offset(tangent,-1.0));
   let plus_b=seam_position(offset(bitangent,1.0));
   let minus_b=seam_position(offset(bitangent,-1.0));
   let dx=plus_t.sub(minus_t);
   let dy=plus_b.sub(minus_b);
   let mut n=dx.cross(dy);
   if n.dot(canonical)<0.0{n=n.scale(-1.0);}
   let n=normalize(n);
   let encoded=[n.x,n.y,n.z].map(|v|(clamp(v*0.5+0.5,0.0,1.0)*255.0).round() as u8);
   out.normal[pixel*3]=encoded[0];
   out.normal[pixel*3+1]=encoded[1];
   out.normal[pixel*3+2]=encoded[2];
  }
 }
 Ok(out)
}


#[cfg(test)]
mod tests {
 use super::*;
 fn earth()->SurfaceProfile{SurfaceProfile{body_id:"earth".into(),seed:123456,kind:"oceanic".into(),mass_kg:5.9722e24,mean_radius_m:6_371_000.0,gravity_m_s2:9.81,temperature_k:288.0,pressure_pa:101325.0,water_fraction:0.71,ice_fraction:0.025,iron_fraction:0.32,silicate_fraction:0.62,volatile_fraction:0.03,sulfur_fraction:0.01,tectonic_activity:0.8,volcanic_activity:0.32,erosion:0.78,age:0.18,life_enabled:false}}
 #[test]
 fn mineral_weathering_increases_with_water_and_atmospheric_exposure(){
  let sheltered=mineral_weathering_factor(0.0,0.0,0.0,0.0);
  let wet=mineral_weathering_factor(0.9,0.0,0.0,0.0);
  let humid=mineral_weathering_factor(0.9,0.9,0.0,0.0);
  let windy=mineral_weathering_factor(0.9,0.9,0.9,0.0);
  let frozen=mineral_weathering_factor(0.9,0.9,0.9,0.9);
  assert_eq!(sheltered,0.0);
  assert!(wet>sheltered&&humid>wet&&windy>humid);
  assert!(frozen<windy);
  assert!([sheltered,wet,humid,windy,frozen].iter().all(|v|v.is_finite()&&*v>=0.0&&*v<=1.0));
 }

 #[test]
 fn evaporite_crust_retention_decreases_with_dissolution_and_wind_abrasion(){
  let sheltered=evaporite_retention_factor(0.0,0.0,0.0);
  let water_exposed=evaporite_retention_factor(0.9,0.0,0.0);
  let wind_exposed=evaporite_retention_factor(0.0,0.9,0.0);
  let combined=evaporite_retention_factor(0.9,0.9,0.0);
  let ice_protected=evaporite_retention_factor(0.9,0.9,0.9);
  assert_eq!(sheltered,1.0);
  assert!(water_exposed<sheltered);
  assert!(wind_exposed<sheltered);
  assert!(combined<water_exposed&&combined<wind_exposed);
  assert!(ice_protected>combined);
  assert!([sheltered,water_exposed,wind_exposed,combined,ice_protected].iter().all(|v|v.is_finite()&&*v>=0.18&&*v<=1.0));
 }

 #[test]
 fn geological_materials_add_distinct_shallow_relief_from_existing_fields(){
  let province=0.83;let detail=0.71;let frost=0.92;let volcanic=0.88;let micro=0.27;
  let values=[11,12,13,14,15,16,17,18,19,20,21,22,23].map(|id|material_relief(id,province,detail,frost,volcanic,micro));
  assert!(values.iter().all(|value|value.is_finite()&&value.abs()<0.01));
  for i in 0..values.len(){for j in i+1..values.len(){assert!((values[i]-values[j]).abs()>1e-7,"material relief signatures must differ");}}
  assert_eq!(material_relief(1,province,detail,frost,volcanic,micro),0.0);
  let signatures=[11,12,13,14,15,16,17,18,19,20,21,22,23].map(|id|material_roughness(id,0.5,detail,frost,volcanic));
  assert!(signatures.iter().all(|value|value.is_finite()&&*value>=0.0&&*value<=1.0));
  assert!(signatures.iter().any(|value|*value<0.30)&&signatures.iter().any(|value|*value>0.8));
 }
 #[test]
 fn directional_material_relief_is_seeded_continuous_and_material_specific(){
  let direction=normalize(Vec3::new(0.31,0.72,-0.44));
  let materials=[12,13,15,18,19,20,24];
  let values=materials.map(|material|material_directional_relief(direction,1234,material));
  assert!(values.iter().all(|value|value.is_finite()));
  assert!(values.iter().any(|value|value.abs()>1e-5));
  for (index,material) in materials.iter().enumerate(){
   assert_eq!(values[index],material_directional_relief(direction,1234,*material));
  }
  assert_eq!(material_directional_relief(direction,1234,1),0.0);
 }

 #[test]
 fn generated_channels_have_expected_sizes_and_are_deterministic(){
  let p=earth();let a=generate_tile(0,"",8,2,&p).unwrap();let b=generate_tile(0,"",8,2,&p).unwrap();let count=12*12;
  assert_eq!(a.albedo.len(),count*4);assert_eq!(a.normal.len(),count*3);assert_eq!(a.height.len(),count);assert_eq!(a.roughness.len(),count);assert_eq!(a.material.len(),count);
  assert_eq!(a.albedo,b.albedo);assert_eq!(a.normal,b.normal);assert_eq!(a.height,b.height);
  assert!(a.height.iter().all(|v|v.is_finite()&&*v>=-11000.0&&*v<=9000.0));
 }

 #[test]
 fn normals_are_finite_unit_vectors_from_the_displaced_height_field(){
  let output=generate_tile(0,"1",24,2,&earth()).unwrap();
  assert_eq!(output.normal.len(),output.height.len()*3);
  for normal in output.normal.chunks_exact(3){
   let x=normal[0] as f64/127.5-1.0;
   let y=normal[1] as f64/127.5-1.0;
   let z=normal[2] as f64/127.5-1.0;
   let length=(x*x+y*y+z*z).sqrt();
   assert!(length.is_finite()&&(length-1.0).abs()<0.025);
  }
  assert!(output.height.iter().any(|height|height.abs()>1.0));
 }

 #[test]
 fn expanded_material_ids_and_palette_output_are_deterministic_and_bounded(){
  let mut volcanic=earth();volcanic.body_id="io".into();volcanic.kind="volcanic".into();volcanic.sulfur_fraction=0.42;volcanic.volcanic_activity=1.0;
  let a=generate_tile(4,"",32,2,&volcanic).unwrap();
  let b=generate_tile(4,"",32,2,&volcanic).unwrap();
  assert_eq!(a.albedo,b.albedo);assert_eq!(a.material,b.material);assert_eq!(a.height,b.height);
  assert!(a.material.iter().all(|id|*id<=26));
  assert!(a.albedo.iter().all(|channel|*channel<=255));
  assert!(a.roughness.iter().all(|value|*value<=255));
 }
 #[test]
 fn gas_giant_cloud_top_fields_populate_height_roughness_and_material_channels(){
  let mut giant=earth();giant.body_id="uranus".into();giant.kind="ice-giant".into();giant.temperature_k=76.0;giant.volatile_fraction=0.62;
  let tile=generate_tile(2,"",16,1,&giant).unwrap();
  assert!(tile.height.iter().any(|height|height.abs()>1e-4));
  assert!(tile.roughness.iter().copied().collect::<std::collections::HashSet<_>>().len()>1);
  assert!(tile.material.iter().all(|material|(10..=12).contains(material)));
  assert!(tile.material.iter().any(|material|*material!=10));
  assert!(tile.albedo.chunks_exact(4).any(|rgba|rgba[2]>rgba[0]));
 }
 #[test]
 fn vegetation_requires_explicit_life_profile_and_suitable_environment(){
  let mut lifeworld=earth();lifeworld.life_enabled=true;lifeworld.water_fraction=0.9;lifeworld.temperature_k=288.0;lifeworld.pressure_pa=101325.0;
  let mut barren=lifeworld.clone();barren.life_enabled=false;
  let mut found_vegetation=false;let mut barren_has_none=true;
  for face in 0..20 {
   let living=generate_tile(face,"",32,1,&lifeworld).unwrap();
   let dead=generate_tile(face,"",32,1,&barren).unwrap();
   found_vegetation|=living.material.iter().any(|id|*id==17);
   barren_has_none &= !dead.material.iter().any(|id|*id==17);
  }
  assert!(found_vegetation);assert!(barren_has_none);
 }
 #[test]
 fn global_direction_sampler_is_deterministic_and_matches_tile_field(){
  let profile=earth();let direction=Vec3::new(0.31,0.72,-0.44);
  let a=sample_global_direction(direction,&profile).unwrap();let b=sample_global_direction(direction.scale(7.0),&profile).unwrap();
  assert_eq!(a.albedo,b.albedo);assert_eq!(a.height_m,b.height_m);assert_eq!(a.roughness,b.roughness);assert_eq!(a.material_id,b.material_id);
  assert!(a.height_m.is_finite()&&a.height_m>=-11000.0&&a.height_m<=9000.0);
  assert!(a.albedo.iter().all(|value|value.is_finite()&&*value>=0.0&&*value<=1.0));
  assert!(a.roughness.is_finite()&&a.roughness>=0.0&&a.roughness<=1.0);
 }
 #[test]
 fn global_direction_sampler_rejects_invalid_inputs(){
  let profile=earth();
  assert!(sample_global_direction(Vec3::new(0.0,0.0,0.0),&profile).is_err());
  let mut invalid=profile.clone();invalid.mean_radius_m=f64::NAN;
  assert!(sample_global_direction(Vec3::new(1.0,0.0,0.0),&invalid).is_err());
 }

 #[test]
 fn every_catalogued_solar_system_body_profile_has_finite_global_samples(){
  let ids=["mercury","venus","earth","mars","moon","phobos","deimos","io","europa","ganymede","callisto","titan","triton","amalthea","thebe","adrastea","metis","himalia","mimas","enceladus","tethys","dione","rhea","hyperion","iapetus","phoebe","janus","epimetheus","helene","atlas","prometheus","pandora","pan","miranda","ariel","umbriel","titania","oberon","naiad","thalassa","despina","galatea","larissa","proteus","nereid","jupiter","saturn","uranus","neptune"];
  for id in ids{
   let mut profile=earth();profile.body_id=id.into();
   profile.kind=match id{"jupiter"|"saturn"=>"gas-giant","uranus"|"neptune"=>"ice-giant","io"|"venus"=>"volcanic","europa"|"ganymede"|"callisto"|"titan"|"triton"|"amalthea"|"mimas"|"enceladus"|"tethys"|"dione"|"rhea"|"hyperion"|"iapetus"|"phoebe"|"janus"|"epimetheus"|"helene"|"atlas"|"prometheus"|"pandora"|"pan"|"miranda"|"ariel"|"umbriel"|"titania"|"oberon"|"naiad"|"thalassa"|"despina"|"galatea"|"larissa"|"proteus"|"nereid"=>"icy",_=>"rocky"}.into();
   let sample=sample_global_direction(Vec3::new(0.31,0.72,-0.44),&profile).unwrap_or_else(|error|panic!("{id}: {error}"));
   assert!(sample.albedo.iter().all(|value|value.is_finite()&&*value>=0.0&&*value<=1.0),"{id} albedo");
   assert!(sample.height_m.is_finite(),"{id} height");
   assert!(sample.roughness.is_finite()&&sample.roughness>=0.0&&sample.roughness<=1.0,"{id} roughness");
   assert!(sample.material_id<=26,"{id} material id");
   let tile=generate_tile(0,"",8,1,&profile).unwrap_or_else(|error|panic!("{id} tile: {error}"));
   assert_eq!(tile.height.len(),100,"{id} height page size");
   assert!(tile.height.iter().all(|value|value.is_finite()),"{id} tile height");
  }
 }

 #[test]
 fn major_worlds_have_distinct_deterministic_geology_signatures(){
  let ids=["mercury","venus","earth","mars","io","europa","ganymede","callisto","titan","enceladus","iapetus","miranda","triton"];
  let mut signatures=std::collections::HashSet::new();
  for id in ids{
   let mut profile=earth();profile.body_id=id.into();
   profile.kind=match id{"venus"|"io"=>"volcanic","europa"|"ganymede"|"callisto"|"titan"|"enceladus"|"iapetus"|"miranda"|"triton"=>"icy",_=>"rocky"}.into();
   let sample=sample_global_direction(Vec3::new(0.31,0.72,-0.44),&profile).unwrap();
   let signature=((sample.albedo[0]*255.0).round() as u8,(sample.albedo[1]*255.0).round() as u8,(sample.albedo[2]*255.0).round() as u8,sample.material_id);
   signatures.insert(signature);
   let repeat=sample_global_direction(Vec3::new(0.31,0.72,-0.44),&profile).unwrap();
   assert_eq!(sample.albedo,repeat.albedo,"{id} must be deterministic");
   assert_eq!(sample.material_id,repeat.material_id,"{id} material must be deterministic");
  }
  assert!(signatures.len()>=11,"named worlds must not collapse to one generic palette");
 }

 #[test]
 fn parent_and_child_tiles_sample_identical_global_macro_surface_at_matching_directions(){
  let profile=earth();let parent=resolve_tile(0,"").unwrap();let child=resolve_tile(0,"0").unwrap();
  for (u,v) in [(0.0,0.0),(0.5,0.0),(0.0,0.5),(0.5,0.5),(0.25,0.25)]{
   let parent_direction=barycentric_direction(parent.triangle,u*0.5,v*0.5).unwrap();
   let child_direction=barycentric_direction(child.triangle,u,v).unwrap();
   assert!(parent_direction.sub(child_direction).norm()<1e-12);
   let a=sample_global_direction(parent_direction,&profile).unwrap();
   let b=sample_global_direction(child_direction,&profile).unwrap();
   for channel in 0..3{assert!((a.albedo[channel]-b.albedo[channel]).abs()<1e-12);}
   assert!((a.height_m-b.height_m).abs()<1e-7);assert!((a.roughness-b.roughness).abs()<1e-12);assert_eq!(a.material_id,b.material_id);
  }
 }

 #[test]
 fn sediment_transport_increases_with_runoff_source_and_basin_convergence(){
  let dry=sediment_transport_factor(0.0,0.0,0.8,0.8);
  let runoff=sediment_transport_factor(0.8,0.0,0.8,0.8);
  let wind=sediment_transport_factor(0.0,0.8,0.8,0.8);
  let richer=sediment_transport_factor(0.8,0.0,1.0,0.8);
  let basin=sediment_transport_factor(0.8,0.0,0.8,1.0);
  assert_eq!(dry,0.0);
  assert!(runoff>dry&&wind>dry&&richer>runoff&&basin>runoff);
  assert!((0.0..=1.0).contains(&basin));
 }

 #[test]
 fn secondary_precipitation_is_bounded_and_increases_with_available_products(){
  let dry=secondary_precipitation_factor(0.8,0.0,0.7,0.6,0.5);
  let wet=secondary_precipitation_factor(0.8,0.7,0.7,0.6,0.5);
  let richer=secondary_precipitation_factor(0.8,0.7,0.9,0.6,0.5);
  assert_eq!(dry,0.0);
  assert!(wet>dry&&richer>wet);
  assert!((0.0..=1.0).contains(&richer));
 }

}
