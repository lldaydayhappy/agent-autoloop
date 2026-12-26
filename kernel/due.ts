// The next moment each thing needs the clock: schedules, reviews, retries, card resends, a worker gone quiet, a lease
// run out. The shell keeps one timer, for the earliest of them, so nothing has to poll.
import { rows, type Row, type View } from "./evolve.ts";
import { activeRuns, configuration, workByWorker } from "./query.ts";

export const MINUTE = 60_000;
/** A worker seen this recently is really there, so a run it has stopped mentioning has really gone quiet. */
export const WORKER_FRESH = 2 * MINUTE;
/** How long a claimed run can go unmentioned by its worker before it's in doubt. */
export const RUN_LEASE = 5 * MINUTE;
/** How long work can wait on a worker that doesn't come before the owner hears. */
export const OFFLINE_AFTER = 10 * MINUTE;
/**
 * How often being seen goes in the log. A worker asks every second with work in hand and a fact is a disk sync, so a stamp
 * can be behind the last contact by this much. It has to stay under what reads it: with the 50 seconds between idle polls,
 * under WORKER_FRESH; and under RUN_LEASE - WORKER_FRESH, or a run could look quiet while its worker still looks there.
 */
export const SEEN_EVERY = MINUTE;

/**
 * The card about a worker gone away, and whether it has said all there is to say: it's still open, or the owner closed it
 * after everything now waiting had come in. Anything newer is news, or one closed card would hide it until the worker's back.
 */
function offlineCard(view: View, worker: string, seen: Row | undefined, waiting: Row[]) {
  if (!waiting.length) return null;
  const key = `worker:${worker}:offline:${seen ? seen.seen_at : "never"}`;
  const card = rows(view, "cards", { key }, 1, true)[0];
  if (card && (card.state === "open" || waiting.every((run) => run.created_at <= card.closed_at))) return null;
  const since = Date.parse(seen?.seen_at ?? waiting[0].created_at);
  return { key, since, until: since + OFFLINE_AFTER };
}

/** The sweep and its alarm use identical boundaries. A lease expires only on a worker that's still checking in.
 * Keep the limit itself here. Only the alarm rounds up to the first whole millisecond strictly after it. */
export function* workerWatch(view: View, now: number, runs = activeRuns(view)) {
  for (const [worker, waiting] of workByWorker(view, now, runs)) {
    const seen = view.get("seen", `worker:${worker}`);
    const freshUntil = seen ? Date.parse(seen.seen_at) + WORKER_FRESH : -Infinity;
    const fresh = now <= freshUntil;
    const leases: { run: Row; until: number }[] = [];
    if (fresh) {
      for (const run of waiting) {
        if (run.state !== "claimed") continue;
        const until = Date.parse(run.seen_at) + RUN_LEASE;
        if (until < freshUntil) leases.push({ run, until });
      }
    }
    yield { worker, fresh, leases, waiting, seen, offline: offlineCard(view, worker, seen, waiting) };
  }
}

export function deadlines(view: View, now: number) {
  const due: Record<string, Row> = {};
  const add = (kind: string, key: string, at: number) => {
    due[`${kind}:${key}`] = { kind, key, at };
  };
  const scheduled = (rule: string) =>
    configuration(view).rules.some((known) => known.name === rule && "cron" in known.when);
  for (const schedule of rows(view, "schedules")) {
    if (scheduled(schedule.rule)) add("cron", schedule.rule, Date.parse(schedule.next_at));
  }
  for (const pause of rows(view, "pauses")) {
    if (pause.until !== null) add("pause", pause.name, Date.parse(pause.until));
  }
  for (const limit of rows(view, "limits")) add("limit", limit.agent, Date.parse(limit.until));
  for (const timer of rows(view, "timers", { event_id: null })) add("later", String(timer.id), Date.parse(timer.at));
  const runs = activeRuns(view);
  for (const run of runs) {
    if (run.state !== "queued") continue;
    const notBefore = Date.parse(run.not_before);
    if (notBefore > now) add("retry", String(run.id), notBefore);
  }
  for (const delivery of rows(view, "deliveries", { given_up: 0, not_before: { not: null } })) {
    const notBefore = Date.parse(delivery.not_before);
    if (notBefore > now) add("delivery", `${delivery.card_id}:${delivery.channel}`, notBefore);
  }
  for (const { worker, leases, offline } of workerWatch(view, now, runs)) {
    if (offline) add("offline", worker, Math.max(now, offline.until + 1));
    for (const { run, until } of leases) add("lease", String(run.id), Math.max(now, until + 1));
  }
  return due;
}
