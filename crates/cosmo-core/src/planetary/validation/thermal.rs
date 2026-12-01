use std::collections::HashSet;
use super::super::model::ThermalReservoirSnapshot;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThermalValidationCode {
    NegativeGameTime, EmptyReservoirId, DuplicateReservoirId, MassInvalid,
    SpecificHeatCapacityInvalid, TemperatureInvalid, ReferenceTemperatureInvalid,
    HeatCapacityOverflow, SensibleEnergyOverflow,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThermalValidationIssue {
    pub path: String,
    pub code: ThermalValidationCode,
    pub message: &'static str,
}
fn issue(path: impl Into<String>, code: ThermalValidationCode, message: &'static str) -> ThermalValidationIssue {
    ThermalValidationIssue { path: path.into(), code, message }
}

pub fn validate_thermal_reservoir_snapshot(snapshot: &ThermalReservoirSnapshot) -> Vec<ThermalValidationIssue> {
    let mut out = Vec::new();
    if snapshot.accounted_at_game_micros < 0 {
        out.push(issue("accountedAtGameMicros", ThermalValidationCode::NegativeGameTime,
            "Thermal snapshot time must not be negative."));
    }
    let mut ids = HashSet::with_capacity(snapshot.reservoirs.len());
    for (index, r) in snapshot.reservoirs.iter().enumerate() {
        let base = format!("reservoirs[{index}]");
        if r.reservoir_id.trim().is_empty() {
            out.push(issue(format!("{base}.reservoirId"), ThermalValidationCode::EmptyReservoirId,
                "Reservoir ID must not be empty."));
        } else if !ids.insert(r.reservoir_id.as_str()) {
            out.push(issue(format!("{base}.reservoirId"), ThermalValidationCode::DuplicateReservoirId,
                "Reservoir ID must be unique within its thermal scope."));
        }
        if !r.mass_kg.is_finite() || r.mass_kg <= 0.0 {
            out.push(issue(format!("{base}.massKg"), ThermalValidationCode::MassInvalid,
                "Reservoir mass must be finite and greater than zero."));
        }
        if !r.specific_heat_capacity_j_per_kg_k.is_finite() || r.specific_heat_capacity_j_per_kg_k <= 0.0 {
            out.push(issue(format!("{base}.specificHeatCapacityJPerKgK"), ThermalValidationCode::SpecificHeatCapacityInvalid,
                "Specific heat capacity must be finite and greater than zero."));
        }
        if !r.temperature_k.is_finite() || r.temperature_k <= 0.0 {
            out.push(issue(format!("{base}.temperatureK"), ThermalValidationCode::TemperatureInvalid,
                "Absolute temperature must be finite and greater than zero kelvin."));
        }
        if !r.reference_temperature_k.is_finite() || r.reference_temperature_k <= 0.0 {
            out.push(issue(format!("{base}.referenceTemperatureK"), ThermalValidationCode::ReferenceTemperatureInvalid,
                "Reference temperature must be finite and greater than zero kelvin."));
        }
        if r.mass_kg.is_finite() && r.mass_kg > 0.0
            && r.specific_heat_capacity_j_per_kg_k.is_finite()
            && r.specific_heat_capacity_j_per_kg_k > 0.0 && r.heat_capacity_j_per_k().is_none() {
            out.push(issue(format!("{base}.massKg"), ThermalValidationCode::HeatCapacityOverflow,
                "Effective heat capacity must remain finite."));
        }
        let valid = r.mass_kg.is_finite() && r.mass_kg > 0.0
            && r.specific_heat_capacity_j_per_kg_k.is_finite() && r.specific_heat_capacity_j_per_kg_k > 0.0
            && r.temperature_k.is_finite() && r.temperature_k > 0.0
            && r.reference_temperature_k.is_finite() && r.reference_temperature_k > 0.0;
        if valid && r.sensible_energy_change_j().is_none() {
            out.push(issue(format!("{base}.temperatureK"), ThermalValidationCode::SensibleEnergyOverflow,
                "Derived sensible-energy change must remain finite."));
        }
    }
    if snapshot.reservoirs.iter().all(|r| r.sensible_energy_change_j().is_some())
        && snapshot.total_sensible_energy_change_j().is_none() {
        out.push(issue("reservoirs", ThermalValidationCode::SensibleEnergyOverflow,
            "Summed sensible-energy change must remain finite."));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planetary::model::{ThermalReservoir, ThermalReservoirKind, ThermalReservoirSnapshot, ThermalScope};
    fn reservoir(id: &str, temperature: f64) -> ThermalReservoir {
        ThermalReservoir { reservoir_id: id.into(), kind: ThermalReservoirKind::SurfaceSolid,
            mass_kg: 2.0, specific_heat_capacity_j_per_kg_k: 500.0,
            temperature_k: temperature, reference_temperature_k: 250.0 }
    }
    fn snapshot() -> ThermalReservoirSnapshot {
        ThermalReservoirSnapshot { accounted_at_game_micros: 10, scope: ThermalScope::Global,
            reservoirs: vec![reservoir("crust", 300.0), reservoir("atmosphere", 260.0)] }
    }
    #[test]
    fn derives_sensible_energy_and_heat_capacity() {
        let s = snapshot();
        assert!(validate_thermal_reservoir_snapshot(&s).is_empty());
        assert_eq!(s.reservoirs[0].heat_capacity_j_per_k(), Some(1_000.0));
        assert_eq!(s.reservoirs[0].sensible_energy_change_j(), Some(50_000.0));
        assert_eq!(s.total_sensible_energy_change_j(), Some(70_000.0));
    }
    #[test]
    fn rejects_duplicate_ids_and_invalid_values() {
        let mut s = snapshot();
        s.reservoirs[1].reservoir_id = "crust".into();
        s.reservoirs[1].mass_kg = f64::NAN;
        s.reservoirs[1].temperature_k = 0.0;
        let e = validate_thermal_reservoir_snapshot(&s);
        assert!(e.iter().any(|x| x.code == ThermalValidationCode::DuplicateReservoirId));
        assert!(e.iter().any(|x| x.code == ThermalValidationCode::MassInvalid));
        assert!(e.iter().any(|x| x.code == ThermalValidationCode::TemperatureInvalid));
    }
    #[test]
    fn rejects_negative_time_and_capacity_overflow() {
        let mut s = snapshot();
        s.accounted_at_game_micros = -1;
        s.reservoirs[0].mass_kg = f64::MAX;
        s.reservoirs[0].specific_heat_capacity_j_per_kg_k = f64::MAX;
        let e = validate_thermal_reservoir_snapshot(&s);
        assert!(e.iter().any(|x| x.code == ThermalValidationCode::NegativeGameTime));
        assert!(e.iter().any(|x| x.code == ThermalValidationCode::HeatCapacityOverflow));
    }
    #[test]
    fn accepts_regional_scope() {
        let mut s = snapshot();
        s.scope = ThermalScope::Regional { region_id: 42 };
        assert!(validate_thermal_reservoir_snapshot(&s).is_empty());
    }
}
