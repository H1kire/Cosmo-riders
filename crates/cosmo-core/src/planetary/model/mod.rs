//! Canonical data contracts for planetary simulation.

pub mod decimal_string;
pub mod environment_profile;
pub mod planet_definition;
pub mod planet_state;
pub mod region_id;
pub mod water_mass_ledger;

pub use environment_profile::{PlanetClass, PlanetEnvironmentProfile};
pub use planet_definition::PlanetDefinition;
pub use planet_state::{GlobalState, PlanetarySnapshot, RegionalState, PLANETARY_STATE_SCHEMA_VERSION};
pub use region_id::RegionId;
pub use water_mass_ledger::{WaterMassLedger, WaterReservoirMasses};
