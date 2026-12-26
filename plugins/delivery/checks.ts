// GitHub workflow observations and the two different ways a handoff can recover a check.
// A stalled check needs a fresh run after ready. A failure from before this handoff may repeat only its failed jobs.
import type { Settings } from "./project.ts";

export type CheckIO = {
  api(path: string, body?: any, method?: string): Promise<any>;
  descriptionSince?(number: number): Promise<number>;
  wait(): Promise<void>;
  now?(): number;
  checkRecovery?: { head: string; after: number };
  /** When this handoff of the commit began, and the run attempt it asked GitHub to repeat: kept across its retries. */
  checkRerun?: { head: string; began: number; run?: number; attempt?: number };
};

const clock = (io: CheckIO) => io.now?.() ?? Date.now();
const STALL = 10 * 60_000;
export const newestFirst = (a: any, b: any) => b.id - a.id;

export async function newestCheck(head: string, config: Settings, io: CheckIO) {
  const query = `head_sha=${head}&event=pull_request&per_page=100`;
  const { workflow_runs: runs } = await io.api(`actions/workflows/${config.check.workflow}/runs?${query}`);
  return runs.filter((run: any) => run.head_sha === head && run.event === "pull_request").sort(newestFirst)[0];
}

// A disconnected runner pool may leave a final job queued after its peers finished.
// Start the grace period at the later of job creation and the last successful peer.
// Ordinary queues (including a lone build), partial pages and active work must wait.
function strandedGate(gate: any, jobs: any[], total: number, now: number) {
  const old = (date: string) => now - Date.parse(date) > STALL;
  if (
    total !== jobs.length ||
    gate.status !== "queued" ||
    gate.runner_name ||
    (gate.runner_id !== null && gate.runner_id !== 0) ||
    !old(gate.created_at) ||
    !Array.isArray(gate.labels) ||
    !gate.labels.length
  )
    return false;
  let samePool = false;
  for (const peer of jobs) {
    if (peer === gate) continue;
    if (peer.status !== "completed") return false;
    if (peer.conclusion === "skipped") continue;
    if (
      peer.conclusion !== "success" ||
      !old(peer.completed_at) ||
      Date.parse(peer.completed_at) > Date.parse(gate.created_at)
    )
      return false;
    if (
      Array.isArray(peer.labels) &&
      peer.labels.length === gate.labels.length &&
      gate.labels.every((label: string) => peer.labels.includes(label))
    )
      samePool = true;
  }
  return samePool;
}

// Queue recovery can briefly leave the old attempt cancelled before its
// replacement appears. Only wait for that gap. Never start a run or accept a
// cancellation, an incomplete job list, or an unsuccessful replacement.
export async function awaitingReplacement(io: CheckIO, run: any, page?: { jobs: any[]; total_count: number }) {
  const age = clock(io) - Date.parse(run.updated_at);
  if (run.conclusion !== "cancelled" || run.run_attempt !== 1 || !(age >= 0 && age < 180000)) return false;
  const { jobs, total_count } = page ?? (await io.api(`actions/runs/${run.id}/attempts/1/jobs?per_page=100`));
  if (!Array.isArray(jobs) || jobs.length !== total_count || !jobs.some((j) => j.conclusion === "cancelled"))
    return false;
  return jobs.every(
    (j) =>
      j.status === "completed" &&
      (["success", "skipped"].includes(j.conclusion) ||
        (j.conclusion === "cancelled" &&
          (j.runner_id === 0 || j.runner_id === null) &&
          !j.runner_name &&
          Array.isArray(j.steps) &&
          j.steps.length === 0 &&
          Date.parse(j.completed_at) - Date.parse(j.created_at) >= 300000)),
  );
}

export async function fullCheck(
  head: string,
  config: Settings,
  io: CheckIO,
  after = 0,
  startedAt = clock(io),
): Promise<"passed" | "waiting" | "failed" | "stalled"> {
  const { job } = config.check;
  const run = await newestCheck(head, config, io);
  const now = clock(io);
  if (!run || run.id <= after) return now - startedAt > STALL ? "stalled" : "waiting";
  const { jobs, total_count } = await io.api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  const required = jobs.filter((candidate: any) => candidate.name === job || candidate.name.startsWith(`${job} (`));
  if (run.status === "completed" && (await awaitingReplacement(io, run, { jobs, total_count }))) return "waiting";
  if (!required.length)
    return run.status !== "completed" && now - Date.parse(run.created_at) > STALL ? "stalled" : "waiting";
  if (run.status === "completed" && run.conclusion !== "success") return "failed";
  if (
    (run.status === "in_progress" || run.status === "queued") &&
    required.length === 1 &&
    required[0].name === job &&
    (run.run_attempt ?? 1) === 1 &&
    strandedGate(required[0], jobs, total_count, now)
  )
    return "stalled";
  const finished = (item: any) => item.status === "completed" && item.conclusion === "success";
  return finished(run) && required.every(finished) ? "passed" : "waiting";
}

// A PR description can change without changing the commit. Even an administrator merge must wait for its
// newest independent check. An older success never overrides a pending, skipped or failed replacement.
export async function requiredCheck(name: string, number: number, head: string, io: CheckIO) {
  const since = await io.descriptionSince?.(number);
  if (since === undefined || !Number.isFinite(since)) throw new Error("无法确认合并请求说明的编辑时间");
  const query = `check_name=${encodeURIComponent(name)}&filter=all&per_page=100`;
  const { check_runs } = await io.api(`commits/${head}/check-runs?${query}`);
  const newest = check_runs.filter((r: any) => r.name === name && r.head_sha === head).sort(newestFirst)[0];
  if (
    !newest ||
    newest.app?.slug !== "github-actions" ||
    (newest.pull_requests?.length && !newest.pull_requests.some((p: any) => p.number === number)) ||
    newest.status !== "completed" ||
    newest.conclusion === "cancelled" ||
    !(Date.parse(newest.started_at) >= since)
  )
    return "waiting";
  return newest.conclusion === "success" ? "passed" : "failed";
}

export type CheckWindow = { after: number; startedAt: number };

export function checkWindow(head: string, io: CheckIO): CheckWindow {
  return { after: io.checkRecovery?.head === head ? io.checkRecovery.after : 0, startedAt: clock(io) };
}

export async function markReady(number: number, head: string, config: Settings, io: CheckIO, check: CheckWindow) {
  // A draft transition can start its own workflow. Persist the lower bound before requesting ready,
  // even when a lost response leaves the retry to verify what ran.
  check.after = (await newestCheck(head, config, io))?.id ?? 0;
  if (io.checkRecovery?.head === head) io.checkRecovery.after = check.after;
  await io.api(`pulls/${number}/ready`, {}, "POST");
  check.startedAt = clock(io);
}

export async function rerunFailed(
  head: string,
  config: Settings,
  io: CheckIO,
  check: CheckWindow,
  stopAuto: () => Promise<void>,
) {
  const at = clock(io);
  const asked = io.checkRerun!;
  const stale = await newestCheck(head, config, io);
  if (asked.run === undefined && stale && Date.parse(stale.updated_at) < asked.began) {
    await stopAuto();
    try {
      await io.api(`actions/runs/${stale.id}/rerun-failed-jobs`, {}, "POST");
    } catch (error) {
      // A refused re-run leaves the failure standing. Network and service errors can retry the handoff.
      const said = `${(error as { stderr?: unknown })?.stderr ?? ""} ${(error as Error)?.message ?? ""}`;
      if (/\bHTTP 4\d\d\b/.test(said)) return false;
      throw error;
    }
    io.checkRerun = { ...asked, run: stale.id, attempt: stale.run_attempt ?? 1 };
    check.startedAt = at;
  } else {
    // GitHub can list the previous attempt for a while after accepting a re-run.
    const previous = stale && stale.id === asked.run && (stale.run_attempt ?? 1) <= asked.attempt!;
    if (!previous || !(at - check.startedAt < STALL)) return false;
  }
  // The poll's own limit is for a check that never ends, not for the moment a re-run takes to show.
  await io.wait().catch(() => {});
  return true;
}
