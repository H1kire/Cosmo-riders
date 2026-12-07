# Gas giant atmospheric simulation model

The simulation now has a physical parameter model separate from rocky-planet surface terrain and separate from the existing WebGPU visual profile.

- Jupiter, Saturn, Uranus and Neptune have distinct equatorial radii, rotation periods, reference thermodynamic states, scale heights, jet counts and wind strengths.
- Latitude-dependent zonal jets alternate in direction; local angular velocity combines bulk rotation with atmospheric wind, representing differential rotation.
- Configured storm vortices use spherical angular distance, a Gaussian influence envelope and signed tangential wind contribution.
- Vertical pressure follows a hydrostatic exponential approximation; temperature uses a bounded lapse profile and density follows the ideal-gas relation using a body-specific gas constant.
- Inputs and outputs use SI units; latitude and longitude are radians.
- The model is deterministic and compact: it evaluates samples on demand and allocates no dense voxel grids.

This is a parameterized atmospheric model, not a full fluid-dynamics solver. It provides physically interpretable inputs for later coupling to sparse XYZ volume fields and the existing atmospheric/cloud renderer. The current shader's visual storm placement and palettes remain independent until that coupling is implemented and visually reviewed.
