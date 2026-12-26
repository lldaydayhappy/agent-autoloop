// Route outside events and messages from receipts. Answers wake their own thread without routing a second time.
import { closeCard, notify, requireCard } from "./cards.ts";
import { add, put, ruleNamed, type Draft } from "./draft.ts";
import { AuthError, InputError } from "./errors.ts";
import { rows, type Row } from "./evolve.ts";
import { lineupOf, pauseOf, routingOf } from "./query.ts";
import { eventRule, SCHEDULE, typeMatches, type Rule } from "./rules.ts";
import { ANSWER_BY, ANSWER_REF, ANSWER_TEXT, parseEvent } from "../protocol/validate.ts";

/** How long a chain of events causing events can get before it stops being dispatched. */
const MAX_HOPS = 8;

/** A round that goes on in a session another round left, with the agent that has it, if the rule may still use that one. */
export const carried = (draft: Draft, rule: Rule, row: Row) =>
  row.session && lineupOf(draft.rules, rule.to).includes(row.agent) ? { agent: row.agent, session: row.session } : null;

/** A queued run of this rule and thread takes the event, so what comes in while it waits is handled together. */
export function enqueue(
  draft: Draft,
  rule: Rule,
  event: number,
  lane: string,
  going?: { agent: string; session: string } | null,
) {
  const rulesVersion = draft.view.get("config", "rules")!.version;
  const stamps = { not_before: draft.at, created_at: draft.at, rules_version: rulesVersion };
  const run =
    rows(draft.view, "runs", { rule: rule.name, lane, state: "queued" })[0] ??
    add(draft, "runs", { rule: rule.name, agent: rule.to, grp: rule.group, lane, state: "queued", ...stamps });
  put(draft, "run_events", `${run.id}:${event}`, { run_id: run.id, event_id: event });
  // A round waiting to try again in a session of its own goes on in that one, with its agent.
  if (going && !run.session) put(draft, "runs", run.id, { resume: going.session, agent: going.agent });
  return run.id as number;
}

/** Keeps an event under a key of its own: one the hub makes up mustn't collide with one a source sent. */
export function recordEvent(
  draft: Draft,
  source: string,
  event: Row,
  routed: string[],
  paused: string[] = [],
  sent = false,
  originRun: number | null = null,
): number {
  let key = event.id;
  for (let suffix = 1; rows(draft.view, "events", { source, key }).length; suffix++) {
    key = `${event.id}:${suffix}`;
  }
  return add(draft, "events", {
    source,
    key,
    type: event.type,
    subject: event.subject ?? "",
    summary: event.summary ?? "",
    detail: event.detail ?? "",
    link: event.link ?? "",
    hops: event.hops ?? 0,
    routed: JSON.stringify(routed),
    ...(event.hops > MAX_HOPS ? { blocked: "hops", blocked_limit: MAX_HOPS, origin_run: originRun } : {}),
    // Only where a pause held it back, so the owner's list of what was skipped reads an index of those alone.
    ...(paused.length && { paused: JSON.stringify(paused) }),
    // Through the source's own door: only these are its to read back (`eventOutcome`), not what the hub made in its name.
    ...(sent && { sent: 1 }),
    received_at: draft.at,
  }).id;
}

/** A new subject starts a separate lane only for parallel rules. Wake-ups use their stored lane instead. */
export const enqueueSubject = (draft: Draft, rule: Rule, id: number, subject: string) =>
  enqueue(draft, rule, id, rule.parallel ? subject : "");

export function ingest(draft: Draft, source: string, given: unknown, sent = false, originRun: number | null = null) {
  const event = parseEvent(given);
  const existing = rows(draft.view, "events", { source, key: event.id })[0];
  if (existing) {
    return { event: existing.id, duplicate: true, ...routingOf(existing) };
  }
  const tooDeep = event.hops > MAX_HOPS;
  const takes = (rule: Rule) =>
    eventRule(rule) && rule.when.source === source && typeMatches(rule.when.types, event.type);
  const matched = tooDeep ? [] : draft.rules.rules.filter(takes);
  // A paused rule doesn't take the event, and nothing is kept back for it: the event is recorded as skipped for it.
  const paused: string[] = [];
  const taking: Rule[] = [];
  for (const rule of matched) {
    if (pauseOf(draft.view, rule, draft.now)) paused.push(rule.name);
    else taking.push(rule);
  }
  const id = recordEvent(
    draft,
    source,
    event,
    matched.map((rule) => rule.name),
    paused,
    sent,
    originRun,
  );
  if (tooDeep) {
    const what = `${event.type}${event.subject ? ` ${event.subject}` : ""}`;
    const from = originRun === null ? "" : `第 ${originRun} 轮发出的 `;
    const words = `${from}${what} 是第 ${event.hops} 层，已记录，没有派发。`;
    notify(draft, `hops:${source}:${event.id}`, "事件循环已停止", words, { once: true });
  }
  for (const rule of taking) enqueueSubject(draft, rule, id, event.subject);
  return { event: id, duplicate: false, routed: taking.map((rule) => rule.name), paused };
}

export function answer(draft: Draft, id: number, given: Row) {
  const card = requireCard(draft, id);
  if (given.channel !== undefined) {
    const allowed = draft.rules.channels[given.channel]?.answerers;
    if (allowed && !allowed.includes(given.by ?? "")) throw new AuthError("这个人不能回答这张卡片");
    const delivery = draft.view.get("deliveries", `${id}:${given.channel}`);
    if (!delivery?.ref || delivery.ref !== given.ref) throw new AuthError("不是发出去的那条消息");
  }
  if (card.state !== "open") return { changed: false, state: card.state };
  if (given.by !== undefined && (typeof given.by !== "string" || [...given.by].length > ANSWER_BY)) {
    throw new InputError(`回答人最多 ${ANSWER_BY} 字`);
  }
  if (given.ref !== undefined && (typeof given.ref !== "string" || [...given.ref].length > ANSWER_REF)) {
    throw new InputError(`消息编号最多 ${ANSWER_REF} 字`);
  }
  const words = card.kind === "notice" ? "处理说明" : "回答";
  if (given.text !== undefined && typeof given.text !== "string") throw new InputError(`${words}要是文字`);
  const text = given.text?.trim() || null;
  if (text !== null && [...text].length > ANSWER_TEXT) throw new InputError(`${words}最多 ${ANSWER_TEXT} 字`);
  if (card.kind === "notice") {
    closeCard(draft, card, "已处理", given.by ?? null, text);
    return { changed: true, state: "closed" };
  }
  const optionCount = JSON.parse(card.options).length;
  const inRange = Number.isInteger(given.choice) && given.choice >= 0 && given.choice < optionCount;
  if (given.choice === undefined ? !text : !inRange) throw new InputError("没有这个选项");
  const rule = card.rule ? ruleNamed(draft, card.rule) : undefined;
  const { lane: subject, title: summary, hops = 0 } = card;
  const event = { id: `card:${id}`, type: "card.answered", subject, summary, hops };
  const eventId = recordEvent(draft, card.source ?? SCHEDULE, event, rule ? [rule.name] : []);
  const decision = { choice: given.choice ?? null, answer: text, by: given.by ?? null, decided_at: draft.at };
  put(draft, "cards", id, { state: "decided", ...decision, answer_event: eventId, version: card.version + 1 });
  if (rule) enqueue(draft, rule, eventId, card.lane, carried(draft, rule, card));
  return { changed: true, state: "decided" };
}
