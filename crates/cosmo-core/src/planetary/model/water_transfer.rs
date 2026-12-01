use serde::{Deserialize, Serialize};

use super::water_mass_ledger::WaterMassLedger;

/// A physical water reservoir or the explicit boundary outside the modeled body.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WaterReservoir {
    SurfaceLiquid,
    SurfaceIce,
    SubsurfaceLiquid,
    SubsurfaceIce,
    AtmosphericVapor,
    AtmosphericCondensate,
    ExternalBoundary,
}

/// Process label for a directed mass transfer. This is classification only;
/// it does not calculate the physical rate or trigger the process.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WaterTransferKind {
    Evaporation,
    Condensation,
    Precipitation,
    Freezing,
    Melting,
    Infiltration,
    Runoff,
    ExternalInput,
    ExternalOutput,
    Other,
}

/// One directed transfer of an absolute mass of water.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterTransferEvent {
    pub event_id: String,
    /// Strictly increasing sequence number within this transfer batch.
    #[serde(with = "super::decimal_string::u64_string")]
    pub sequence: u64,
    /// Event time in signed game-time microseconds, serialized as a string.
    #[serde(with = "super::decimal_string::i64_string")]
    pub occurred_at_game_micros: i64,
    pub kind: WaterTransferKind,
    pub source: WaterReservoir,
    pub destination: WaterReservoir,
    /// Positive absolute mass moved by this event, in kilograms.
    pub mass_kg: f64,
}

/// Ordered transfer journal for one body-wide accounting interval.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterTransferBatch {
    #[serde(with = "super::decimal_string::i64_string")]
    pub interval_start_game_micros: i64,
    #[serde(with = "super::decimal_string::i64_string")]
    pub interval_end_game_micros: i64,
    pub events: Vec<WaterTransferEvent>,
}

impl WaterTransferBatch {
    pub fn event_count(&self) -> usize {
        self.events.len()
    }
}

/// Read one reservoir stock. The external boundary has no stored inventory.
pub fn reservoir_mass_kg(
    reservoirs: &super::water_mass_ledger::WaterReservoirMasses,
    reservoir: WaterReservoir,
) -> Option<f64> {
    match reservoir {
        WaterReservoir::SurfaceLiquid => Some(reservoirs.surface_liquid_kg),
        WaterReservoir::SurfaceIce => Some(reservoirs.surface_ice_kg),
        WaterReservoir::SubsurfaceLiquid => Some(reservoirs.subsurface_liquid_kg),
        WaterReservoir::SubsurfaceIce => Some(reservoirs.subsurface_ice_kg),
        WaterReservoir::AtmosphericVapor => Some(reservoirs.atmospheric_vapor_kg),
        WaterReservoir::AtmosphericCondensate => Some(reservoirs.atmospheric_condensate_kg),
        WaterReservoir::ExternalBoundary => None,
    }
}

/// Replace one reservoir stock. ExternalBoundary is never a writable stock.
pub fn set_reservoir_mass_kg(
    reservoirs: &mut super::water_mass_ledger::WaterReservoirMasses,
    reservoir: WaterReservoir,
    mass_kg: f64,
) -> bool {
    match reservoir {
        WaterReservoir::SurfaceLiquid => reservoirs.surface_liquid_kg = mass_kg,
        WaterReservoir::SurfaceIce => reservoirs.surface_ice_kg = mass_kg,
        WaterReservoir::SubsurfaceLiquid => reservoirs.subsurface_liquid_kg = mass_kg,
        WaterReservoir::SubsurfaceIce => reservoirs.subsurface_ice_kg = mass_kg,
        WaterReservoir::AtmosphericVapor => reservoirs.atmospheric_vapor_kg = mass_kg,
        WaterReservoir::AtmosphericCondensate => reservoirs.atmospheric_condensate_kg = mass_kg,
        WaterReservoir::ExternalBoundary => return false,
    }
    true
}

/// Apply a single event to an inventory copy. Validation is intentionally
/// separate; this function assumes the event has already passed validation.
pub fn apply_water_transfer(
    ledger: &mut WaterMassLedger,
    event: &WaterTransferEvent,
) -> bool {
    if !event.mass_kg.is_finite()
        || event.mass_kg <= 0.0
        || event.source == event.destination
    {
        return false;
    }

    let source = reservoir_mass_kg(&ledger.reservoirs, event.source);
    let destination = reservoir_mass_kg(&ledger.reservoirs, event.destination);
    let next_source = match source {
        Some(value) if value >= event.mass_kg => Some(value - event.mass_kg),
        Some(_) => return false,
        None => None,
    };
    let next_destination = match destination {
        Some(value) => {
            let next = value + event.mass_kg;
            if !next.is_finite() {
                return false;
            }
            Some(next)
        }
        None => None,
    };

    // All failure conditions are checked before either stock is mutated.
    if let Some(value) = next_source {
        if !set_reservoir_mass_kg(&mut ledger.reservoirs, event.source, value) {
            return false;
        }
    }
    if let Some(value) = next_destination {
        if !set_reservoir_mass_kg(&mut ledger.reservoirs, event.destination, value) {
            return false;
        }
    }
    true
}
