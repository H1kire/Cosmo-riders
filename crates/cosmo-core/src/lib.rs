pub mod geometry;
pub mod physics;
pub mod physics_world;
pub mod surface;
pub mod wasm;
pub mod planetary;

pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");
pub mod wasm_physics;
pub mod maneuvers;
pub mod nbody;
pub mod propulsion;
