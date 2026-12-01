use serde::{Deserialize, Serialize};

/// Integrated energy terms for one body-wide accounting interval.
/// All energy quantities are joules; this is not an instantaneous power sample.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceEnergyBudget {
    #[serde(with = "super::decimal_string::i64_string")]
    pub interval_start_game_micros: i64,
    #[serde(with = "super::decimal_string::i64_string")]
    pub interval_end_game_micros: i64,
    pub stellar_incident_j: f64,
    pub stellar_reflected_j: f64,
    pub thermal_radiated_j: f64,
    pub geothermal_input_j: f64,
    pub other_external_input_j: f64,
    pub other_external_output_j: f64,
    /// Signed internal latent-heat exchange diagnostic; excluded from whole-body balance.
    pub latent_heat_exchange_j: f64,
    /// Signed change in combined stored body energy.
    pub stored_energy_change_j: f64,
}

impl SurfaceEnergyBudget {
    pub fn duration_seconds(&self) -> Option<f64> {
        let duration_micros = self.interval_end_game_micros.checked_sub(self.interval_start_game_micros)?;
        if duration_micros <= 0 { return None; }
        Some(duration_micros as f64 / 1_000_000.0)
    }

    pub fn mean_power_w(energy_j: f64, duration_seconds: f64) -> Option<f64> {
        if !energy_j.is_finite() || !duration_seconds.is_finite() || duration_seconds <= 0.0 {
            return None;
        }
        let power = energy_j / duration_seconds;
        power.is_finite().then_some(power)
    }

    pub fn net_external_energy_j(&self) -> f64 {
        self.stellar_incident_j - self.stellar_reflected_j
            - self.thermal_radiated_j + self.geothermal_input_j
            + self.other_external_input_j - self.other_external_output_j
    }

    pub fn balance_residual_j(&self) -> f64 {
        self.stored_energy_change_j - self.net_external_energy_j()
    }
}
