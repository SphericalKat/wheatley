import type { FailedDelivery } from "@wheatley-ai/protocol";

import { useServices, useStore } from "../hooks.js";
import { deliveryKey } from "../models/inbox.js";
import {
  ActionButton,
  Badge,
  Empty,
  ErrorText,
  formatTime,
  Notice,
  PageHeader,
  Panel,
} from "./ui.js";

const DeliveryCard = ({ delivery }: { readonly delivery: FailedDelivery }) => {
  const { inbox } = useServices();
  const { busy, itemErrors } = useStore(inbox.state);
  const key = deliveryKey(delivery);
  const pending = busy.has(key);

  return (
    <li className="space-y-2 rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge color="indigo">{delivery.agent}</Badge>
        <span className="font-mono">
          {delivery.bindingId} / {delivery.chatId}
        </span>
        <Badge color="zinc">{delivery.kind.replace("_", " ")}</Badge>
        {delivery.permanent ? (
          <Badge color="red">permanent failure</Badge>
        ) : null}
        <span className="text-zinc-500">
          {delivery.attempts} attempts, last {formatTime(delivery.failedAt)}
        </span>
      </div>
      <p className="text-sm">{delivery.preview}</p>
      <p className="font-mono text-xs text-red-600">{delivery.lastError}</p>
      <div className="flex gap-2">
        <ActionButton
          disabled={pending}
          onClick={async () => {
            await inbox.retry(delivery);
          }}
          tone="primary"
        >
          Retry
        </ActionButton>
        <ActionButton
          disabled={pending}
          onClick={async () => {
            await inbox.dismiss(delivery);
          }}
        >
          Dismiss
        </ActionButton>
      </div>
      <ErrorText error={itemErrors.get(key) ?? null} />
    </li>
  );
};

/** The Inbox: failed deliveries with Retry and Dismiss. */
export const InboxView = () => {
  const { inbox } = useServices();

  const { deliveries, error, loading, notice } = useStore(inbox.state);

  return (
    <div className="space-y-4">
      <PageHeader
        actions={
          <ActionButton
            onClick={async () => {
              await inbox.refresh();
            }}
          >
            Refresh
          </ActionButton>
        }
        title="Inbox"
      />
      <ErrorText error={error} />
      {notice === null ? null : <Notice>{notice}</Notice>}
      <Panel title={`Failed Deliveries (${deliveries.length})`}>
        {deliveries.length === 0 ? (
          <Empty>{loading ? "Loading…" : "No delivery failed."}</Empty>
        ) : (
          <ul className="space-y-3">
            {deliveries.map((delivery) => (
              <DeliveryCard delivery={delivery} key={deliveryKey(delivery)} />
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
};
