# Planetary Real Browser IndexedDB Recovery Tests

This stage adds an end-to-end Chromium test against the production IndexedDB store and the actual browser page lifecycle.

## What the browser test exercises

1. Starts a real headless Chromium process with a persistent user-data directory and connects through the Chrome DevTools Protocol.
2. Opens the Vite-served TypeScript modules in Chromium and uses the real `PlanetaryThermalPersistenceRuntimeAdapter` and IndexedDB implementation.
3. Creates independent Global and Regional snapshots and commits a transfer batch, source event identity, and deterministic event cursor to each scope.
4. Compacts the Global stream into a checkpoint while leaving the Regional stream in its journal.
5. Exercises a real back/forward navigation. The test requires Chromium to report `pagehide.persisted === true` and `pageshow.persisted === true`; the browser lifecycle binding must suspend and reactivate the planet without duplicate sessions.
6. Terminates the Chromium OS process with `SIGKILL`, without calling the browser or context close APIs first.
7. Starts a new Chromium process with the same profile, waits for the old one-second lease to expire, and recovers both scopes from the same on-disk IndexedDB database.
8. Verifies checkpoint recovery for Global, journal replay for Regional, exact event IDs and cursors, lease fencing generation advancement, and rejection of an already-applied source event.

## Run locally

```sh
npm install
npx playwright install --with-deps chromium
npm run test:browser
```

The test is also part of `npm run audit` and the `test` branch GitHub Actions quality gate.

## Scope and limits

- The SIGKILL scenario verifies recovery after abrupt Chromium process termination on the current host filesystem. It is not a physical power-loss test and does not claim to simulate disk/controller failure.
- The BFCache assertion is deliberately strict: a browser/configuration that does not actually cache and restore the page fails the test rather than silently treating an ordinary reload as BFCache coverage.
- The test uses real Chromium IndexedDB, not fake-indexeddb or an in-memory store.
- Global and Regional are the only simulation scopes; there is no Local scope.
- Browser process startup, IndexedDB persistence, and BFCache support are exercised in CI on Ubuntu Chromium. Other browser engines remain separate compatibility work.
