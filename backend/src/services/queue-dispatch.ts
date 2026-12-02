import type { Bindings } from "../types/bindings";
import type { BroadcastOutboxMessage } from "./broadcast";
import { handleEmailEventBatch, isEmailEventMessage } from "./email-events";
import { handleOutboxBatch, isBroadcastOutboxMessage } from "./email-outbox";

/**
 * Queue consumer entry (epic #1893). One Worker consumes several queues, and a batch holds
 * messages of one queue, so dispatch is per message on its body. A branch is added here for
 * each kind of message; anything unrecognised is acked and logged, never retried, because a
 * retry of a message nobody handles only delays its dead-lettering.
 */
export async function dispatchQueueBatch(batch: MessageBatch<unknown>, env: Bindings) {
  const broadcasts: Message<BroadcastOutboxMessage>[] = [];
  const emailEvents: Message<unknown>[] = [];
  for (const message of batch.messages) {
    if (isBroadcastOutboxMessage(message.body)) {
      broadcasts.push(message as Message<BroadcastOutboxMessage>);
    } else if (isEmailEventMessage(message.body)) {
      emailEvents.push(message);
    } else {
      // Stable tag: alert on "[queue] unrecognised message".
      console.warn(`[queue] unrecognised message queue=${batch.queue}; acking`);
      message.ack();
    }
  }
  if (broadcasts.length > 0) await handleOutboxBatch(broadcasts, env);
  if (emailEvents.length > 0) await handleEmailEventBatch(emailEvents, env);
}
