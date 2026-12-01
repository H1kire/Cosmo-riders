use serde::{Deserialize, Serialize};

use super::PlanetEnvironmentProfile;

/// Static or slowly changing inputs used to initialize planetary simulation.
/// All physical quantities use SI units. A negative rotation period represents
/// retrograde rotation; zero is invalid and will be rejected by validation.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanetDefinition {
    pub body_id: String,
    pub seed: u64,
    pub mass_kg: f64,
    pub mean_radius_m: f64,
    pub surface_gravity_m_s2: f64,
    pub rotation_period_seconds: f64,
    pub axial_tilt_radians: f64,
    pub mean_stellar_irradiance_w_m2: f64,
    pub geothermal_heat_flux_w_m2: f64,
    pub profile: PlanetEnvironmentProfile,
}
