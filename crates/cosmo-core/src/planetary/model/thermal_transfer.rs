use serde::{Deserialize, Serialize};
use super::thermal_reservoir::ThermalScope;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThermalTransferProcess {
    Conduction,
    SurfaceAtmosphereExchange,
    PhaseExchange,
    Other,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalTransferEvent {
    pub event_id: String,
    #[serde(with = "super::decimal_string::u64_string")]
    pub sequence: u64,
    #[serde(with = "super::decimal_string::i64_string")]
    pub occurred_at_game_micros: i64,
    pub process: ThermalTransferProcess,
    pub source_reservoir_id: String,
    pub destination_reservoir_id: String,
    pub energy_j: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalTransferBatch {
    #[serde(with = "super::decimal_string::i64_string")]
    pub interval_start_game_micros: i64,
    #[serde(with = "super::decimal_string::i64_string")]
    pub interval_end_game_micros: i64,
    pub events: Vec<ThermalTransferEvent>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThermalBoundaryDirection {
    GlobalToRegional,
    RegionalToGlobal,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ThermalBoundaryAccounting {
    AggregationContribution,
    IndependentResidualExchange,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalBoundaryTransferEvent {
    pub event_id: String,
    pub sequence: u64,
    pub occurred_at_game_micros: i64,
    pub boundary_id: String,
    pub region_id: u32,
    pub global_reservoir_id: String,
    pub regional_reservoir_id: String,
    pub direction: ThermalBoundaryDirection,
    pub accounting: ThermalBoundaryAccounting,
    pub energy_j: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalBoundaryTransferBatch {
    pub interval_start_game_micros: i64,
    pub interval_end_game_micros: i64,
    pub events: Vec<ThermalBoundaryTransferEvent>,
}

/// Convert a signed sensible-energy value into an absolute temperature.
/// This helper is intentionally pure; transfer replay does not mutate snapshots.
pub fn temperature_from_sensible_energy_k(
    energy_j: f64,
    mass_kg: f64,
    specific_heat_capacity_j_per_kg_k: f64,
    reference_temperature_k: f64,
) -> Option<f64> {
    let capacity = mass_kg * specific_heat_capacity_j_per_kg_k;
    if !energy_j.is_finite() || !capacity.is_finite() || capacity <= 0.0
        || !reference_temperature_k.is_finite() || reference_temperature_k <= 0.0 {
        return None;
    }
    let temperature = reference_temperature_k + energy_j / capacity;
    (temperature.is_finite() && temperature > 0.0).then_some(temperature)
}


#[cfg(test)]
mod serde_contract_tests {
    use super::*;

    #[test]
    fn transfer_batch_uses_decimal_strings_for_64_bit_integers() {
        let batch = ThermalTransferBatch {
            interval_start_game_micros: 9_007_199_254_740_993,
            interval_end_game_micros: 9_007_199_254_740_999,
            events: vec![ThermalTransferEvent {
                event_id: "event-1".into(),
                sequence: 9_007_199_254_741_001,
                occurred_at_game_micros: 9_007_199_254_740_995,
                process: ThermalTransferProcess::Conduction,
                source_reservoir_id: "hot".into(),
                destination_reservoir_id: "cold".into(),
                energy_j: 12.5,
            }],
        };
        let json = serde_json::to_value(&batch).unwrap();
        assert_eq!(json["intervalStartGameMicros"], "9007199254740993");
        assert_eq!(json["events"][0]["sequence"], "9007199254741001");
        let restored: ThermalTransferBatch = serde_json::from_value(json).unwrap();
        assert_eq!(restored.interval_start_game_micros, batch.interval_start_game_micros);
        assert_eq!(restored.events[0].sequence, batch.events[0].sequence);
    }
}
