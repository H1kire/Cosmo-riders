use std::collections::{HashMap, HashSet};
use super::thermal_reservoir::ThermalReservoirSnapshot;
use super::thermal_transfer::{temperature_from_sensible_energy_k, ThermalTransferBatch, ThermalTransferEvent};
use super::thermal_exchange::ThermalExchangeProposal;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ThermalIntegrationError {
    InvalidInterval,
    SnapshotTimeMismatch,
    ScopeMismatch,
    DuplicateReservoirId,
    DuplicateEventId,
    SequenceNotIncreasing,
    EventOutsideInterval,
    InvalidEnergy,
    InvalidEndpoint,
    SameEndpoint,
    SourceEnergyUnavailable,
    NumericOverflow,
    EmptyEventId,
    BudgetExceeded,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ThermalIntegrationBudget {
    pub max_events: usize,
    pub max_reservoirs: usize,
}

/// Convert a calculated proposal into a journal event. The caller owns the
/// monotonically increasing sequence, event ID, and game timestamp.
pub fn proposal_to_event(
    proposal: &ThermalExchangeProposal,
    event_id: String,
    sequence: u64,
    occurred_at_game_micros: i64,
) -> Result<ThermalTransferEvent, ThermalIntegrationError> {
    if event_id.trim().is_empty() { return Err(ThermalIntegrationError::EmptyEventId); }
    if !proposal.energy_j.is_finite() || proposal.energy_j <= 0.0 {
        return Err(ThermalIntegrationError::InvalidEnergy);
    }
    if proposal.source_reservoir_id.trim().is_empty()
        || proposal.destination_reservoir_id.trim().is_empty() {
        return Err(ThermalIntegrationError::InvalidEndpoint);
    }
    if proposal.source_reservoir_id == proposal.destination_reservoir_id {
        return Err(ThermalIntegrationError::SameEndpoint);
    }
    Ok(ThermalTransferEvent {
        event_id, sequence, occurred_at_game_micros, process: proposal.process.clone(),
        source_reservoir_id: proposal.source_reservoir_id.clone(),
        destination_reservoir_id: proposal.destination_reservoir_id.clone(),
        energy_j: proposal.energy_j,
    })
}

/// Applies an entire same-scope batch atomically to a cloned snapshot.
/// No partial result is returned on any error. Global/Regional reconciliation
/// remains a separate boundary operation and is deliberately not accepted here.
pub fn apply_thermal_transfer_batch(
    opening: &ThermalReservoirSnapshot,
    batch: &ThermalTransferBatch,
) -> Result<ThermalReservoirSnapshot, ThermalIntegrationError> {
    apply_thermal_transfer_batch_with_budget(opening, batch, ThermalIntegrationBudget {
        max_events: usize::MAX, max_reservoirs: usize::MAX,
    })
}

/// Bounded variant for the planetary scheduler. Limits are checked before
/// cloning or replaying, so an oversized batch consumes no partial work.
pub fn apply_thermal_transfer_batch_with_budget(
    opening: &ThermalReservoirSnapshot,
    batch: &ThermalTransferBatch,
    budget: ThermalIntegrationBudget,
) -> Result<ThermalReservoirSnapshot, ThermalIntegrationError> {
    if batch.events.len() > budget.max_events || opening.reservoirs.len() > budget.max_reservoirs {
        return Err(ThermalIntegrationError::BudgetExceeded);
    }
    if batch.interval_start_game_micros < 0
        || batch.interval_end_game_micros < batch.interval_start_game_micros {
        return Err(ThermalIntegrationError::InvalidInterval);
    }
    if opening.accounted_at_game_micros != batch.interval_start_game_micros {
        return Err(ThermalIntegrationError::SnapshotTimeMismatch);
    }
    let mut reservoirs = opening.reservoirs.clone();
    let mut index = HashMap::new();
    for (i, reservoir) in reservoirs.iter().enumerate() {
        if index.insert(reservoir.reservoir_id.clone(), i).is_some() {
            return Err(ThermalIntegrationError::DuplicateReservoirId);
        }
    }
    let mut event_ids = HashSet::new();
    let mut previous_sequence = None;
    for event in &batch.events {
        if event.event_id.trim().is_empty() { return Err(ThermalIntegrationError::EmptyEventId); }
        if !event_ids.insert(event.event_id.as_str()) { return Err(ThermalIntegrationError::DuplicateEventId); }
        if let Some(previous) = previous_sequence {
            if event.sequence <= previous { return Err(ThermalIntegrationError::SequenceNotIncreasing); }
        }
        previous_sequence = Some(event.sequence);
        if event.occurred_at_game_micros < batch.interval_start_game_micros
            || event.occurred_at_game_micros > batch.interval_end_game_micros {
            return Err(ThermalIntegrationError::EventOutsideInterval);
        }
        if !event.energy_j.is_finite() || event.energy_j <= 0.0 {
            return Err(ThermalIntegrationError::InvalidEnergy);
        }
        if event.source_reservoir_id == event.destination_reservoir_id {
            return Err(ThermalIntegrationError::SameEndpoint);
        }
        let source_index = *index.get(&event.source_reservoir_id).ok_or(ThermalIntegrationError::InvalidEndpoint)?;
        let destination_index = *index.get(&event.destination_reservoir_id).ok_or(ThermalIntegrationError::InvalidEndpoint)?;
        let source = &reservoirs[source_index];
        let destination = &reservoirs[destination_index];
        let source_energy = source.sensible_energy_change_j().ok_or(ThermalIntegrationError::NumericOverflow)?;
        let destination_energy = destination.sensible_energy_change_j().ok_or(ThermalIntegrationError::NumericOverflow)?;
        let next_source_energy = source_energy - event.energy_j;
        let next_destination_energy = destination_energy + event.energy_j;
        let next_source_temperature = temperature_from_sensible_energy_k(
            next_source_energy, source.mass_kg, source.specific_heat_capacity_j_per_kg_k,
            source.reference_temperature_k,
        ).ok_or(ThermalIntegrationError::SourceEnergyUnavailable)?;
        let next_destination_temperature = temperature_from_sensible_energy_k(
            next_destination_energy, destination.mass_kg,
            destination.specific_heat_capacity_j_per_kg_k, destination.reference_temperature_k,
        ).ok_or(ThermalIntegrationError::NumericOverflow)?;
        reservoirs[source_index].temperature_k = next_source_temperature;
        reservoirs[destination_index].temperature_k = next_destination_temperature;
    }
    Ok(ThermalReservoirSnapshot {
        accounted_at_game_micros: batch.interval_end_game_micros,
        scope: opening.scope.clone(),
        reservoirs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::thermal_reservoir::{ThermalReservoir, ThermalReservoirKind, ThermalScope};
    use super::super::thermal_transfer::ThermalTransferProcess;

    fn snapshot() -> ThermalReservoirSnapshot {
        ThermalReservoirSnapshot {
            accounted_at_game_micros: 100,
            scope: ThermalScope::Regional { region_id: 7 },
            reservoirs: vec![
                ThermalReservoir { reservoir_id: "hot".into(), kind: ThermalReservoirKind::SurfaceSolid,
                    mass_kg: 10.0, specific_heat_capacity_j_per_kg_k: 100.0,
                    temperature_k: 300.0, reference_temperature_k: 200.0 },
                ThermalReservoir { reservoir_id: "cold".into(), kind: ThermalReservoirKind::SurfaceIce,
                    mass_kg: 10.0, specific_heat_capacity_j_per_kg_k: 100.0,
                    temperature_k: 200.0, reference_temperature_k: 200.0 },
            ],
        }
    }
    fn batch(energy: f64) -> ThermalTransferBatch {
        ThermalTransferBatch { interval_start_game_micros: 100, interval_end_game_micros: 200,
            events: vec![ThermalTransferEvent { event_id: "e1".into(), sequence: 1,
                occurred_at_game_micros: 150, process: ThermalTransferProcess::Conduction,
                source_reservoir_id: "hot".into(), destination_reservoir_id: "cold".into(),
                energy_j: energy }] }
    }

    #[test]
    fn applies_energy_and_updates_temperatures_conservatively() {
        let before = snapshot();
        let after = apply_thermal_transfer_batch(&before, &batch(10_000.0)).unwrap();
        assert!((after.reservoirs[0].temperature_k - 290.0).abs() < 1e-10);
        assert!((after.reservoirs[1].temperature_k - 210.0).abs() < 1e-10);
        assert!((before.total_sensible_energy_change_j().unwrap()
            - after.total_sensible_energy_change_j().unwrap()).abs() < 1e-8);
        assert_eq!(after.accounted_at_game_micros, 200);
    }

    #[test]
    fn batch_is_atomic_when_later_event_is_invalid() {
        let before = snapshot();
        let mut invalid = batch(1_000.0);
        invalid.events.push(ThermalTransferEvent { event_id: "e2".into(), sequence: 2,
            occurred_at_game_micros: 180, process: ThermalTransferProcess::Conduction,
            source_reservoir_id: "missing".into(), destination_reservoir_id: "cold".into(),
            energy_j: 1.0 });
        assert_eq!(apply_thermal_transfer_batch(&before, &invalid), Err(ThermalIntegrationError::InvalidEndpoint));
        assert_eq!(before.reservoirs[0].temperature_k, 300.0);
    }

    #[test]
    fn rejects_batches_over_scheduler_budget_before_replay() {
        let result = apply_thermal_transfer_batch_with_budget(
            &snapshot(), &batch(1.0),
            ThermalIntegrationBudget { max_events: 0, max_reservoirs: 10 },
        );
        assert_eq!(result, Err(ThermalIntegrationError::BudgetExceeded));
    }

    #[test]
    fn rejects_overdraw_and_duplicate_event_ids() {
        assert_eq!(apply_thermal_transfer_batch(&snapshot(), &batch(2_000_000.0)),
            Err(ThermalIntegrationError::SourceEnergyUnavailable));
        let mut duplicate = batch(1.0);
        duplicate.events.push(duplicate.events[0].clone());
        assert_eq!(apply_thermal_transfer_batch(&snapshot(), &duplicate),
            Err(ThermalIntegrationError::DuplicateEventId));
    }
}
