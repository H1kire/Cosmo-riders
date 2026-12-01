use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThermalReservoirKind {
    SurfaceSolid, SurfaceLiquid, SurfaceIce, Atmosphere, Subsurface,
    GasGiantAtmosphere, IceGiantAtmosphere,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ThermalScope {
    Global,
    Regional { region_id: u32 },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalReservoir {
    pub reservoir_id: String,
    pub kind: ThermalReservoirKind,
    pub mass_kg: f64,
    pub specific_heat_capacity_j_per_kg_k: f64,
    pub temperature_k: f64,
    pub reference_temperature_k: f64,
}

impl ThermalReservoir {
    pub fn sensible_energy_change_j(&self) -> Option<f64> {
        if !self.mass_kg.is_finite() || self.mass_kg <= 0.0
            || !self.specific_heat_capacity_j_per_kg_k.is_finite()
            || self.specific_heat_capacity_j_per_kg_k <= 0.0
            || !self.temperature_k.is_finite() || self.temperature_k <= 0.0
            || !self.reference_temperature_k.is_finite() || self.reference_temperature_k <= 0.0 {
            return None;
        }
        let value = self.mass_kg * self.specific_heat_capacity_j_per_kg_k
            * (self.temperature_k - self.reference_temperature_k);
        value.is_finite().then_some(value)
    }
    pub fn heat_capacity_j_per_k(&self) -> Option<f64> {
        let value = self.mass_kg * self.specific_heat_capacity_j_per_kg_k;
        (value.is_finite() && value > 0.0).then_some(value)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalReservoirSnapshot {
    #[serde(with = "super::decimal_string::i64_string")]
    pub accounted_at_game_micros: i64,
    pub scope: ThermalScope,
    pub reservoirs: Vec<ThermalReservoir>,
}

impl ThermalReservoirSnapshot {
    pub fn total_sensible_energy_change_j(&self) -> Option<f64> {
        let mut total = 0.0;
        for reservoir in &self.reservoirs {
            total += reservoir.sensible_energy_change_j()?;
            if !total.is_finite() { return None; }
        }
        Some(total)
    }
}
