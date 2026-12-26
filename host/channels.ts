// A channel is a program that comes to the hub for cards and makes a chat app match them: `plugins/<use>/channel.ts`,
// in this install's folder first, then the ones that ship. A channel in another language needs only the protocol.
import type { Hub } from "../protocol/client.ts";

export type Card = {
  id: number;
  version: number;
  ref: string | null;
  kind: "ask" | "notice";
  state: "open" | "decided" | "done" | "closed";
  title: string;
  text: string;
  options: string[];
  recommend: number | null;
  choice: number | null;
  answer: string | null;
  result: string | null;
  link: string | null;
  rule?: string;
  lane?: string;
};
export type ChannelContext = {
  hub: Pick<Hub, "nextCard" | "delivered" | "failed" | "answer">;
  options: Record<string, unknown>;
  log: (line: string) => void;
  signal: AbortSignal;
};

export async function loadChannel(use: string) {
  // Rendering a card can happen before an install is selected. Only loading a plugin needs its home.
  const { loadPlugin } = await import("./plugins.ts");
  return (await loadPlugin(use, "channel")) as (context: ChannelContext) => Promise<void>;
}

/** A channel holds one lease at a time, including while reporting its outcome. */
export async function* pendingCards({ hub, log, signal }: ChannelContext, offline = "couldn't reach the hub: ") {
  while (!signal.aborted) {
    let card: Card | null;
    try {
      ({ card } = await hub.nextCard(50));
    } catch (error) {
      log(offline + String(error));
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      continue;
    }
    if (card) yield card;
  }
}

/** A lost acknowledgement must never turn a delivered message into a send failure. A channel that cannot
 * edit a message can acknowledge an update (or a skipped notification) by passing the reference directly. */
export async function deliverCard(
  { hub, log }: ChannelContext,
  { id, version }: Card,
  send: string | (() => Promise<string | null>),
  unconfirmed = `card ${id} sent, but the delivery receipt wasn't reported: `,
  failed = `card ${id} not sent: `,
) {
  let ref: string | null;
  try {
    ref = typeof send === "string" ? send : await send();
  } catch (error) {
    log(failed + String(error));
    await hub.failed(id, version, String(error)).catch(() => {});
    return;
  }
  try {
    await hub.delivered(id, version, ref);
  } catch (error) {
    log(unconfirmed + String(error));
  }
}
