import type { ThermalLeaseToken } from "./contracts/thermal-persistence";

export type ThermalLeaseNoticeKind = "acquired" | "renewed" | "released" | "lost";

export interface ThermalLeaseNotice extends ThermalLeaseToken {
  readonly bodyId: string;
  readonly kind: ThermalLeaseNoticeKind;
  readonly observedAtUnixMs: number;
}

interface ThermalLeaseChannelMessage {
  readonly protocol: "cosmo-riders.thermal-lease.v1";
  readonly notice: ThermalLeaseNotice;
}

export interface ThermalLeaseChannel {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
}

export type ThermalLeaseChannelFactory = (name: string) => ThermalLeaseChannel;

export interface ThermalLeaseCoordinatorOptions {
  readonly channelFactory?: ThermalLeaseChannelFactory | null;
  readonly now?: () => number;
}

/** BroadcastChannel is a hint channel; it never grants, validates, or fences ownership. */
export class ThermalLeaseCoordinator {
  private readonly channel: ThermalLeaseChannel | null;
  private readonly listeners = new Set<(notice: ThermalLeaseNotice) => void>();
  private closed = false;

  constructor(
    readonly bodyId: string,
    readonly ownerId: string,
    private readonly options: ThermalLeaseCoordinatorOptions = {},
  ) {
    if (!bodyId.trim() || !ownerId.trim()) throw new Error("thermalLeaseCoordinatorIdentityInvalid");
    const factory = options.channelFactory === undefined
      ? (typeof globalThis.BroadcastChannel === "function"
        ? (name: string) => new globalThis.BroadcastChannel(name)
        : null)
      : options.channelFactory;
    let channel: ThermalLeaseChannel | null = null;
    try {
      channel = factory?.(`cosmo-riders-thermal-lease:${encodeURIComponent(bodyId)}`) ?? null;
    } catch {
      channel = null;
    }
    this.channel = channel;
    if (this.channel) {
      this.channel.onmessage = event => {
        const notice = this.parseMessage(event.data);
        if (notice && notice.ownerId !== this.ownerId) this.emit(notice);
      };
    }
  }

  subscribe(listener: (notice: ThermalLeaseNotice) => void): () => void {
    if (this.closed) throw new Error("thermalLeaseCoordinatorClosed");
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(kind: ThermalLeaseNoticeKind, token: ThermalLeaseToken): ThermalLeaseNotice {
    if (this.closed) throw new Error("thermalLeaseCoordinatorClosed");
    if (!token.ownerId.trim() || !/^(0|[1-9][0-9]*)$/.test(token.generation)) {
      throw new Error("thermalLeaseNoticeTokenInvalid");
    }
    const notice: ThermalLeaseNotice = {
      bodyId: this.bodyId,
      ownerId: token.ownerId,
      generation: token.generation,
      kind,
      observedAtUnixMs: (this.options.now ?? Date.now)(),
    };
    this.emit(notice);
    try {
      this.channel?.postMessage({ protocol: "cosmo-riders.thermal-lease.v1", notice } satisfies ThermalLeaseChannelMessage);
    } catch {
      // Notification failure must not affect the durable lease operation.
    }
    return notice;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.channel) this.channel.onmessage = null;
    this.channel?.close();
    this.listeners.clear();
  }

  private emit(notice: ThermalLeaseNotice): void {
    for (const listener of this.listeners) listener(notice);
  }

  private parseMessage(value: unknown): ThermalLeaseNotice | null {
    if (!value || typeof value !== "object") return null;
    const message = value as Partial<ThermalLeaseChannelMessage>;
    const notice = message.notice;
    if (message.protocol !== "cosmo-riders.thermal-lease.v1" || !notice || typeof notice !== "object") return null;
    if (notice.bodyId !== this.bodyId || typeof notice.ownerId !== "string" || !notice.ownerId.trim()
        || typeof notice.generation !== "string" || !/^(0|[1-9][0-9]*)$/.test(notice.generation)
        || !["acquired", "renewed", "released", "lost"].includes(notice.kind)
        || !Number.isSafeInteger(notice.observedAtUnixMs) || notice.observedAtUnixMs < 0) return null;
    return notice as ThermalLeaseNotice;
  }
}
