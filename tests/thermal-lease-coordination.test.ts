import test from "node:test";
import assert from "node:assert/strict";
import {
  ThermalLeaseCoordinator,
  type ThermalLeaseChannel,
} from "../src/planetary-simulation/thermal-lease-coordination.ts";

class FakeChannel implements ThermalLeaseChannel {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  closed = false;
  sent: unknown[] = [];
  peer: FakeChannel | null = null;
  postMessage(message: unknown) {
    this.sent.push(message);
    this.peer?.onmessage?.({ data: structuredClone(message) } as MessageEvent<unknown>);
  }
  close() { this.closed = true; }
  deliver(data: unknown) { this.onmessage?.({ data } as MessageEvent<unknown>); }
}

function linkedChannels() {
  const a = new FakeChannel();
  const b = new FakeChannel();
  a.peer = b;
  b.peer = a;
  return { a, b };
}

test("lease notices synchronize between tabs without echoing the sender", () => {
  const channels = linkedChannels();
  const first = new ThermalLeaseCoordinator("earth", "tab-a", { channelFactory: () => channels.a, now: () => 100 });
  const second = new ThermalLeaseCoordinator("earth", "tab-b", { channelFactory: () => channels.b, now: () => 100 });
  const firstSeen: string[] = [];
  const secondSeen: string[] = [];
  first.subscribe(notice => firstSeen.push(`${notice.ownerId}:${notice.kind}`));
  second.subscribe(notice => secondSeen.push(`${notice.ownerId}:${notice.kind}`));
  first.publish("acquired", { ownerId: "tab-a", generation: "1" });
  first.publish("renewed", { ownerId: "tab-a", generation: "1" });
  assert.deepEqual(firstSeen, ["tab-a:acquired", "tab-a:renewed"]);
  assert.deepEqual(secondSeen, ["tab-a:acquired", "tab-a:renewed"]);
  second.publish("released", { ownerId: "tab-b", generation: "2" });
  assert.deepEqual(firstSeen, ["tab-a:acquired", "tab-a:renewed", "tab-b:released"]);
  first.close();
  second.close();
  assert.equal(channels.a.closed, true);
  assert.equal(channels.b.closed, true);
});

test("invalid, foreign-body, and malformed notices are ignored", () => {
  const channel = new FakeChannel();
  const coordinator = new ThermalLeaseCoordinator("mars", "tab-a", { channelFactory: () => channel });
  const seen: string[] = [];
  coordinator.subscribe(notice => seen.push(notice.kind));
  channel.deliver({ protocol: "wrong", notice: {} });
  channel.deliver({ protocol: "cosmo-riders.thermal-lease.v1", notice: {
    bodyId: "earth", ownerId: "tab-b", generation: "1", kind: "acquired", observedAtUnixMs: 1,
  } });
  channel.deliver({ protocol: "cosmo-riders.thermal-lease.v1", notice: {
    bodyId: "mars", ownerId: "tab-b", generation: "not-a-generation", kind: "acquired", observedAtUnixMs: 1,
  } });
  assert.deepEqual(seen, []);
  coordinator.close();
});

test("coordinator remains usable when BroadcastChannel is unavailable or fails", () => {
  const unavailable = new ThermalLeaseCoordinator("venus", "tab-a", { channelFactory: null });
  const seen: string[] = [];
  unavailable.subscribe(notice => seen.push(notice.kind));
  unavailable.publish("lost", { ownerId: "tab-a", generation: "4" });
  assert.deepEqual(seen, ["lost"]);
  unavailable.close();

  const failed = new ThermalLeaseCoordinator("venus", "tab-b", {
    channelFactory: () => { throw new Error("channel unavailable"); },
  });
  assert.equal(failed.publish("released", { ownerId: "tab-b", generation: "4" }).kind, "released");
  failed.close();
});
