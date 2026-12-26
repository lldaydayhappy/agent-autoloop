// A run from assignment through its last receipt. A retry is another attempt on the same run.
import { closeCard, closeOpen, createCard, matterOf, notify } from "./cards.ts";
import { credential, digest } from "./credentials.ts";
import { add, nulls, put, ruleNamed, remove, threadOf, type Draft } from "./draft.ts";
import { MINUTE } from "./due.ts";
import { AuthError, Conflict, InputError, NotFound } from "./errors.ts";
import { ingest } from "./events.ts";
import { iso, rows, type Row } from "./evolve.ts";
import {
  activeRuns,
  agentsOf,
  askedAbout,
  assignment,
  candidate,
  eventsOf,
  jobOf,
  limitOf,
  openInScope,
  sourceOf,
  wakeupsOf,
  workerOf,
} from "./query.ts";
import { ruleOf, SCHEDULE, typeMatches, type Rules } from "./rules.ts";
import { addUsage, parseResult, type Later, type Rejected, type Result } from "../protocol/validate.ts";

const LIMIT_LONGEST = 8 * 24 * 60 * MINUTE;
/** Failures in a row after which a run stops being retried: each try spends the owner's real tokens. */
const MAX_ATTEMPTS = 10;

function wokenSession(draft: Draft, run: Row, agent: string): string | null {
  const { eventIds, answers, timers } = wakeupsOf(draft.view, run);
  const byEvent = new Map<number, Row>();
  for (const card of answers) byEvent.set(card.answer_event, card);
  for (const timer of timers) byEvent.set(timer.event_id, timer);
  for (const eventId of eventIds.reverse()) {
    const woken = byEvent.get(eventId);
    if (woken?.agent === agent && woken.session) return woken.session;
  }
  return null;
}

export function assignQueued(draft: Draft, run: Row) {
  const config = draft.view.get("config", "rules")!;
  const rules = config.value as Rules;
  const rule = ruleOf(rules, run.rule);
  if (!rule) return;
  const { lineup, taker, free, resetAt } = assignment(draft.view, rules, rule, run, draft.now);
  const agent = taker ?? (lineup.includes(run.agent) ? run.agent : rule.to);
  const held = limitOf(draft.view, run.agent, draft.now);
  const waitingForReset = run.parked || (run.parked === undefined && held && run.not_before === held.until);
  const release = !waitingForReset
    ? {}
    : free
      ? { not_before: draft.at, ...(run.parked && { parked: null }) }
      : resetAt !== null && resetAt < Date.parse(run.not_before)
        ? { not_before: iso(resetAt) }
        : {};
  const moved = agent === run.agent ? {} : { session: null, resume: wokenSession(draft, run, agent) };
  put(draft, "runs", run.id, { agent, grp: rule.group, rules_version: config.version, ...moved, ...release });
}

/** The session a round about to start goes on in. With resume, one that has none takes its thread's last, unless that round was
 * stopped: what stopped it, or the owner's reason, would meet this one too. Rounds on a thread can share a session, so another
 * still going, or one the hub lost track of, may be running in it: a second process mustn't open it, and a new one starts. */
function settleSession(draft: Draft, run: Row) {
  const rule = ruleNamed(draft, run.rule);
  const thread = { rule: run.rule, lane: run.lane };
  const carried = run.session ?? run.resume;
  let session = carried;
  if (!session && rule?.resume) {
    const [last] = rows(draft.view, "runs", { ...thread, state: ["done", "nothing", "cancelled"] }, 1, true);
    if (last?.state !== "cancelled" && last?.agent === run.agent) session = last.session;
  }
  if (!session) return;
  const going = rows(draft.view, "runs", { ...thread, state: ["claimed", "unknown"] });
  if (going.some((other) => (other.session ?? other.resume) === session)) {
    put(draft, "runs", run.id, nulls("session", "resume"));
  } else if (session !== carried) put(draft, "runs", run.id, { resume: session });
}

/** Keep one snapshot of a receipt's origin. Cards, timers and emitted events all belong to the same round. */
function receiptOrigin(draft: Draft, run: Row) {
  const events = eventsOf(draft.view, run.id);
  const session = draft.view.get("runs", run.id)!.session;
  const hops = events.reduce((max, event) => Math.max(max, event.hops ?? 0), 0);
  return { source: sourceOf(events), session, hops, eventIds: events.map((event) => event.id) };
}
type Origin = ReturnType<typeof receiptOrigin>;

/** Once it's stopped, nothing should still say it will try again, or that it may still be going. */
const closeStopped = (draft: Draft, run: number, result: string) =>
  closeOpen(draft, (key) => key === `run:${run}:failing` || key === `run:${run}:unknown`, result);

/** An agent's usage limit is over; their shared card closes when nobody is waiting for that reset. */
export function lift(draft: Draft, agent: string, result: string) {
  const { until } = draft.view.get("limits", agent)!;
  remove(draft, "limits", agent);
  if (rows(draft.view, "limits", { until }).length === 0) {
    closeOpen(draft, (key) => key === `limit:${until}`, result);
  }
}

function heldRun(draft: Draft, id: number, token: string, states: string[]) {
  const run = draft.view.get("runs", id);
  const issued = run && states.includes(run.state) && run.issued !== null;
  if (!issued || credential(draft.env, "run", id, run.issued) !== token) throw new AuthError("这件活不归这个令牌");
  return run;
}

function cardFromReceipt(draft: Draft, run: Row, { source, session, hops }: Origin, kind: "ask" | "notice", card: Row) {
  const name = matterOf(card);
  const fyi = kind === "notice" && card.fyi === true;
  const quiet = kind === "notice" && ruleNamed(draft, run.rule)?.tell === "never";
  const origin = { source, agent: run.agent, session, run: run.id };
  const key = `thread:${run.rule}:${run.lane}:${name}`;
  // Closed as it's made, nothing open stops it coming again: a run trying again says it once.
  if (fyi && rows(draft.view, "cards", { key, run_id: run.id }, 1).length) return;
  // Keep the stored key for existing cards. Colons can occur in any part, so compare the thread separately too.
  const spec = { ...card, hops, key, kind, fyi, quiet, ...threadOf(run), ...origin };
  createCard(draft, spec, { rule: run.rule, lane: run.lane });
}

function claimNext(draft: Draft, worker: string, claim: string) {
  const agents = agentsOf(draft.view, worker);
  const runs = activeRuns(draft.view);
  const claimed = runs.filter((run) => run.state === "claimed");
  const byGroup = Map.groupBy(claimed, (run) => run.grp);
  const byRule = Map.groupBy(claimed, (run) => run.rule);
  const byAgent = Map.groupBy(claimed, (run) => run.agent);
  const groupLimit = (group: string) => draft.rules.rules.find((rule) => rule.group === group)?.parallel ?? 1;
  const claimable = (run: Row) => {
    if (run.state !== "queued") return false;
    const next = candidate(draft.view, draft.rules, run, draft.now);
    if (!next) return false;
    const { rule, agent } = next;
    if (!agents.includes(agent)) return false;
    const agentLimit = draft.rules.agents[agent].maxActive;
    const group = byGroup.get(run.grp) ?? [];
    return (
      Date.parse(run.not_before) <= draft.now &&
      !group.some((other) => other.lane === run.lane) &&
      group.length < groupLimit(run.grp) &&
      (rule.maxActive === undefined || (byRule.get(run.rule)?.length ?? 0) < rule.maxActive) &&
      (agentLimit === undefined || (byAgent.get(agent)?.length ?? 0) < agentLimit)
    );
  };
  // The same claim again means the answer got lost: it gets back the run it already has.
  const held = claimed.find((run) => run.claim === claim && workerOf(draft.view, run) === worker);
  const run = held ?? runs.find(claimable);
  if (!run) return null;
  if (!held) {
    assignQueued(draft, run);
    settleSession(draft, draft.view.get("runs", run.id)!);
  }
  const since = held ? { claimed_at: run.claimed_at, link: run.link } : { claimed_at: draft.at, link: null };
  const rules_version = held ? run.rules_version : draft.view.get("config", "rules")!.version;
  const claiming = {
    state: "claimed",
    claim,
    issued: draft.seq,
    seen_at: draft.at,
    rules_version,
    ...(run.parked && { parked: null }),
    ...since,
  };
  const current = put(draft, "runs", run.id, { ...claiming, ...nulls("last_issued", "last_result", "last_answer") });
  return jobOf(draft.view, current, draft.env);
}

function clearFiredTimers(draft: Draft, eventIds: number[]) {
  // A fired timer supplies context to its queued/retrying run; keep it until no future claim can need that context.
  // The facts log retains the full timer row and its event link after this projection entry is removed.
  if (!eventIds.length) return;
  for (const timer of rows(draft.view, "timers", { event_id: eventIds })) remove(draft, "timers", timer.id);
}

/** A cancelled run must release its fired timers and any still-open retry or lost-worker notices together. */
function cancelRun(draft: Draft, run: Row, reason: string, details: Row = {}) {
  put(draft, "runs", run.id, { state: "cancelled", finished_at: draft.at, ...details });
  clearFiredTimers(
    draft,
    eventsOf(draft.view, run.id).map((event) => event.id),
  );
  closeStopped(draft, run.id, reason);
}

export function stopRun(draft: Draft, run: Row, why: string, summary: string, words: string) {
  cancelRun(draft, run, summary, { summary });
  notify(draft, `run:${run.id}:${why}`, run.rule, words, threadOf(run));
}

export const ruleGone = (rule: string, what = "排着的这一轮"): [string, string] => [
  `规则「${rule}」不在了，不再派发`,
  `规则「${rule}」不在了（删掉或改名了），${what}不再派发。还要做的话重新触发这件事。`,
];

/**
 * What a card about a failing run shows of its error: an agent's error can run to 500 characters over several lines, which a
 * phone can't make sense of. Agents hand back the end of what they printed, the reason last, so the last line, and the end
 * of it when it's long; the whole of it stays on the run, for `why`.
 */
function briefError(error: string, run: number) {
  const line =
    error
      .split("\n")
      .findLast((part) => part.trim())
      ?.trim() ?? error;
  const characters = [...line];
  if (characters.length <= 120 && line === error) return error;
  const cut = characters.length > 120 ? `…${characters.slice(-120).join("")}` : line;
  return `${cut}（完整原因：agent-autoloop why ${run}）`;
}

/** A run that didn't get through waits to try again, and takes along whatever came in for the same thing meanwhile. */
function retryLater(draft: Draft, run: Row, result: Result) {
  const { id } = run;
  const error = (result.error ?? "").trim().replace(/[。.]+$/, "") || "没说原因";
  const told = result.limitedUntil === undefined ? 0 : Date.parse(result.limitedUntil);
  // A usage limit resets within a week. A time further off is misread, and would hold the agent that long.
  const limitedUntil = told > draft.now && told <= draft.now + LIMIT_LONGEST ? told : 0;
  if (limitedUntil) limit(draft, run, limitedUntil, error);
  const rule = ruleNamed(draft, run.rule);
  const attempts = run.attempts + 1;
  const unclaimed = nulls("claim", "claimed_at", "seen_at", "cancel_at");
  const rejected: Rejected[] = [];
  for (const what of ["ask", "resolve", "later", "events"] as const) {
    for (const _ of result[what] ?? []) rejected.push({ what, reason: "没跑成的一轮只能发通知" });
  }
  if (result.notice?.length) {
    const origin = receiptOrigin(draft, run);
    for (const notice of result.notice) cardFromReceipt(draft, run, origin, "notice", notice);
  }
  const failure = { attempts, error, ...unclaimed };
  if (!rule) {
    put(draft, "runs", id, failure);
    stopRun(draft, run, "rule-gone", ...ruleGone(run.rule));
    return rejected;
  }
  if (attempts >= MAX_ATTEMPTS) {
    // Runs queued for this thread stay apart: they came in since, and get their own count and their own go.
    const summary = `连续 ${MAX_ATTEMPTS} 次没跑成，不再自动重试`;
    const words = `连续 ${MAX_ATTEMPTS} 次自动处理没跑完（卡在：${briefError(error, id)}），不再自动重试。解决后重新触发这件事，它会从头开始。`;
    put(draft, "runs", id, failure);
    stopRun(draft, run, "stopped", summary, words);
    return rejected;
  }
  const waiting = rows(draft.view, "runs", { rule: run.rule, lane: run.lane, state: "queued" }).filter(
    (other) => other.id !== id,
  );
  // A manual round queued while this one ran is the owner asking now: merge its event and keep its immediate start.
  const manual = waiting.some((other) => other.manual);
  // A limit doesn't count against the task, but every attempt needs its own number on the worker.
  const nextAgent = limitedUntil ? assignment(draft.view, draft.rules, rule, run, draft.now) : null;
  const handedOn = !!nextAgent?.free && nextAgent.free !== run.agent;
  const back = nextAgent?.resetAt || limitedUntil;
  const notBefore =
    manual || handedOn
      ? draft.now
      : Math.max(draft.now + Math.min(5 * MINUTE * 2 ** (attempts - 1), 60 * MINUTE), back);
  const parked = manual
    ? { parked: null }
    : limitedUntil && !handedOn
      ? { parked: 1 }
      : run.parked
        ? { parked: null }
        : {};
  put(draft, "runs", id, {
    state: "queued",
    not_before: iso(notBefore),
    ...(manual && { manual: 1 }),
    ...parked,
    ...failure,
  });
  // As kept by finish: the session can come in only with the result, after the row given here was read.
  const own = draft.view.get("runs", id)!.session;
  for (const other of waiting) {
    for (const link of rows(draft.view, "run_events", { run_id: other.id })) {
      put(draft, "run_events", `${id}:${link.event_id}`, { run_id: id, event_id: link.event_id });
      remove(draft, "run_events", `${other.id}:${link.event_id}`);
    }
    remove(draft, "runs", other.id);
    // A session goes with the agent that has it, and this round's own comes first.
    if (other.resume && !own) put(draft, "runs", id, { resume: other.resume, agent: other.agent });
  }
  // Told on the third go only, so a go handed to a fallback is told like any other: skipped, it would never be told.
  if (!result.notice?.some((notice) => !notice.fyi) && attempts === 3) {
    const clock = { timeZone: draft.rules.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
    const time = new Intl.DateTimeFormat("zh-CN", clock).format(notBefore);
    const next = handedOn ? "已交给替补马上接着做" : `${time} 会自动再试`;
    const words = `连续 3 次自动处理没跑完（卡在：${briefError(error, id)}），${next}。`;
    notify(draft, `run:${id}:failing`, run.rule, words, threadOf(run));
  }
  assignQueued(draft, draft.view.get("runs", id)!);
  return rejected;
}

/** An agent out of quota gets no work until it resets, and the owner hears once when that is. */
function limit(draft: Draft, run: Row, until: number, error: string) {
  const held = limitOf(draft.view, run.agent, draft.now);
  if (held && Date.parse(held.until) >= until) return;
  if (draft.view.get("limits", run.agent)) lift(draft, run.agent, held ? "恢复时间推后了" : "恢复了");
  put(draft, "limits", run.agent, {
    agent: run.agent,
    until: iso(until),
    reason: error,
    since: held?.since ?? draft.at,
  });
  const time = new Intl.DateTimeFormat("zh-CN", {
    timeZone: draft.rules.timezone,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(until);
  const words = draft.rules.agents[run.agent]?.fallback
    ? `有 Agent 用量到上限了，${time} 前不再派活给仍受限的 Agent，它的活先交给替补（rules.json 里它的 fallback），` +
      `替补也受限时排着等，到时自动换回。运行 agent-autoloop status 可以查看当前受限项。`
    : `有 Agent 用量到上限了，${time} 前不再派活给仍受限的 Agent。排着的和这期间新来的活都留着，到时自动接着做。` +
      `运行 agent-autoloop status 可以查看当前受限项；想提前试，手动运行一条用到受限 Agent 的规则（agent-autoloop run），跑通就接着给它派活。`;
  // Agents on one account are told the same moment: keyed by it, the owner hears of it once.
  notify(draft, `limit:${iso(until)}`, "Agent 用量到上限", words);
}

function scheduleReview(draft: Draft, run: Row, origin: Origin, later: Later) {
  const { rule, lane } = run;
  const [existing] = rows(draft.view, "timers", { rule, lane, key: later.key, event_id: null });
  if (later.cancel) {
    if (existing) remove(draft, "timers", existing.id);
    return;
  }
  const fields = {
    at: iso(Date.parse(later.at!)),
    about: later.about,
    session: origin.session,
    agent: run.agent,
    hops: origin.hops,
    // Written now, like `hops`: the row names no run for a later round to follow back from, and it is removed when the
    // round it wakes ends, so the ids are recorded while the round that set the check is still here.
    events: JSON.stringify(askedAbout(draft.view, run.id)),
  };
  if (existing) return void put(draft, "timers", existing.id, fields);
  const source = origin.source ?? SCHEDULE;
  add(draft, "timers", { ...fields, rule, lane, key: later.key, source, event_id: null, created_at: draft.at });
}

const sameEvent = (kept: Row, sent: Row) =>
  (["type", "subject", "summary", "detail", "link"] as const).every((field) => kept[field] === (sent[field] ?? ""));

/** A receipt takes effect here, all of it in the one fact. */
function applyReceipt(draft: Draft, run: Row, result: Result) {
  const { id } = run;
  const rule = ruleNamed(draft, run.rule);
  const summary = result.summary ?? "";
  const rejected: Rejected[] = [];
  put(draft, "runs", id, { state: result.outcome, finished_at: draft.at, summary, error: null, cancel_at: null });
  closeOpen(draft, (key) => key === `run:${id}:failing`, "后来跑成了");
  closeOpen(draft, (key) => key === `run:${id}:unknown`, "结果回来了");
  const origin = receiptOrigin(draft, run);
  const { eventIds, source, hops } = origin;
  for (const card of rows(draft.view, "cards", { answer_event: eventIds, state: "decided" })) {
    put(draft, "cards", card.id, { state: "done", result: summary, closed_at: draft.at, version: card.version + 1 });
  }
  if (result.resolve?.length) {
    const open = new Map(openInScope(draft.view, run, source).map((card) => [card.id, card]));
    for (const item of result.resolve) {
      const card = open.get(item.card);
      if (!card) rejected.push({ card: item.card, reason: "不在本轮核对范围" });
      else {
        closeCard(draft, card, item.reason.trim(), `第 ${id} 轮`);
        open.delete(item.card);
      }
    }
  }
  for (const ask of result.ask ?? []) cardFromReceipt(draft, run, origin, "ask", ask);
  for (const notice of result.notice ?? []) cardFromReceipt(draft, run, origin, "notice", notice);
  if (rule?.tell === "always" && result.outcome === "done") {
    const once = { fyi: true, once: true, ...threadOf(run), source, run: id };
    notify(draft, `run:${id}:done`, run.rule, summary, once);
  }
  for (const later of result.later ?? []) scheduleReview(draft, run, origin, later);
  const emitted: number[] = [];
  for (const event of result.events ?? []) {
    if (rule?.emits && typeMatches(rule.emits.types, event.type)) {
      const sent = ingest(draft, rule.emits.source, { ...event, hops: hops + 1 }, false, run.id);
      // A number already taken is an earlier event's, perhaps another source's: what it says isn't what this receipt sent.
      // Sending the same thing again under its fixed number is how sources stay idempotent, so only a clash is told.
      if (!sent.duplicate) emitted.push(sent.event);
      else if (!sameEvent(draft.view.get("events", sent.event)!, event))
        rejected.push({ what: "events", reason: `事件「${event.id}」这个编号已经记过另一件事，这次没有记` });
    } else rejected.push({ what: "events", reason: `规则「${run.rule}」没有写可以发 ${event.type}` });
  }
  // The source whose event this run took reads them back (`eventOutcome`); nothing else links them to the run.
  if (emitted.length) put(draft, "runs", id, { emitted: JSON.stringify(emitted) });
  clearFiredTimers(draft, eventIds);
  return rejected;
}

function releaseAfterSuccess(draft: Draft, run: Row) {
  // Only the owner's round is handed out while an agent is held: getting through says it works again.
  const held = limitOf(draft.view, run.agent, draft.now);
  if (!held || !(run.claimed_at >= held.since)) return;
  lift(draft, run.agent, "提前恢复了");
  for (const waiting of rows(draft.view, "runs", { state: "queued" })) {
    const waitingRule = ruleNamed(draft, waiting.rule);
    if (!waitingRule) continue;
    const { lineup, taker } = assignment(draft.view, draft.rules, waitingRule, waiting, draft.now);
    if (!lineup.includes(run.agent)) continue;
    const legacyParked =
      waiting.parked === undefined && waiting.agent === run.agent && waiting.not_before === held.until;
    if (legacyParked) put(draft, "runs", waiting.id, { not_before: draft.at });
    if (waiting.parked || legacyParked || taker !== waiting.agent) {
      assignQueued(draft, draft.view.get("runs", waiting.id)!);
    }
  }
}

function finish(draft: Draft, id: number, token: string, given: unknown) {
  const hash = digest(JSON.stringify(given ?? null));
  const prior = draft.view.get("runs", id);
  // The same execution handing in again means the answer got lost: it gets the same answer, and nothing happens twice.
  if (prior && prior.last_issued !== null && credential(draft.env, "run", id, prior.last_issued) === token) {
    if (prior.last_result !== hash) throw new Conflict("这一次执行已经交过不一样的结果");
    return { rejected: JSON.parse(prior.last_answer ?? "[]"), duplicate: true };
  }
  const run = heldRun(draft, id, token, ["claimed", "unknown"]);
  const result = parseResult(given);
  const session = result.session ?? run.session;
  const usage = result.usage
    ? JSON.stringify(addUsage(run.usage ? JSON.parse(run.usage) : undefined, result.usage))
    : run.usage;
  put(draft, "runs", id, { last_issued: run.issued, last_result: hash, issued: null, session, usage });
  let rejected: Rejected[] = [];
  // Told to stop, one that failed first has stopped all the same: trying again would start what the owner ended.
  if (result.outcome === "cancelled" || (result.outcome === "failed" && run.cancel_at)) {
    // A failure here is the worker saying it couldn't see the stop finish: that, not "stopped", is what happened.
    const error = result.outcome === "failed" ? result.error?.trim().replace(/[。.]+$/, "") : undefined;
    cancelRun(draft, run, "已停止", { summary: result.summary ?? "", ...(error ? { error } : {}), cancel_at: null });
  } else if (result.outcome === "failed") rejected = retryLater(draft, run, result);
  else {
    rejected = applyReceipt(draft, run, result);
    releaseAfterSuccess(draft, run);
  }
  put(draft, "runs", id, { last_answer: JSON.stringify(rejected) });
  return { rejected };
}

export const runInputs = {
  claimNext,
  started(draft: Draft, id: number, token: string, given: Row) {
    const { session, link } = given ?? {};
    for (const [field, value] of Object.entries({ session, link })) {
      if (value !== undefined && (typeof value !== "string" || [...value].length > 500)) {
        throw new InputError(`${field} 要是 500 字以内的文字`);
      }
    }
    const run = heldRun(draft, id, token, ["claimed"]);
    put(draft, "runs", id, { session: session ?? run.session, link: link ?? run.link, seen_at: draft.at });
  },
  finish,
  cancel(draft: Draft, id: number) {
    const run = draft.view.get("runs", id);
    if (!run) throw new NotFound("没有这一轮");
    if (run.state === "queued") cancelRun(draft, run, "已停止");
    else if (run.state === "claimed") put(draft, "runs", id, { cancel_at: draft.at });
    // Nothing can reach the old process. Record that the owner stopped waiting, not that the process stopped.
    else if (run.state === "unknown") {
      cancelRun(draft, run, "本人不再等了", { summary: "本人停掉：这一轮早已没有回音", cancel_at: null });
    } else throw new InputError("这一轮已经结束了");
  },
};
