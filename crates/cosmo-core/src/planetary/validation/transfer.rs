use std::collections::{HashMap, HashSet};
use super::super::model::{
    temperature_from_sensible_energy_k, ThermalBoundaryAccounting, ThermalBoundaryTransferBatch,
    ThermalReservoirSnapshot, ThermalTransferBatch,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThermalTransferValidationCode {
    IntervalInvalid, TimestampOutOfRange, EventIdInvalid, DuplicateEventId,
    SequenceNotIncreasing, EnergyInvalid, SameReservoir, UnknownReservoir,
    ReservoirSetChanged, ReservoirPropertiesChanged, SourceEnergyUnavailable,
    ReplayOverflow, ClosingEnergyMismatch, BoundaryIdInvalid, BoundaryRegionMismatch,
    BoundaryReservoirMissing, BoundarySemanticsInvalid,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThermalTransferValidationIssue {
    pub path: String,
    pub code: ThermalTransferValidationCode,
    pub message: &'static str,
}

fn issue(path: impl Into<String>, code: ThermalTransferValidationCode, message: &'static str) -> ThermalTransferValidationIssue {
    ThermalTransferValidationIssue { path: path.into(), code, message }
}

fn valid_interval(start: i64, end: i64) -> bool { start >= 0 && end >= start }

/// Replays an internal heat-transfer journal between two snapshots of the same
/// scope. Reservoir mass, material heat capacity, reference temperature and IDs
/// must remain stable throughout this transfer-only interval.
pub fn validate_thermal_transfer_batch(
    opening: &ThermalReservoirSnapshot,
    closing: &ThermalReservoirSnapshot,
    batch: &ThermalTransferBatch,
) -> Vec<ThermalTransferValidationIssue> {
    use ThermalTransferValidationCode as C;
    let mut out = Vec::new();
    for (label, snapshot) in [("opening", opening), ("closing", closing)] {
        for problem in super::thermal::validate_thermal_reservoir_snapshot(snapshot) {
            out.push(issue(format!("{label}.{}", problem.path), C::ReservoirPropertiesChanged, problem.message));
        }
    }
    if !valid_interval(batch.interval_start_game_micros, batch.interval_end_game_micros) {
        out.push(issue("interval", C::IntervalInvalid, "Thermal transfer interval must be non-negative and ordered."));
    }
    if opening.accounted_at_game_micros != batch.interval_start_game_micros
        || closing.accounted_at_game_micros != batch.interval_end_game_micros {
        out.push(issue("snapshots.accountedAtGameMicros", C::IntervalInvalid, "Opening and closing snapshot times must match the batch interval."));
    }
    if opening.scope != closing.scope {
        out.push(issue("scope", C::ReservoirPropertiesChanged, "An internal transfer batch cannot cross Global/Regional scopes."));
    }

    let mut opening_map = HashMap::new();
    let mut closing_map = HashMap::new();
    for r in &opening.reservoirs { opening_map.insert(r.reservoir_id.clone(), r); }
    for r in &closing.reservoirs { closing_map.insert(r.reservoir_id.clone(), r); }
    if opening_map.len() != closing_map.len()
        || opening_map.keys().any(|id| !closing_map.contains_key(id)) {
        out.push(issue("reservoirs", C::ReservoirSetChanged, "Transfer-only replay cannot create or remove reservoirs."));
    }

    let mut replay: HashMap<String, f64> = HashMap::new();
    let mut replay_possible = opening_map.len() == closing_map.len()
        && opening_map.keys().all(|id| closing_map.contains_key(id));
    for (id, r) in &opening_map {
        if let Some(end) = closing_map.get(id) {
            if r.kind != end.kind || r.mass_kg != end.mass_kg
                || r.specific_heat_capacity_j_per_kg_k != end.specific_heat_capacity_j_per_kg_k
                || r.reference_temperature_k != end.reference_temperature_k {
                out.push(issue(format!("reservoirs.{id}"), C::ReservoirPropertiesChanged, "Reservoir identity, mass, material heat capacity and reference temperature must remain unchanged during transfer replay."));
                replay_possible = false;
            }
        }
        match r.sensible_energy_change_j() {
            Some(value) => { replay.insert((*id).to_owned(), value); }
            None => { replay_possible = false; }
        }
    }

    let mut event_ids = HashSet::new();
    let mut previous_sequence = None;
    for (index, event) in batch.events.iter().enumerate() {
        let p = format!("events[{index}]");
        if event.event_id.trim().is_empty() {
            out.push(issue(format!("{p}.eventId"), C::EventIdInvalid, "Event ID must not be empty."));
        } else if !event_ids.insert(event.event_id.as_str()) {
            out.push(issue(format!("{p}.eventId"), C::DuplicateEventId, "Event IDs must be unique within the batch."));
        }
        if let Some(previous) = previous_sequence {
            if event.sequence <= previous {
                out.push(issue(format!("{p}.sequence"), C::SequenceNotIncreasing, "Event sequence must strictly increase."));
            }
        }
        previous_sequence = Some(event.sequence);
        if event.occurred_at_game_micros < batch.interval_start_game_micros
            || event.occurred_at_game_micros > batch.interval_end_game_micros {
            out.push(issue(format!("{p}.occurredAtGameMicros"), C::TimestampOutOfRange, "Event timestamp must lie inside the batch interval."));
        }
        if !event.energy_j.is_finite() || event.energy_j <= 0.0 {
            out.push(issue(format!("{p}.energyJ"), C::EnergyInvalid, "Transferred energy must be finite and strictly positive."));
            replay_possible = false;
            continue;
        }
        if event.source_reservoir_id == event.destination_reservoir_id {
            out.push(issue(format!("{p}.destinationReservoirId"), C::SameReservoir, "Heat transfer source and destination must differ."));
            replay_possible = false;
            continue;
        }
        if !opening_map.contains_key(&event.source_reservoir_id)
            || !opening_map.contains_key(&event.destination_reservoir_id) {
            out.push(issue(p, C::UnknownReservoir, "Both transfer endpoints must exist in the opening snapshot."));
            replay_possible = false;
            continue;
        }
        if !replay_possible { continue; }

        let source = replay.get_mut(&event.source_reservoir_id).expect("validated source endpoint");
        *source -= event.energy_j;
        let source_reservoir = opening_map.get(&event.source_reservoir_id).expect("validated source");
        if temperature_from_sensible_energy_k(*source, source_reservoir.mass_kg,
            source_reservoir.specific_heat_capacity_j_per_kg_k, source_reservoir.reference_temperature_k).is_none() {
            out.push(issue(format!("{p}.energyJ"), C::SourceEnergyUnavailable, "Transfer would drive the source reservoir to zero kelvin or below."));
            replay_possible = false;
            continue;
        }
        let destination = replay.get_mut(&event.destination_reservoir_id).expect("validated destination endpoint");
        *destination += event.energy_j;
        if !destination.is_finite() {
            out.push(issue(format!("{p}.energyJ"), C::ReplayOverflow, "Transfer causes sensible-energy overflow."));
            replay_possible = false;
        }
    }

    if replay_possible {
        for (id, target) in &closing_map {
            let Some(actual) = replay.get(id) else { continue; };
            let Some(expected) = target.sensible_energy_change_j() else { continue; };
            let tolerance = 1.0_f64.max(actual.abs()).max(expected.abs()) * 1.0e-9;
            if (actual - expected).abs() > tolerance {
                out.push(issue(format!("closing.reservoirs.{id}.temperatureK"), C::ClosingEnergyMismatch, "Replayed heat transfers do not reproduce the closing reservoir energy."));
            }
        }
        let opening_total = opening.total_sensible_energy_change_j();
        let closing_total = closing.total_sensible_energy_change_j();
        if let (Some(a), Some(b)) = (opening_total, closing_total) {
            let tolerance = 1.0_f64.max(a.abs()).max(b.abs()) * 1.0e-9;
            if (a - b).abs() > tolerance {
                out.push(issue("closing.reservoirs", C::ClosingEnergyMismatch, "Internal heat exchange must conserve total sensible energy."));
            }
        }
    }
    out
}

/// Validate cross-scale reconciliation metadata. This is deliberately separate
/// from internal replay: Global aggregates and Regional subsets can describe the
/// same physical energy and must never be applied as two independent stocks.
pub fn validate_thermal_boundary_batch(
    global: &ThermalReservoirSnapshot,
    regional: &ThermalReservoirSnapshot,
    batch: &ThermalBoundaryTransferBatch,
) -> Vec<ThermalTransferValidationIssue> {
    use ThermalTransferValidationCode as C;
    let mut out = Vec::new();
    if !valid_interval(batch.interval_start_game_micros, batch.interval_end_game_micros)
        || global.accounted_at_game_micros != batch.interval_start_game_micros
        || regional.accounted_at_game_micros != batch.interval_end_game_micros
        || batch.interval_start_game_micros != batch.interval_end_game_micros {
        // Boundary records reconcile a paired set of snapshots at one accounting instant.
        // Time evolution belongs to the ordinary per-scope transfer batches.
        out.push(issue("interval", C::IntervalInvalid, "Cross-scale reconciliation requires paired snapshots at the same non-negative accounting time."));
    }
    let region_id = match &regional.scope {
        super::super::model::ThermalScope::Regional { region_id } => Some(*region_id),
        _ => None,
    };
    if !matches!(&global.scope, super::super::model::ThermalScope::Global) {
        out.push(issue("global.scope", C::BoundarySemanticsInvalid, "Global boundary endpoint must use Global scope."));
    }
    let mut seen_ids = HashSet::new();
    let mut previous_sequence = None;
    for (index, event) in batch.events.iter().enumerate() {
        let p = format!("events[{index}]");
        if event.event_id.trim().is_empty() {
            out.push(issue(format!("{p}.eventId"), C::EventIdInvalid, "Event ID must not be empty."));
        } else if !seen_ids.insert(event.event_id.as_str()) {
            out.push(issue(format!("{p}.eventId"), C::DuplicateEventId, "Event IDs must be unique within the boundary batch."));
        }
        if let Some(previous) = previous_sequence {
            if event.sequence <= previous {
                out.push(issue(format!("{p}.sequence"), C::SequenceNotIncreasing, "Boundary event sequence must strictly increase."));
            }
        }
        previous_sequence = Some(event.sequence);
        if event.occurred_at_game_micros != batch.interval_start_game_micros
            || event.occurred_at_game_micros != batch.interval_end_game_micros {
            out.push(issue(format!("{p}.occurredAtGameMicros"), C::TimestampOutOfRange, "Boundary reconciliation event must use the paired snapshot accounting time."));
        }
        if event.boundary_id.trim().is_empty() {
            out.push(issue(format!("{p}.boundaryId"), C::BoundaryIdInvalid, "Boundary ID must not be empty."));
        }
        if Some(event.region_id) != region_id {
            out.push(issue(format!("{p}.regionId"), C::BoundaryRegionMismatch, "Boundary event region must match the Regional snapshot."));
        }
        if !global.reservoirs.iter().any(|r| r.reservoir_id == event.global_reservoir_id)
            || !regional.reservoirs.iter().any(|r| r.reservoir_id == event.regional_reservoir_id) {
            out.push(issue(p.clone(), C::BoundaryReservoirMissing, "Both Global and Regional reservoir references must exist in their respective snapshots."));
        }
        if !event.energy_j.is_finite() || event.energy_j <= 0.0 {
            out.push(issue(format!("{p}.energyJ"), C::EnergyInvalid, "Boundary energy must be finite and strictly positive."));
        }
        if event.accounting == ThermalBoundaryAccounting::AggregationContribution
            && event.direction == super::super::model::ThermalBoundaryDirection::RegionalToGlobal {
            // Aggregation contribution records a Regional component flowing into
            // the aggregate view; it is metadata, not an additional physical transfer.
        } else if event.accounting == ThermalBoundaryAccounting::AggregationContribution {
            out.push(issue(format!("{p}.direction"), C::BoundarySemanticsInvalid, "Aggregation contributions must be directed RegionalToGlobal."));
        }
        if event.accounting == ThermalBoundaryAccounting::IndependentResidualExchange
            && event.direction == super::super::model::ThermalBoundaryDirection::GlobalToRegional
            && event.global_reservoir_id.trim().is_empty() {
            out.push(issue(format!("{p}.globalReservoirId"), C::BoundarySemanticsInvalid, "Residual exchange requires an explicit Global reservoir endpoint."));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planetary::model::{
        ThermalBoundaryDirection, ThermalReservoir, ThermalReservoirKind,
        ThermalReservoirSnapshot, ThermalScope, ThermalTransferEvent, ThermalTransferProcess,
    };

    fn reservoir(id: &str, temp: f64) -> ThermalReservoir {
        ThermalReservoir {
            reservoir_id: id.into(), kind: ThermalReservoirKind::SurfaceSolid,
            mass_kg: 1.0, specific_heat_capacity_j_per_kg_k: 100.0,
            temperature_k: temp, reference_temperature_k: 200.0,
        }
    }
    fn snapshot(time: i64, scope: ThermalScope, a: f64, b: f64) -> ThermalReservoirSnapshot {
        ThermalReservoirSnapshot {
            accounted_at_game_micros: time, scope,
            reservoirs: vec![reservoir("a", a), reservoir("b", b)],
        }
    }
    fn batch() -> ThermalTransferBatch {
        ThermalTransferBatch {
            interval_start_game_micros: 10, interval_end_game_micros: 20,
            events: vec![ThermalTransferEvent {
                event_id: "heat-1".into(), sequence: 1, occurred_at_game_micros: 15,
                process: ThermalTransferProcess::Conduction,
                source_reservoir_id: "a".into(), destination_reservoir_id: "b".into(),
                energy_j: 1_000.0,
            }],
        }
    }

    #[test]
    fn replays_internal_heat_and_conserves_energy() {
        let opening = snapshot(10, ThermalScope::Global, 210.0, 200.0);
        let closing = snapshot(20, ThermalScope::Global, 200.0, 210.0);
        assert!(validate_thermal_transfer_batch(&opening, &closing, &batch()).is_empty());
    }

    #[test]
    fn rejects_cross_scope_internal_transfer_and_unavailable_source() {
        let opening = snapshot(10, ThermalScope::Global, 205.0, 200.0);
        let closing = snapshot(20, ThermalScope::Regional { region_id: 4 }, 195.0, 210.0);
        let issues = validate_thermal_transfer_batch(&opening, &closing, &batch());
        assert!(issues.iter().any(|x| x.code == ThermalTransferValidationCode::ReservoirPropertiesChanged));
    }

    #[test]
    fn rejects_transfer_that_would_cool_source_below_absolute_zero() {
        let opening = snapshot(10, ThermalScope::Global, 205.0, 200.0);
        let closing = snapshot(20, ThermalScope::Global, 200.0, 205.0);
        let mut events = batch();
        events.events[0].energy_j = 30_000.0;
        let issues = validate_thermal_transfer_batch(&opening, &closing, &events);
        assert!(issues.iter().any(|x| x.code == ThermalTransferValidationCode::SourceEnergyUnavailable));
    }

    #[test]
    fn rejects_closing_energy_mismatch() {
        let opening = snapshot(10, ThermalScope::Global, 210.0, 200.0);
        let closing = snapshot(20, ThermalScope::Global, 201.0, 209.0);
        let issues = validate_thermal_transfer_batch(&opening, &closing, &batch());
        assert!(issues.iter().any(|x| x.code == ThermalTransferValidationCode::ClosingEnergyMismatch));
    }

    #[test]
    fn accepts_regional_aggregation_boundary_metadata() {
        use crate::planetary::model::{
            ThermalBoundaryAccounting, ThermalBoundaryTransferBatch, ThermalBoundaryTransferEvent,
        };
        let global = snapshot(10, ThermalScope::Global, 210.0, 200.0);
        let regional = snapshot(10, ThermalScope::Regional { region_id: 4 }, 210.0, 200.0);
        let boundary = ThermalBoundaryTransferBatch {
            interval_start_game_micros: 10, interval_end_game_micros: 10,
            events: vec![ThermalBoundaryTransferEvent {
                event_id: "aggregate-1".into(), sequence: 1, occurred_at_game_micros: 10,
                boundary_id: "region-4-boundary".into(), region_id: 4,
                global_reservoir_id: "a".into(), regional_reservoir_id: "a".into(),
                direction: ThermalBoundaryDirection::RegionalToGlobal,
                accounting: ThermalBoundaryAccounting::AggregationContribution, energy_j: 100.0,
            }],
        };
        assert!(validate_thermal_boundary_batch(&global, &regional, &boundary).is_empty());
    }
}
