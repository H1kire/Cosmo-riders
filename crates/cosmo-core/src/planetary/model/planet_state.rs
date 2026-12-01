use serde::{Deserialize, Serialize};

use super::{decimal_string::{i64_string, u64_string}, RegionId};

/// Increment when the serialized snapshot contract changes incompatibly.
pub const PLANETARY_STATE_SCHEMA_VERSION: u32 = 1;

/// Coarse whole-body environmental state. Fractions are normalized to [0, 1].
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalState {
    pub mean_environment_temperature_k: f64,
    pub atmospheric_pressure_pa: Option<f64>,
    pub cloud_cover_fraction: f64,
    /// None for bodies without a meaningful solid-surface liquid reservoir.
    pub surface_water_fraction: Option<f64>,
    /// None for bodies without a meaningful solid-surface ice reservoir.
    pub surface_ice_fraction: Option<f64>,
    pub geological_activity_index: f64,
}

/// Environmental summary for one stable simulation region.
/// This is independent of surface mesh tiles and visual LOD.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionalState {
    pub region_id: RegionId,
    #[serde(with = "i64_string")]
    pub updated_at_game_micros: i64,
    pub mean_environment_temperature_k: f64,
    pub cloud_cover_fraction: f64,
    pub precipitation_mm_per_day: Option<f64>,
    pub surface_water_fraction: Option<f64>,
    pub surface_ice_fraction: Option<f64>,
    pub erosion_rate_m_per_year: Option<f64>,
    /// Monotonic deterministic event cursor, serialized as a decimal string.
    #[serde(with = "u64_string")]
    pub event_sequence: u64,
}

/// Authoritative, serializable simulation snapshot for one celestial body.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanetarySnapshot {
    pub schema_version: u32,
    pub model_version: u32,
    pub body_id: String,
    #[serde(with = "u64_string")]
    pub revision: u64,
    /// Integer microseconds on the game's simulation clock, not wall-clock time.
    #[serde(with = "i64_string")]
    pub simulation_time_game_micros: i64,
    pub global: GlobalState,
    pub regions: Vec<RegionalState>,
}
