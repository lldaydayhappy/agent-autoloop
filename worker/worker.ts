// The worker: on a machine that nothing can reach, it keeps coming to the hub for work and starts an agent for each
// job. An agent runs detached, in its own process group, writing to files, so the worker can stop and come back and
// find it still going, or finished. A job is saved before anything slow happens; a result is saved before it's handed
// in and stays until the hub has taken it.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { HubError, type Hub } from "../protocol/client.ts";
import { commandLine, processCommand } from "../host/command.ts";
import type { Job } from "../protocol/job.ts";
import { createJournal, KEEP_DAYS, type Entry } from "./journal.ts";
import { files, snapshot, supervise } from "./processes.ts";
import { addUsage, dateTime, type Notice, type Result } from "../protocol/validate.ts";
import { adapterFor, type Adapter, type Reading, type Usage } from "./agents.ts";
import { fit, promptFor, readMessage, repairPrompt, resultFrom } from "./contract.ts";
import { loadUsage, saveUsage, usageDelta } from "./usage.ts";

export { snapshot };

const NOTHING: Usage = { input: 0, output: 0, cached: 0, cost: 0 };
const TIMEOUT_MINUTES = 180;
/** A reader of the turn's end that doesn't exit is given this long. */
const GRACE = 30_000;
/** A process told to stop is given this long. */
const STOP_GRACE = 10_000;
const REPAIRS = 2;
const WAIT = 50;
const PAUSE = 30_000;
const UNREACHABLE = 10 * 60_000;
const TELL_TRIES = 5;

export type WorkerHub = Pick<Hub, "work" | "started" | "result">;
export type WorkerOptions = {
  hub: WorkerHub;
  name: string;
  capacity?: number;
  log?: (line: string) => void;
  /** Run when the hub can't be reached for ten minutes, with {text} in it: nothing else can tell the owner then. */
  unreachable?: string[];
  wait?: number;
  now?: () => number;
  inspectProcess?: typeof processCommand;
};

/** How far a launch took its session's total. One that didn't go on in that session started it from nothing. */
function sessionRise(entry: Entry, { session, sessionUsage }: Reading) {
  if (!session || !sessionUsage) return;
  saveUsage(entry.job.agent.use, session, sessionUsage);
  return usageDelta(sessionUsage, session === entry.resume ? entry.usageBaseline : NOTHING);
}

export function createWorker({
  hub,
  name,
  capacity = 2,
  log = () => {},
  unreachable,
  wait = WAIT,
  now = Date.now,
  inspectProcess = processCommand,
}: WorkerOptions) {
  let claim = randomUUID();
  let unreachableSince: number | null = null;
  let told = false;
  let tries = 0;
  let blind = false;
  const said = new Set<string>();
  /** Trouble that lasts comes round every second, and once in the log will do. */
  const sayOnce = (line: string) => {
    if (!said.has(line)) log(line);
    said.add(line);
  };
  const processes = supervise(now, inspectProcess, log);
  const { begin, save, entries, release, refresh, tidy } = createJournal(now, sayOnce, processes.resetChecks);

  /** Starts a turn of the agent: a process that outlives this one, leaving its output and exit code in files. */
  function launch(entry: Entry, adapter: Adapter, prompt: string) {
    processes.forget(entry);
    entry.turn += 1;
    entry.launchedAt = now();
    entry.usageBaseline = entry.resume ? loadUsage(entry.job.agent.use, entry.resume) : undefined;
    delete entry.finishedAt;
    delete entry.pid;
    delete entry.stopping;
    delete entry.why;
    save(entry);
    processes.start(entry, adapter, prompt);
    save(entry);
    log(`run ${entry.run} (${entry.job.rule.name}) turn ${entry.turn} started, pid ${entry.pid}`);
  }

  function endWith(entry: Entry, result: Result) {
    entry.result = result;
    save(entry);
  }

  function writeContext(entry: Entry) {
    const file = files(entry).context;
    writeFileSync(file, JSON.stringify(entry.job.context, null, 2), { mode: 0o600 });
    return file;
  }

  async function start(job: Job) {
    const entry = begin(job, job.session ?? randomUUID());
    try {
      const file = writeContext(entry);
      const adapter = await adapterFor(job.agent.use);
      entry.prompt = promptFor(job, file);
      save(entry);
      launch(entry, adapter, entry.prompt);
    } catch (error) {
      endWith(entry, { outcome: "failed", error: fit(String((error as Error).message ?? error), 500) });
    }
  }

  function read(entry: Entry, adapter: Adapter, code: number | null): Reading {
    const { out, err } = files(entry);
    try {
      const reading = adapter.read(
        snapshot(out),
        code,
        code === null ? "" : snapshot(err),
        entry.job.rule.doneRequiresReceipt,
      );
      if (!reading) throw new Error("它什么也没给");
      return reading;
    } catch (error) {
      sayOnce(`run ${entry.run}: couldn't read its output: ${error}`);
      // One still going goes on, since this says nothing about how it's doing. Whether one that has ended got started isn't
      // known, and starting it again in a new session could do its work twice: it stays in this one.
      return { started: true, error: `读不懂这个 Agent 的输出：${(error as Error).message ?? error}` };
    }
  }

  const originalTurn = (entry: Entry) => ({ ...entry, turn: entry.turn - entry.repairs });

  function discardReceipt(entry: Entry, adapter: Adapter, problem: string, limitedUntil?: string) {
    const original = originalTurn(entry);
    const reading = read(original, adapter, 0);
    const { result } = resultFrom(readMessage(reading.text ?? ""), {
      session: reading.session ?? (adapter.link ? entry.session : undefined),
      usage: entry.usage,
    });
    // An opted-in rule cannot fall back to the original, unconfirmed done on any repair failure, even after restart.
    if (entry.job.rule.doneRequiresReceipt && result.outcome === "done") {
      // A normal receipt notice would stay open after a successful retry and suppress the hub's own failure alert.
      log(`run ${entry.run}: required receipt failed; original message in ${files(original).out}`);
      return endWith(entry, {
        outcome: "failed",
        error: fit(`完成回执无效（${problem}）`, 500),
        ...(result.session && { session: result.session }),
        ...(entry.usage && { usage: entry.usage }),
        ...(dateTime(limitedUntil) && { limitedUntil }),
      });
    }
    if (result.outcome === "failed" && dateTime(limitedUntil)) result.limitedUntil = limitedUntil;
    const notice: Notice = {
      title: `「${entry.job.rule.name}」的回执读不懂`,
      text: `这一轮按第一行算结束了，但它要中台做的事没有生效（${problem}）。原文在 ${files(original).out}，留 ${KEEP_DAYS} 天。`,
    };
    endWith(entry, { ...result, notice: [...(result.notice ?? []), notice] });
  }

  /**
   * The session a run is in when its CLI hasn't said. The one made up after the old one couldn't be gone on in counts once
   * that run has started: a CLI that never got going, or one that names its own sessions, has no such session, and handing
   * it in would take the old one's place, so the retry would start over in a new one.
   */
  function madeUp(entry: Entry, adapter: Adapter, seen: Reading) {
    return adapter.link && (!entry.triedFresh || seen.started) ? entry.session : undefined;
  }

  /** A turn has ended. What it said is a result, or a reason to ask it again without redoing anything. */
  function conclude(entry: Entry, adapter: Adapter, code: number | null, unseen = false) {
    // Ignore the exit code only when we stopped a finished turn. It can still fail on its own during the grace period.
    const exit = entry.why === "finished" ? 0 : code;
    const seen = read(entry, adapter, exit);
    entry.usage = addUsage(addUsage(entry.usage, seen.usage), sessionRise(entry, seen));
    const session = seen.session ?? (entry.turn > 0 ? madeUp(entry, adapter, seen) : undefined);
    if (seen.session) entry.session = seen.session;
    const usage = entry.usage && { usage: entry.usage };
    const known = session && { session };
    if (entry.why === "cancel") return endWith(entry, { outcome: "cancelled", summary: "已停止", ...known, ...usage });
    if (entry.why === "timeout") {
      const minutes = entry.job.agent.timeout ?? TIMEOUT_MINUTES;
      // Past the grace period with a group that could be neither looked at nor signalled, nothing watched this run stop:
      // 已停止 there is a claim about a fact nobody observed, and it is the line the owner reads on the third failure.
      const stopped = unseen ? "停止信号发出后没能确认进程组已结束，进程可能还在" : "已停止";
      const error = `超过 ${minutes} 分钟还没结束，${stopped}`;
      if (entry.repairs) return discardReceipt(entry, adapter, error);
      return endWith(entry, { outcome: "failed", error, ...known, ...usage });
    }
    // Some adapters report the final message even if their process subsequently failed.
    const { doneRequiresReceipt } = entry.job.rule;
    const badRepairExit = doneRequiresReceipt && entry.repairs > 0 && exit !== 0;
    if (badRepairExit || seen.error !== undefined || !seen.text?.trim()) {
      const error = seen.error || (badRepairExit ? "补写进程未正常退出" : "没留下结果");
      if (entry.repairs) return discardReceipt(entry, adapter, error, seen.limitedUntil);
      // The conversation may not be there to go on in, or something else has it open: this go carries on in a new one.
      // Not once the turn has started: a new one would do its work again. The hub tries again later, in this one.
      // Out of quota, a new one would fail the same way.
      if (entry.resume && !entry.triedFresh && entry.repairs === 0 && !seen.started && !seen.limitedUntil) {
        log(`run ${entry.run}: couldn't go on in ${entry.resume} (${error}); starting a new session`);
        entry.triedFresh = true;
        entry.resume = null;
        entry.session = randomUUID();
        try {
          launch(entry, adapter, entry.prompt);
          return;
        } catch (failure) {
          return endWith(entry, { outcome: "failed", error: fit(String(failure), 500) });
        }
      }
      // The hub refuses a whole result with a time it can't read, and the run would wait for a result that never comes.
      const limited = dateTime(seen.limitedUntil) && { limitedUntil: seen.limitedUntil };
      return endWith(entry, { outcome: "failed", error: fit(error, 500), ...limited, ...known, ...usage });
    }
    const message = readMessage(seen.text, doneRequiresReceipt);
    const { result, problem } = resultFrom(message, { session, usage: entry.usage });
    if (entry.repairs && result.outcome === "failed" && (!problem || doneRequiresReceipt)) {
      return discardReceipt(entry, adapter, result.error!);
    }
    if (entry.repairs && doneRequiresReceipt) {
      const original = read(originalTurn(entry), adapter, 0);
      if (readMessage(original.text ?? "").outcome !== result.outcome) {
        return discardReceipt(entry, adapter, "补写时改变了原来的结论");
      }
    }
    if (!problem) {
      if (entry.repairs && !message.receipt) return discardReceipt(entry, adapter, "重写时没有附上回执");
      return endWith(entry, result);
    }
    // Repair the message in the same session without repeating the work.
    if (entry.repairs < REPAIRS && seen.session) {
      log(`run ${entry.run}: receipt not readable (${problem}); asking again`);
      entry.repairs += 1;
      entry.resume = seen.session;
      try {
        launch(entry, adapter, repairPrompt(problem, doneRequiresReceipt));
        return;
      } catch (error) {
        return discardReceipt(entry, adapter, String(error));
      }
    }
    discardReceipt(entry, adapter, problem);
  }

  /** Looks at a run in hand: still going, to be stopped, or ended. */
  async function check(entry: Entry) {
    if (entry.result) return;
    let adapter: Adapter;
    try {
      adapter = await adapterFor(entry.job.agent.use);
    } catch (error) {
      return endWith(entry, { outcome: "failed", error: fit(String((error as Error).message), 500) });
    }
    if (entry.turn === 0) {
      // The worker stopped while starting it, before anything was launched.
      if (!entry.prompt) entry.prompt = promptFor(entry.job, files(entry).context);
      try {
        writeContext(entry);
        return launch(entry, adapter, entry.prompt);
      } catch (error) {
        return endWith(entry, { outcome: "failed", error: fit(String((error as Error).message ?? error), 500) });
      }
    }
    const { exit } = files(entry);
    const exitCode = () => (existsSync(exit) ? Number(readFileSync(exit, "utf8").trim()) : null);
    if (entry.stopping !== undefined) {
      const overdue = now() - entry.stopping > STOP_GRACE;
      const going = await processes.stopping(entry, overdue);
      if (going === true) return;
      if (going === null) {
        // The forced kill is the last thing that can be done to it, and whether it worked can't be seen.
        if (!overdue) return;
        // A turn that was over, or a timeout, ends on what it said: `failed` there is tried again, redoing work done.
        if (entry.why !== "cancel") return conclude(entry, adapter, exitCode(), true);
        // Reporting `cancelled` would release the item while a process may still be in it, which the protocol forbids
        // (docs/protocol.md: 确认组内没有活进程后才交 cancelled). A cancelled run's `failed` isn't tried again.
        return endWith(entry, {
          outcome: "failed",
          error: "停止信号发出后没能确认进程组已结束：这一轮按没跑成记，不再重试，进程可能还在。",
        });
      }
      return conclude(entry, adapter, exitCode());
    }
    if (existsSync(exit)) return conclude(entry, adapter, exitCode());
    // The shell can publish its exit between the first file check and ps returning.
    const looking = await processes.alive(entry);
    if (looking === false) return conclude(entry, adapter, exitCode());
    // Unable to look, the run counts as still going, so its timeout and its finished turn still end it.
    if (looking === null && !blind) log(`couldn't inspect processes; runs count as going until they end or time out`);
    blind = looking === null;
    const seen = read(entry, adapter, null);
    // Kept as soon as it's read: if the end can't be read, the one made up at launch may be nothing its CLI knows of.
    if (seen.session && seen.session !== entry.session) {
      entry.session = seen.session;
      save(entry);
    }
    const session = seen.session ?? madeUp(entry, adapter, seen);
    if (session && session !== entry.told) {
      try {
        await hub.started(entry.run, entry.token, { session, ...(adapter.link && { link: adapter.link(session) }) });
        entry.told = session;
        save(entry);
      } catch (error) {
        log(`run ${entry.run}: couldn't say it started: ${error}`);
      }
    }
    const moment = now();
    const limit = (entry.job.agent.timeout ?? TIMEOUT_MINUTES) * 60_000;
    if (moment - (entry.launchedAt ?? moment) > limit) return stop(entry, "timeout");
    if (seen.finished) {
      // Its turn is over but it hasn't gone: whatever it's stuck on, the answer is already there.
      if (!entry.finishedAt) {
        entry.finishedAt = moment;
        save(entry);
      } else if (moment - entry.finishedAt > GRACE) {
        await stop(entry, "finished");
      }
    }
  }

  async function stop(entry: Entry, why: NonNullable<Entry["why"]>) {
    if (entry.stopping !== undefined || entry.result) return;
    entry.stopping = now();
    entry.why = why;
    save(entry);
    await processes.terminate(entry);
    log(`run ${entry.run}: stopping (${why})`);
  }

  /** Hands in what has ended. One the hub can't take now waits for next time; one it refuses is dropped and said so. */
  async function settle(entry: Entry) {
    if (!entry.result) return;
    try {
      const answer = await hub.result(entry.run, entry.token, entry.result);
      // The hub always says what it didn't apply; a 200 without that came from something in front of it, so send again.
      // Sending again is safe: the hub gives the same execution's same result the same answer.
      if (!Array.isArray(answer?.rejected)) {
        return log(`run ${entry.run}: couldn't hand in the result: the hub's answer didn't confirm it`);
      }
      for (const item of answer.rejected) log(`run ${entry.run}: not applied: ${JSON.stringify(item)}`);
      log(`run ${entry.run}: ${entry.result.outcome}`);
    } catch (error) {
      if (!(error instanceof HubError) || error.status < 400 || error.status >= 500) {
        return log(`run ${entry.run}: couldn't hand in the result: ${error}`);
      }
      log(`run ${entry.run}: the hub refused its result (${error.status}: ${error.message}); dropped`);
    }
    release(entry);
    processes.forget(entry);
  }

  /** Nothing else can tell the owner when the hub is what's gone. */
  function watchHub(reachable: boolean, moment: number) {
    if (reachable) {
      unreachableSince = null;
      told = false;
      tries = 0;
      return;
    }
    unreachableSince ??= moment;
    if (!unreachable?.length || told || tries >= TELL_TRIES || moment - unreachableSince < UNREACHABLE) return;
    tries += 1;
    const minutes = Math.floor((moment - unreachableSince) / 60_000);
    const text = `${name} 连不上中台已经 ${minutes} 分钟了，派给它的活暂时没人接；它还在一直重试。`;
    const [program, args] = commandLine(unreachable.map((part) => part.replaceAll("{text}", text)));
    try {
      execFileSync(program, args, { timeout: 60_000, stdio: "ignore", windowsHide: true });
      told = true;
    } catch (error) {
      log(`couldn't tell anyone the hub is gone: ${error}`);
    }
  }

  /** Trouble with one run, a folder it can't write to say, is for the next round and holds up no other. */
  async function eachEntry(step: (entry: Entry) => Promise<unknown>) {
    for (const entry of await entries()) {
      try {
        await step(entry);
      } catch (error) {
        sayOnce(`run ${entry.run}: ${error}`);
      }
    }
  }

  /** One round: look at what's in hand, hand in what's ended, come for more. Whether the hub could be reached. */
  async function tick() {
    await refresh();
    await eachEntry(check);
    await eachEntry(settle);
    const held = await entries();
    let reachable = true;
    try {
      const answer = await hub.work({
        claim,
        wait: held.length ? 1 : wait,
        running: held.map((entry) => entry.run),
        capacity: held.length < capacity,
      });
      for (const id of answer?.cancel ?? []) {
        const entry = held.find((entry) => entry.run === id);
        if (entry) await stop(entry, "cancel");
      }
      if (answer?.job) {
        claim = randomUUID();
        await start(answer.job);
      }
    } catch (error) {
      log(`couldn't reach the hub: ${error}`);
      reachable = false;
    }
    watchHub(reachable, now());
    return reachable;
  }

  async function run(signalled: AbortSignal) {
    log(`worker ${name} started`);
    while (!signalled.aborted) {
      if (!(await tick())) await new Promise((resolve) => setTimeout(resolve, PAUSE));
    }
  }

  return { tick, run, entries, tidy };
}
