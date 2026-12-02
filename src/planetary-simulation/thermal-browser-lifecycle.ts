import type { PlanetaryThermalApplicationLifecycle, PlanetaryThermalApplicationSession, PlanetaryThermalActivation } from "./thermal-application-lifecycle";

export interface ThermalBrowserPageEventTarget {
  addEventListener(type: "pagehide" | "pageshow", listener: (event: Event) => void): void;
  removeEventListener(type: "pagehide" | "pageshow", listener: (event: Event) => void): void;
}

export interface ThermalBrowserLifecycleBindingOptions {
  readonly lifecycle: PlanetaryThermalApplicationLifecycle;
  readonly eventTarget: ThermalBrowserPageEventTarget;
  readonly resolveActivation: () => PlanetaryThermalActivation | Promise<PlanetaryThermalActivation>;
  readonly onError?: (error: unknown) => void;
}

/**
 * Bridges browser page lifecycle events to the durable planetary thermal
 * lifecycle. pagehide closes the session and releases its lease; pageshow
 * restores it from authoritative IndexedDB recovery.
 *
 * A hard browser/process crash may not dispatch pagehide. Crash safety still
 * comes from atomic IndexedDB transactions and lease expiry/fencing.
 */
export class ThermalBrowserLifecycleBinding {
  private started = false;
  private generation = 0;
  private activeSession: PlanetaryThermalApplicationSession | null = null;
  private transition: Promise<void> = Promise.resolve();

  private readonly handlePageHide = (_event: Event): void => {
    void this.suspend().catch(error => this.reportError(error));
  };

  private readonly handlePageShow = (_event: Event): void => {
    void this.resume().catch(error => this.reportError(error));
  };

  constructor(private readonly options: ThermalBrowserLifecycleBindingOptions) {}

  start(): Promise<void> {
    if (this.started) return this.whenIdle();
    this.started = true;
    this.options.eventTarget.addEventListener("pagehide", this.handlePageHide);
    this.options.eventTarget.addEventListener("pageshow", this.handlePageShow);
    return this.resume().catch(async error => {
      await this.stop();
      throw error;
    });
  }

  /** Idempotently restores the active planet after initial load or pageshow. */
  resume(): Promise<void> {
    if (!this.started) return this.whenIdle();
    const generation = ++this.generation;
    return this.enqueue(async () => {
      if (!this.started || generation !== this.generation) return;
      const activation = await this.options.resolveActivation();
      if (!this.started || generation !== this.generation) return;

      if (this.activeSession?.bodyId === activation.bodyId) return;
      if (this.activeSession !== null) {
        const previousBodyId = this.activeSession.bodyId;
        this.activeSession = null;
        await this.options.lifecycle.deactivate(previousBodyId);
      }
      if (!this.started || generation !== this.generation) return;

      const session = await this.options.lifecycle.activate(activation);
      if (!this.started || generation !== this.generation) {
        await this.options.lifecycle.deactivate(activation.bodyId);
        return;
      }
      this.activeSession = session;
    });
  }

  /** Closes the current session before the page is hidden or enters BFCache. */
  suspend(): Promise<void> {
    if (!this.started) return this.whenIdle();
    ++this.generation;
    return this.enqueue(async () => {
      const session = this.activeSession;
      this.activeSession = null;
      if (session !== null) await this.options.lifecycle.deactivate(session.bodyId);
    });
  }

  /** Detaches browser listeners and releases any active planet session. */
  stop(): Promise<void> {
    if (!this.started) return this.whenIdle();
    this.started = false;
    ++this.generation;
    this.options.eventTarget.removeEventListener("pagehide", this.handlePageHide);
    this.options.eventTarget.removeEventListener("pageshow", this.handlePageShow);
    return this.enqueue(async () => {
      const session = this.activeSession;
      this.activeSession = null;
      if (session !== null) await this.options.lifecycle.deactivate(session.bodyId);
    });
  }

  /** Resolves when all queued page lifecycle transitions have settled. */
  whenIdle(): Promise<void> {
    return this.transition;
  }

  get currentBodyId(): string | null {
    return this.activeSession?.bodyId ?? null;
  }

  get currentSession(): PlanetaryThermalApplicationSession | null {
    return this.activeSession;
  }

  get isStarted(): boolean {
    return this.started;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const result = this.transition.then(task);
    this.transition = result.catch(() => undefined);
    return result;
  }

  private reportError(error: unknown): void {
    try { this.options.onError?.(error); } catch { /* error reporting must not break cleanup */ }
  }
}
