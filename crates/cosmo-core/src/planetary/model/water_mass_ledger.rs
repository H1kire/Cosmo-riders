use serde::{Deserialize, Serialize};

/// Absolute water mass in one physical reservoir, expressed in kilograms.
///
/// These values are inventory stocks at one simulation instant. They are not
/// coverage fractions, volumes, rates, or per-second transfer amounts.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterReservoirMasses {
    pub surface_liquid_kg: f64,
    pub surface_ice_kg: f64,
    pub subsurface_liquid_kg: f64,
    pub subsurface_ice_kg: f64,
    pub atmospheric_vapor_kg: f64,
    /// Combined suspended liquid and ice condensate in the atmosphere.
    pub atmospheric_condensate_kg: f64,
}

impl WaterReservoirMasses {
    /// Sum all reservoir stocks. Returns None if floating-point addition
    /// overflows to a non-finite value.
    pub fn total_mass_kg(&self) -> Option<f64> {
        let total = self.surface_liquid_kg
            + self.surface_ice_kg
            + self.subsurface_liquid_kg
            + self.subsurface_ice_kg
            + self.atmospheric_vapor_kg
            + self.atmospheric_condensate_kg;
        total.is_finite().then_some(total)
    }
}

/// Body-wide authoritative water inventory at a specific game-time instant.
///
/// Regional inventories may later use the same reservoir structure, but must
/// remain explicitly scoped and must not be silently added to this body-wide
/// total unless their regions form a proven, non-overlapping partition.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterMassLedger {
    /// Integer microseconds on the simulation clock, serialized as a string.
    #[serde(with = "super::decimal_string::i64_string")]
    pub accounted_at_game_micros: i64,
    pub reservoirs: WaterReservoirMasses,
}

impl WaterMassLedger {
    pub fn total_mass_kg(&self) -> Option<f64> {
        self.reservoirs.total_mass_kg()
    }
}
