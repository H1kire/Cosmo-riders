# Planetary Thermal Browser Lifecycle Integration

## Purpose

`ThermalBrowserLifecycleBinding` bridges browser page lifecycle events to `PlanetaryThermalApplicationLifecycle`. It does not replace durable persistence or lease fencing.

## Host integration

Create one binding in the application shell after the selected planet is known:

```ts
const browserLifecycle = new ThermalBrowserLifecycleBinding({
  lifecycle: planetaryThermalLifecycle,
  eventTarget: window,
  resolveActivation: () => ({
    bodyId: selectedBodyId,
    activeRegionIds: getCurrentlyActiveRegionIds(),
  }),
});
await browserLifecycle.start();
```

Call `stop()` when the owning application shell is disposed. The binding owns its browser event listeners and the active planetary session it started.

## State transitions

- Initial `start()` resolves the activation descriptor and activates the selected planet.
- `pagehide` serializes session shutdown, aborts/waits for in-flight thermal work through the existing lifecycle, releases the planet lease, and closes runtime/persistence resources.
- `pageshow` resolves the current selected planet and activates it through the ordinary lease-acquisition and authoritative recovery path.
- Duplicate `pageshow` events for the already active body do not create another runtime.
- A `pagehide` racing a pending activation invalidates that activation. If activation has already acquired resources, the binding immediately deactivates it before settling.
- `stop()` detaches listeners and serializes final session shutdown.

Global and only the requested active Regional scopes are recovered. No Local scope is introduced.

## Crash boundary

`pagehide` is best-effort. A hard process kill, browser crash, device power loss, or OS termination may not dispatch it. Correctness for those cases continues to depend on atomic IndexedDB transactions, lease expiry and monotonically increasing fencing generations. A later page activation must recover the checkpoint+journal chain and event idempotency ledger before runtime creation. This binding does not claim that browser events can guarantee a final write during termination.

## Verification

`tests/thermal-browser-lifecycle.test.ts` covers:
- pagehide shutdown and pageshow restoration from the latest durable Global/Regional state;
- restored revisions, source-event IDs and event cursors through the existing authoritative recovery path;
- pagehide racing a pending activation, ensuring no stale session survives.

The tests use an injected event target and shared durable-state test double. They validate orchestration and race handling, not an actual browser process crash or browser-engine IndexedDB implementation.
