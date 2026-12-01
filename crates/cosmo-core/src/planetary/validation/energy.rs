use super::super::model::SurfaceEnergyBudget;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EnergyValidationCode {
    IntervalInvalid, NonFinite, NegativeEnergy, ReflectedExceedsIncident,
    EnergyArithmeticOverflow, ConservationResidual,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EnergyValidationIssue {
    pub path: String,
    pub code: EnergyValidationCode,
    pub message: &'static str,
}

fn issue(path: impl Into<String>, code: EnergyValidationCode, message: &'static str) -> EnergyValidationIssue {
    EnergyValidationIssue { path: path.into(), code, message }
}

/// Validate interval-integrated energy terms and the whole-body energy balance.
/// Tolerance: relative 1e-9 with a 1 joule absolute scale floor.
pub fn validate_surface_energy_budget(budget: &SurfaceEnergyBudget) -> Vec<EnergyValidationIssue> {
    let mut out = Vec::new();
    if budget.interval_start_game_micros < 0
        || budget.interval_end_game_micros <= budget.interval_start_game_micros
        || budget.duration_seconds().is_none()
    {
        out.push(issue("interval", EnergyValidationCode::IntervalInvalid,
            "Energy budget interval must be non-negative and have a strictly positive duration."));
    }

    let terms = [
        ("stellarIncidentJ", budget.stellar_incident_j),
        ("stellarReflectedJ", budget.stellar_reflected_j),
        ("thermalRadiatedJ", budget.thermal_radiated_j),
        ("geothermalInputJ", budget.geothermal_input_j),
        ("otherExternalInputJ", budget.other_external_input_j),
        ("otherExternalOutputJ", budget.other_external_output_j),
    ];
    let mut terms_valid = true;
    for (path, value) in terms {
        if !value.is_finite() {
            terms_valid = false;
            out.push(issue(path, EnergyValidationCode::NonFinite, "Energy amount must be finite."));
        } else if value < 0.0 {
            terms_valid = false;
            out.push(issue(path, EnergyValidationCode::NegativeEnergy, "Energy amount must not be negative."));
        }
    }
    for (path, value) in [
        ("latentHeatExchangeJ", budget.latent_heat_exchange_j),
        ("storedEnergyChangeJ", budget.stored_energy_change_j),
    ] {
        if !value.is_finite() {
            terms_valid = false;
            out.push(issue(path, EnergyValidationCode::NonFinite, "Signed energy amount must be finite."));
        }
    }
    if budget.stellar_reflected_j.is_finite() && budget.stellar_incident_j.is_finite()
        && budget.stellar_reflected_j > budget.stellar_incident_j
    {
        out.push(issue("stellarReflectedJ", EnergyValidationCode::ReflectedExceedsIncident,
            "Reflected stellar energy cannot exceed incident stellar energy."));
    }
    if terms_valid {
        let net = budget.net_external_energy_j();
        let residual = budget.balance_residual_j();
        if !net.is_finite() || !residual.is_finite() {
            out.push(issue("energyBalance", EnergyValidationCode::EnergyArithmeticOverflow,
                "Energy balance arithmetic must remain finite."));
        } else {
            let scale = 1.0_f64.max(net.abs()).max(budget.stored_energy_change_j.abs());
            if residual.abs() > scale * 1.0e-9 {
                out.push(issue("storedEnergyChangeJ", EnergyValidationCode::ConservationResidual,
                    "Stored energy change does not match net external energy within tolerance."));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_budget() -> SurfaceEnergyBudget {
        SurfaceEnergyBudget {
            interval_start_game_micros: 0,
            interval_end_game_micros: 10_000_000,
            stellar_incident_j: 1_000.0,
            stellar_reflected_j: 200.0,
            thermal_radiated_j: 500.0,
            geothermal_input_j: 50.0,
            other_external_input_j: 0.0,
            other_external_output_j: 0.0,
            latent_heat_exchange_j: -25.0,
            stored_energy_change_j: 350.0,
        }
    }

    #[test]
    fn accepts_balanced_energy_interval() {
        assert!(validate_surface_energy_budget(&valid_budget()).is_empty());
    }

    #[test]
    fn rejects_invalid_interval_and_negative_flux() {
        let mut value = valid_budget();
        value.interval_end_game_micros = value.interval_start_game_micros;
        value.thermal_radiated_j = -1.0;
        let issues = validate_surface_energy_budget(&value);
        assert!(issues.iter().any(|x| x.code == EnergyValidationCode::IntervalInvalid));
        assert!(issues.iter().any(|x| x.code == EnergyValidationCode::NegativeEnergy));
    }

    #[test]
    fn rejects_reflection_and_conservation_errors() {
        let mut value = valid_budget();
        value.stellar_reflected_j = 1_001.0;
        value.stored_energy_change_j = 900.0;
        let issues = validate_surface_energy_budget(&value);
        assert!(issues.iter().any(|x| x.code == EnergyValidationCode::ReflectedExceedsIncident));
        assert!(issues.iter().any(|x| x.code == EnergyValidationCode::ConservationResidual));
    }

    #[test]
    fn derives_mean_power_from_integrated_energy() {
        let value = valid_budget();
        assert_eq!(value.duration_seconds(), Some(10.0));
        assert_eq!(SurfaceEnergyBudget::mean_power_w(500.0, 10.0), Some(50.0));
    }
}
