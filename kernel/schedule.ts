// Rule changes, owner controls and the work of the clock. All use the same draft as incoming events and receipts.
import { closeOpen, notify } from "./cards.ts";
import { digest } from "./credentials.ts";
import { latestBefore, nextRun, parseCron } from "./cron.ts";
import { put, ruleNamed, remove, threadOf, type Draft } from "./draft.ts";
import { MINUTE, SEEN_EVERY, workerWatch } from "./due.ts";
import { Conflict, InputError, NotFound } from "./errors.ts";
import { carried, enqueue, enqueueSubject, recordEvent } from "./events.ts";
import { iso, rows, type Row, type Table } from "./evolve.ts";
import { configuration, pauseOf, workerOf } from "./query.ts";
import { cronOf, eventRule, ruleOf, SCHEDULE, type Rule, type Rules } from "./rules.ts";
import { assignQueued, lift, ruleGone, stopRun } from "./runs.ts";
import { parseEvent, zonedTime } from "../protocol/validate.ts";

const closeOffline = (draft: Draft, worker: string) =>
  closeOpen(draft, (key) => key.startsWith(`worker:${worker}:offline:`), "连上了");

/** Whether a new stamp would tell nothing this one doesn't. One in the future means a clock was set back: it gets redone. */
function justSeen({ now }: Draft, row?: Row) {
  const age = now - Date.parse(row?.seen_at);
  return age >= 0 && age < SEEN_EVERY;
}

/** Notices what has gone quiet: a worker that stopped coming, a run its worker stopped mentioning. */
function sweep(draft: Draft) {
  const { now } = draft;
  for (const { worker, fresh, leases, seen, waiting, offline } of workerWatch(draft.view, now)) {
    if (fresh) closeOffline(draft, worker);
    for (const { run, until } of leases) {
      if (now <= until) continue;
      put(draft, "runs", run.id, { state: "unknown" });
      const agent = configuration(draft.view, run.rules_version).agents[run.agent].name;
      const words = `交给 ${agent} 后超过 5 分钟没有回音，不确定做没做完；后续新任务照常处理。`;
      notify(draft, `run:${run.id}:unknown`, run.rule, words, threadOf(run));
    }
    if (!offline || now <= offline.until) continue;
    const minutes = Math.floor((now - offline.since) / MINUTE);
    const neverSeen = !seen;
    const situation = neverSeen
      ? `${worker} 一直没连上中台，有 ${waiting.length} 件任务等了 ${minutes} 分钟没人接`
      : `${worker} 已经 ${minutes} 分钟没连上中台，有 ${waiting.length} 件任务在排队或在跑`;
    const check = neverSeen ? "有没有开机联网" : "是不是关机、休眠或断网了";
    notify(draft, offline.key, "接单程序没连上", `${situation}（请看一眼那台电脑${check}）。`);
  }
}

/** Enough of what a look-again was for to know it again: it can run to thousands of characters. */
function opening(about: string) {
  const chars = [...about.replace(/\s+/g, " ").trim()];
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : chars.join("");
}

/** What the clock has brought: schedules come round, reviews come due, and anything gone quiet. */
function tick(draft: Draft) {
  const { now } = draft;
  for (const pause of rows(draft.view, "pauses")) {
    if (pause.until === null || Date.parse(pause.until) > now) continue;
    remove(draft, "pauses", pause.name);
    reopen(draft, pause.name, Date.parse(pause.until));
  }
  for (const limit of rows(draft.view, "limits")) {
    if (Date.parse(limit.until) <= now) lift(draft, limit.agent, "恢复了");
  }
  fireSchedules(draft);
  fireTimers(draft);
  sweep(draft);
}

function fireSchedules(draft: Draft) {
  const {
    now,
    rules: { rules, timezone },
  } = draft;
  for (const rule of rules) {
    if (eventRule(rule)) continue;
    const text = cronOf(rule);
    const cron = parseCron(text)!;
    const schedule = draft.view.get("schedules", rule.name);
    const nextAt = () => iso(nextRun(cron, now, timezone)!);
    if (!schedule || schedule.cron !== text) {
      put(draft, "schedules", rule.name, { rule: rule.name, cron: text, next_at: nextAt() });
      continue;
    }
    if (now < Date.parse(schedule.next_at)) continue;
    const slot = iso(latestBefore(cron, Date.parse(schedule.next_at), now, timezone));
    // Paused, the moment passes without a run, and the next one is the next one: a resume owes nothing.
    if (pauseOf(draft.view, rule, now)) {
      put(draft, "schedules", rule.name, { next_at: nextAt(), skipped_at: slot });
      continue;
    }
    const key = `${rule.name}@${slot}`;
    if (!rows(draft.view, "events", { source: SCHEDULE, key }).length) {
      enqueue(draft, rule, recordEvent(draft, SCHEDULE, { id: key, type: "schedule.tick" }, [rule.name]), "");
    }
    put(draft, "schedules", rule.name, { next_at: nextAt() });
  }
}

function fireTimers(draft: Draft) {
  const { now } = draft;
  const due = rows(draft.view, "timers", { event_id: null }).filter((timer) => Date.parse(timer.at) <= now);
  for (const timer of due.sort((a, b) => a.at.localeCompare(b.at))) {
    const rule = ruleNamed(draft, timer.rule);
    const event = { id: `timer:${timer.id}`, type: "timer.due", subject: timer.lane, hops: timer.hops ?? 0 };
    const eventId = recordEvent(draft, timer.source, event, rule ? [rule.name] : []);
    // The row these were written on is removed once the round this wakes ends, and an answer can wake a round after that:
    // they travel with the event itself, which every later reader already has (#338).
    if (timer.events) put(draft, "events", eventId, { events: timer.events });
    if (rule) {
      put(draft, "timers", timer.id, { event_id: eventId });
      enqueue(draft, rule, eventId, timer.lane, carried(draft, rule, timer));
    } else {
      const [, words] = ruleGone(timer.rule, `到期的复查「${opening(timer.about)}」`);
      notify(draft, `timer:${timer.id}:rule-gone`, timer.rule, words, { rule: timer.rule, lane: timer.lane });
      remove(draft, "timers", timer.id);
    }
  }
}

/** A schedule whose next moment passed while paused starts again at the first moment from `from`, not with a backlog. */
function reopen(draft: Draft, name: string, from: number) {
  const rule = draft.rules.rules.find((rule) => rule.name === name);
  if (!rule || eventRule(rule)) return;
  const schedule = draft.view.get("schedules", rule.name);
  if (!schedule || Date.parse(schedule.next_at) >= from) return;
  const next = nextRun(parseCron(cronOf(rule))!, from - 1, draft.rules.timezone);
  put(draft, "schedules", rule.name, { next_at: iso(next!) });
}

function knownRule(draft: Draft, name: string) {
  // Not ruleNamed: a task elsewhere that can ask goes on like a rule, but the hub neither starts nor holds it.
  const rule = draft.rules.rules.find((rule) => rule.name === name);
  if (rule) return rule;
  if (draft.rules.elsewhere.some((task) => task.name === name)) {
    throw new InputError(`「${name}」是在别处跑的定时任务，中台不启动它，也就停不了、跑不了`);
  }
  throw new NotFound(`没有这条规则：${name}`);
}

function checkReason(reason: unknown, label: string) {
  const max = 500;
  if (typeof reason !== "string" || [...reason].length > max) throw new InputError(`${label}要是 ${max} 字以内的文字`);
}

function pauseFields(draft: Draft, given: Row) {
  const { reason = "", until = null } = given ?? {};
  checkReason(reason, "暂停原因");
  const ends = zonedTime(until);
  if (until !== null && !(ends > draft.now)) throw new InputError("until 要是带时区、晚于现在的 ISO 时间");
  return { reason: reason.trim(), until: until === null ? null : iso(ends) };
}

const pauseView = ({ by, reason, since, until }: Row) => ({ by, reason, since, until });

export const scheduleInputs = {
  rules(draft: Draft, rules: Rules) {
    put(draft, "config", "rules", { value: rules, version: draft.seq });
    // A schedule's next moment was worked out on the old zone's clock. Forgetting the cron it was counted for has the next
    // tick count again from then, as for a changed cron; this input's own clock isn't the tick's.
    if (draft.rules && rules.timezone !== draft.rules.timezone) {
      for (const schedule of rows(draft.view, "schedules")) put(draft, "schedules", schedule.rule, { cron: null });
    }
    // Taken out or made to take events, it starts again from when it's back, as a new one does: the moment that went by
    // while it was away isn't owed as if the hub had slept through it (#544).
    for (const schedule of rows(draft.view, "schedules", { cron: { not: null } })) {
      const rule = rules.rules.find((rule: Rule) => rule.name === schedule.rule);
      if (!rule || eventRule(rule)) put(draft, "schedules", schedule.rule, { cron: null });
    }
    for (const run of rows(draft.view, "runs", { state: "queued" })) {
      if (ruleOf(rules, run.rule)) assignQueued(draft, run);
      else stopRun(draft, run, "rule-gone", ...ruleGone(run.rule));
    }
    // Groups are counted, and open cards found, by the group on each row: what's going and what's left open move with
    // their rule, or the old group and the new each let a run through.
    const moved = (table: Table, row: Row) => {
      const group = ruleOf(rules, row.rule)?.group;
      if (group !== undefined && group !== row.grp) put(draft, table, row.id, { grp: group });
    };
    for (const run of rows(draft.view, "runs", { state: ["claimed", "unknown"] })) moved("runs", run);
    for (const card of rows(draft.view, "cards", { state: "open" })) moved("cards", card);
    closeOpen(draft, (key) => key.startsWith("rules:"), "改好了");
  },
  rulesError: (draft: Draft, problem: string) =>
    notify(draft, `rules:${digest(problem)}`, "rules.json 写错了，还在用旧规则", problem),
  heartbeat(draft: Draft, worker: string, running: number[]) {
    closeOffline(draft, worker);
    const held = (run?: Row): run is Row => run?.state === "claimed" && workerOf(draft.view, run) === worker;
    const inHand = running.map((id: number) => draft.view.get("runs", id)).filter(held);
    // All stamped together, so however many runs a worker has on, it's one fact each time.
    if ([draft.view.get("seen", `worker:${worker}`), ...inHand].every((row) => justSeen(draft, row))) return;
    put(draft, "seen", `worker:${worker}`, { kind: "worker", name: worker, seen_at: draft.at });
    for (const run of inHand) put(draft, "runs", run.id, { seen_at: draft.at });
  },
  channelSeen(draft: Draft, name: string) {
    if (justSeen(draft, draft.view.get("seen", `channel:${name}`))) return;
    put(draft, "seen", `channel:${name}`, { kind: "channel", name, seen_at: draft.at });
  },
  sweep,
  tick,
  /** Owner actions on one rule. They are facts in the log, not edits to rules.json. */
  pauseRule(draft: Draft, name: string, by: string, given: Row) {
    knownRule(draft, name);
    const fields = pauseFields(draft, given);
    const existing = draft.view.get("pauses", name);
    const same = existing && existing.reason === fields.reason && existing.until === fields.until;
    if (!same) put(draft, "pauses", name, { name, by, since: existing?.since ?? draft.at, ...fields });
    return { changed: !same, rule: name, paused: pauseView(draft.view.get("pauses", name)!) };
  },
  resumeRule(draft: Draft, name: string) {
    // A rule taken out of rules.json while paused can still have its pause lifted.
    const pause = draft.view.get("pauses", name);
    if (!pause) {
      knownRule(draft, name);
      return { changed: false, rule: name };
    }
    remove(draft, "pauses", name);
    reopen(draft, name, draft.now);
    // Which pause it was: what it skipped is read from when it began, and once it's gone nothing else says when.
    return { changed: true, rule: name, paused: pauseView(pause) };
  },
  /** Events a pause kept from the rule, taken by it now as they would have been then: each once, never while paused. */
  replayRule(draft: Draft, name: string, events: number[]) {
    const rule = knownRule(draft, name);
    if (!eventRule(rule))
      throw new InputError(`「${name}」是定时规则，暂停时到点不跑、不记事件，没有可补跑的；要补一轮用 run`);
    if (pauseOf(draft.view, rule, draft.now)) throw new Conflict(`规则「${name}」暂停中，先恢复再补跑`);
    // An event stays as it came, still saying which pauses skipped it. What says it's been made up is a run of this rule
    // holding it, and a link once made only ever moves to another run of the same rule and matter.
    const taken = (id: number) =>
      rows(draft.view, "run_events", { event_id: id }).some(
        (link) => draft.view.get("runs", link.run_id)?.rule === name,
      );
    const replayed: number[] = [];
    const runs = new Set<number>();
    for (const id of [...events].sort((a, b) => a - b)) {
      const event = draft.view.get("events", id);
      if (!event || !JSON.parse(event.paused ?? "[]").includes(name) || taken(id)) continue;
      runs.add(enqueueSubject(draft, rule, id, event.subject));
      replayed.push(id);
    }
    return { events: replayed, runs: [...runs] };
  },
  /** One run now, through the usual queue, from an event of its own that says the owner asked for it. */
  runRule(draft: Draft, name: string, by: string, given: Row) {
    const rule = knownRule(draft, name);
    const { subject = "", reason = "" } = given ?? {};
    checkReason(reason, "说明");
    if (pauseOf(draft.view, rule, draft.now)) throw new Conflict(`规则「${name}」暂停中，先恢复再手动运行`);
    const source = eventRule(rule) ? rule.when.source : SCHEDULE;
    // The same checks as any event: its subject becomes the lane and goes into the prompt.
    const event = parseEvent({
      id: `manual:${draft.seq}`,
      type: "run.manual",
      subject,
      summary: `${by} 手动运行`,
      detail: reason,
    });
    const eventId = recordEvent(draft, source, event, [name]);
    const run = enqueueSubject(draft, rule, eventId, subject);
    // Waiting out a retry's backoff wouldn't be now: the owner asking is the go-ahead.
    const current = draft.view.get("runs", run)!;
    put(draft, "runs", run, { manual: 1, not_before: draft.at, ...(current.parked && { parked: null }) });
    return { event: eventId, run };
  },
};
