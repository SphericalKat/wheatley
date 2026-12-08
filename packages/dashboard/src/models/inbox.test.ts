import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { startHarness } from "../../mock/harness.js";
import type { Harness } from "../../mock/harness.js";
import { holdClient } from "./hold-client.js";
import { createInbox, deliveryKey } from "./inbox.js";
import type { Inbox } from "./inbox.js";

let harness: Harness;

beforeEach(async () => {
  harness = await startHarness();
});

afterEach(async () => {
  await harness.close();
});

const loadedInbox = async (): Promise<Inbox> => {
  const inbox = createInbox(await harness.connect());

  await vi.waitFor(() => {
    expect(inbox.state.get().loading).toBe(false);
  });

  return inbox;
};

const firstDelivery = (inbox: Inbox) => {
  const [delivery] = inbox.state.get().deliveries;

  if (delivery === undefined) {
    throw new Error("The fixture has no failed delivery");
  }

  return delivery;
};

test("loads the failed deliveries of every Agent", async () => {
  const inbox = await loadedInbox();

  expect(inbox.state.get()).toMatchObject({
    deliveries: [
      { deliveryId: "delivery-1", lastError: "ETIMEDOUT api.telegram.org" },
    ],
    error: null,
  });
});

test("adds failed deliveries from live events", async () => {
  const inbox = await loadedInbox();

  const delivery = {
    ...firstDelivery(inbox),
    deliveryId: "delivery-2",
    failedAt: "2099-01-01T00:00:00.000Z",
  };

  harness.daemon.emit("delivery.failed", { agent: "home", delivery });

  await vi.waitFor(() => {
    expect(
      inbox.state.get().deliveries.map((entry) => entry.deliveryId)
    ).toEqual(["delivery-2", "delivery-1"]);
  });
});

test("retries a failed delivery and clears it from the Inbox", async () => {
  const inbox = await loadedInbox();
  const delivery = firstDelivery(inbox);

  await inbox.retry(delivery);

  expect(inbox.state.get().deliveries).toEqual([]);
  expect(inbox.state.get().itemErrors.size).toBe(0);
  expect(harness.daemon.state.deliveries).toEqual([]);
  expect(harness.daemon.received).toContain("deliveries.retry");
});

test("reports a retry of a delivery that already left the outbox", async () => {
  const inbox = await loadedInbox();
  const delivery = firstDelivery(inbox);

  harness.daemon.state.deliveries = [];
  await inbox.retry(delivery);

  expect(inbox.state.get()).toMatchObject({
    deliveries: [],
    notice: "The delivery had already left the outbox.",
  });
});

test("keeps a delivery with its error if the outbox does not requeue it", async () => {
  const inbox = await loadedInbox();
  const delivery = firstDelivery(inbox);

  harness.daemon.override("deliveries.retry", () => ({ requeued: false }));
  await inbox.retry(delivery);

  expect(inbox.state.get().deliveries).toEqual([delivery]);
  expect(inbox.state.get().itemErrors.get(deliveryKey(delivery))).toBe(
    "The outbox did not take the delivery back."
  );
});

test("dismisses a failed delivery", async () => {
  const inbox = await loadedInbox();

  await inbox.dismiss(firstDelivery(inbox));

  expect(inbox.state.get().deliveries).toEqual([]);
  expect(harness.daemon.state.deliveries).toEqual([]);
});

test("reloads the Inbox after a reconnect", async () => {
  const inbox = await loadedInbox();

  harness.daemon.state.deliveries = [];
  harness.daemon.dropConnections();

  await vi.waitFor(() => {
    expect(inbox.state.get().deliveries).toEqual([]);
  });
});

test("keeps a failed delivery that arrives during a refresh", async () => {
  const reference = await loadedInbox();

  const held = holdClient(await harness.connect(), ["deliveries.listFailed"]);

  const inbox = createInbox(held.client);

  const delivery = {
    ...firstDelivery(reference),
    deliveryId: "delivery-new",
  };

  held.emit("delivery.failed", { agent: delivery.agent, delivery });
  held.release();

  await vi.waitFor(() => {
    expect(inbox.state.get().loading).toBe(false);
  });

  expect(
    inbox.state.get().deliveries.map((entry) => entry.deliveryId)
  ).toContain("delivery-new");
});

test("does not bring back a delivery that ended during a refresh", async () => {
  const reference = await loadedInbox();
  const delivery = firstDelivery(reference);

  const held = holdClient(await harness.connect(), ["deliveries.listFailed"]);

  const inbox = createInbox(held.client);

  held.emit("delivery.cleared", {
    agent: delivery.agent,
    deliveryId: delivery.deliveryId,
    reason: "dismissed",
  });
  held.release();

  await vi.waitFor(() => {
    expect(inbox.state.get().loading).toBe(false);
  });

  expect(inbox.state.get().deliveries).toEqual([]);
});
