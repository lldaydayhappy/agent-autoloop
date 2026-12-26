// The card lifecycle and each channel's independent delivery attempts. Answers that wake a run live in events.ts.
import { digest } from "./credentials.ts";
import { add, NOT_DELIVERED, NOT_TRYING, put, ruleNamed, type Draft } from "./draft.ts";
import { MINUTE } from "./due.ts";
import { InputError, NotFound } from "./errors.ts";
import { iso, rows, type Row } from "./evolve.ts";
import { cardView } from "./query.ts";
import { DELIVERY_REF } from "../protocol/validate.ts";

/** Minutes after the first try that a card is sent to a channel again. */
const RESEND_AT = [0, 1, 3, 7, 15, 25, 35, 45, 55];
/** The last resend and the minute it holds the card: after this a channel has given up. */
const RESEND_WINDOW = 57 * MINUTE;

export const matterOf = (card: Row) => card.key ?? digest(`${card.title}\n${card.text}`).slice(0, 32);

export function requireCard(draft: Draft, id: number) {
  const card = draft.view.get("cards", id);
  if (!card) throw new NotFound("没有这张卡片");
  return card;
}

export function closeCard(
  draft: Draft,
  card: Row,
  result: string,
  by: string | null = null,
  note: string | null = null,
) {
  const closed = { state: "closed", closed_at: draft.at, version: card.version + 1 };
  // A note says how a notice was handled, for looking back at later.
  put(draft, "cards", card.id, { ...closed, result, by: by ?? card.by, ...(note ? { answer: note } : {}) });
}

export function closeOpen(draft: Draft, matches: (key: string) => boolean, result: string) {
  const open = rows(draft.view, "cards", { state: "open" }).filter((card) => matches(card.key));
  for (const card of open) closeCard(draft, card, result);
}

export function createCard(draft: Draft, spec: Row, thread?: { rule: string; lane: string }) {
  const match = { key: spec.key, ...thread, ...(!spec.once && { state: "open" }) };
  const [existing] = rows(draft.view, "cards", match, 1, true);
  if (existing) return { card: existing.id, duplicate: true };
  const { once, run, options, fyi, quiet, ...fields } = spec;
  const stored = {
    run_id: run ?? null,
    options: JSON.stringify(options ?? []),
    fyi: fyi ? 1 : 0,
    quiet: quiet ? 1 : 0,
  };
  const state = fyi ? { state: "closed", closed_at: draft.at } : { state: "open" };
  const card = add(draft, "cards", { ...fields, ...stored, ...state, created_at: draft.at });
  return { card: card.id, duplicate: false };
}

export const notify = (draft: Draft, key: string, title: string, text: string, extra: Row = {}) =>
  createCard(draft, { key, kind: "notice", title, text, ...extra });

function nextCard(draft: Draft, channel: string) {
  const { now } = draft;
  for (const card of draft.view.deliveryCandidates(channel, now)) {
    const reach = (card.rule ? ruleNamed(draft, card.rule)?.channels : undefined) ?? draft.rules.defaultChannels;
    if (reach && !reach.includes(channel)) continue;
    const key = `${card.id}:${channel}`;
    const delivery = draft.view.get("deliveries", key) ?? NOT_DELIVERED;
    const recentNote = card.fyi && Date.parse(card.created_at) >= now - 24 * 60 * MINUTE;
    const worthSending = card.state === "open" || delivery.ref !== null || recentNote;
    const resting = delivery.not_before && Date.parse(delivery.not_before) > now;
    if (card.quiet || delivery.version >= card.version || delivery.given_up || resting || !worthSending) continue;
    const firstTry = delivery.first_try_at;
    if (delivery.tries >= RESEND_AT.length || (firstTry && now - Date.parse(firstTry) > RESEND_WINDOW)) {
      put(draft, "deliveries", key, { given_up: 1 });
      continue;
    }
    const attempt = { tries: delivery.tries + 1, first_try_at: firstTry ?? draft.at, not_before: iso(now + MINUTE) };
    put(draft, "deliveries", key, { card_id: card.id, channel, ...attempt });
    // The lane lets a channel send the card back to where its matter came from; the card page doesn't get it.
    return {
      ...cardView(card, draft.env, delivery.ref, draft.rules.channels[channel]?.links === true),
      lane: card.lane,
    };
  }
  return null;
}

export const cardInputs = {
  createCard,
  /** A task elsewhere asks you; your answer goes on like a round of a rule, where its cwd says. */
  ask(draft: Draft, name: string, given: Row) {
    const task = draft.rules.elsewhere.find((task) => task.name === name)!;
    if (!task.cwd) throw new InputError(`定时任务「${name}」没写 cwd，回答了没人接着做：只能 tell`);
    const { key, ...question } = given;
    const matter = matterOf(given);
    const thread = { rule: name, lane: "", grp: name, source: task.source, agent: task.to };
    // A key of its own: told once for good, a notice under the same key would never get through after a question.
    return createCard(draft, { ...question, key: `elsewhere-ask:${name}:${matter}`, kind: "ask", ...thread });
  },
  tell(draft: Draft, key: string, title: string, text: string) {
    const told = createCard(draft, { key, title, text, kind: "notice", fyi: true, once: true });
    if (!told.duplicate) return told;
    // Said again after every channel gave up on it: it gets another go.
    const givenUp = rows(draft.view, "deliveries", { card_id: told.card, given_up: 1 });
    for (const { card_id, channel } of givenUp) {
      put(draft, "deliveries", `${card_id}:${channel}`, { given_up: 0, ...NOT_TRYING });
    }
    if (!givenUp.length) return told;
    put(draft, "cards", told.card, { title, text, created_at: draft.at, closed_at: draft.at });
    return { ...told, duplicate: false };
  },
  resolve(draft: Draft, id: number, reason: string, by: string) {
    const card = requireCard(draft, id);
    if (card.state !== "open") return false;
    closeCard(draft, card, reason, by);
    return true;
  },
  nextCard,
  delivered(draft: Draft, channel: string, id: number, version: number, ref: string | null) {
    requireCard(draft, id);
    if (ref !== null && (typeof ref !== "string" || [...ref].length > DELIVERY_REF)) {
      throw new InputError(`消息编号最多 ${DELIVERY_REF} 字`);
    }
    const delivery = draft.view.get("deliveries", `${id}:${channel}`) ?? NOT_DELIVERED;
    const sent = { version: Math.max(delivery.version, version), ref: delivery.ref ?? ref };
    put(draft, "deliveries", `${id}:${channel}`, { card_id: id, channel, ...sent, ...NOT_TRYING, error: null });
  },
  failed(draft: Draft, channel: string, id: number, version: number, error: string) {
    const card = draft.view.get("cards", id);
    const delivery = draft.view.get("deliveries", `${id}:${channel}`);
    if (!card || !delivery) throw new NotFound("这张卡片没有交给这个通道");
    const firstTry = delivery.first_try_at ? Date.parse(delivery.first_try_at) : draft.now;
    const next =
      version < card.version
        ? { not_before: null }
        : delivery.tries >= RESEND_AT.length
          ? { given_up: 1 }
          : { not_before: iso(firstTry + RESEND_AT[delivery.tries] * MINUTE) };
    put(draft, "deliveries", `${id}:${channel}`, { ...next, error: [...String(error)].slice(0, 300).join("") });
  },
};
