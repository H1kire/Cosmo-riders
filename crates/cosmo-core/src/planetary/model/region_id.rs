use serde::{Deserialize, Serialize};

/// Stable simulation-region identifier. It is not a render-tile or LOD index.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(transparent)]
pub struct RegionId(pub u32);
