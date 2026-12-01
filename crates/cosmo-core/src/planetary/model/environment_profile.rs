use serde::{Deserialize, Serialize};

/// Broad physical family selects which optional environmental fields apply.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PlanetClass {
    Rocky,
    GasGiant,
    IceGiant,
    DwarfPlanet,
}

/// Static capabilities and region-layout metadata for a planetary body.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanetEnvironmentProfile {
    pub class: PlanetClass,
    pub has_atmosphere: bool,
    pub supports_surface_liquid: bool,
    pub supports_surface_ice: bool,
    /// Version of the deterministic Global/Regional partition scheme.
    pub region_scheme_version: u32,
}
