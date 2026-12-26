// Detached turns have different launch and process-identity rules on Windows and POSIX.
// Only cached OS handles and observations live here. The journal owns every durable change.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { HOME } from "../host/home.ts";
import type { processCommand } from "../host/command.ts";
import type { Adapter, Turn } from "./agents.ts";
import type { Entry } from "./journal.ts";

const WINDOWS_VERIFY_EVERY = 30_000;
/** Enough of a long output to find what's at either end of it, while it runs. */
const HEAD = 64 * 1024;
const TAIL = 1024 * 1024;

/** What the agent's environment gets: never the hub's secrets, and nothing of a session the worker itself may be in. */
function agentEnvironment(entry: Entry) {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(AGENT_AUTOLOOP_|CLAUDECODE$|CLAUDE_CODE_|CODEX_(?!HOME$))/.test(name)) continue;
    env[name] = value;
  }
  return {
    ...env,
    AGENT_AUTOLOOP_HOME: HOME,
    AGENT_AUTOLOOP_RUN: String(entry.run),
    AGENT_AUTOLOOP_CONTEXT: files(entry).context,
  };
}

export const files = (entry: Entry) => ({
  context: path.join(entry.dir, "context.json"),
  out: path.join(entry.dir, `stdout-${entry.turn}.log`),
  err: path.join(entry.dir, `stderr-${entry.turn}.log`),
  exit: path.join(entry.dir, `exit-${entry.turn}`),
  command: path.join(entry.dir, `command-${entry.turn}.${process.platform === "win32" ? "json" : "sh"}`),
});
const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const marker = (entry: Entry) => `agent-autoloop-run:${entry.run}:${entry.attempt}:${entry.turn}`;

/** Whether a PID exists, without starting another process. */
function pidAliveFast(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return null;
  }
}

function signal(entry: Entry, name: NodeJS.Signals, child?: ChildProcess) {
  try {
    if (child) child.kill(name);
    else if (entry.pid) process.kill(process.platform === "win32" ? entry.pid : -entry.pid, name);
  } catch {}
}

/** Whether anything in the run's group is still going, null when we could not look. */
async function groupAlive(entry: Entry): Promise<boolean | null> {
  // The wrapper can die before a child; zombies have already stopped and only their parent can reap them.
  if (!entry.pid) return false;
  try {
    return execFileSync("ps", ["-ax", "-o", "pgid=", "-o", "stat="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .some((line) => {
        const [group, state] = line.trim().split(/\s+/);
        return Number(group) === entry.pid && !state.startsWith("Z");
      });
  } catch {
    // ps itself may be missing or blocked in a sandbox. This group was started here, so it can be asked about
    // directly: no such group is gone, anything else means it couldn't be looked at.
    try {
      process.kill(-entry.pid, 0);
      return true;
    } catch (failure) {
      return (failure as NodeJS.ErrnoException).code === "ESRCH" ? false : null;
    }
  }
}

export function snapshot(file: string) {
  if (!existsSync(file)) return "";
  const size = statSync(file).size;
  if (size <= HEAD + TAIL) return readFileSync(file, "utf8");
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(HEAD);
    const end = Buffer.alloc(TAIL);
    readSync(fd, head, 0, HEAD, 0);
    readSync(fd, end, 0, TAIL, size - TAIL);
    const headText = new StringDecoder("utf8").write(head);
    let tailStart = 0;
    while (tailStart < end.length && (end[tailStart] & 0xc0) === 0x80) tailStart++;
    const tailText = end.subarray(tailStart).toString("utf8");
    return `${headText}\n[${size - HEAD - TAIL} bytes omitted]\n${tailText}`;
  } finally {
    closeSync(fd);
  }
}

export function supervise(now: () => number, inspectProcess: typeof processCommand, log: (line: string) => void) {
  const supervisors = new Map<string, ChildProcess>();
  const verified = new Map<string, { pid: number; marker: string; at: number }>();
  const supervisor = (entry: Entry) => {
    const child = supervisors.get(entry.dir);
    return child?.pid === entry.pid ? child : undefined;
  };

  /** Whether the run's process is still going: false when it is gone, null when we could not look. */
  async function alive(entry: Entry, beforeSignal = false): Promise<boolean | null> {
    if (!entry.pid) return false;
    const mark = marker(entry);
    const windows = process.platform === "win32";
    if (windows) {
      // A supervisor started here already has a process handle and an exit watcher.
      const child = supervisor(entry);
      if (child) return child.exitCode === null && child.signalCode === null;
      const exists = pidAliveFast(entry.pid);
      const previous = verified.get(entry.dir);
      const moment = now();
      if (
        !beforeSignal &&
        exists === true &&
        previous?.pid === entry.pid &&
        previous.marker === mark &&
        moment >= previous.at &&
        moment - previous.at < WINDOWS_VERIFY_EVERY
      ) {
        return true;
      }
      verified.delete(entry.dir);
      if (exists === false) return false;
    }
    try {
      const command = await inspectProcess(entry.pid);
      if (!windows) return command.includes(mark);
      // The Windows supervisor gets the marker as its last argument. Match the whole argument.
      const line = command.trimEnd();
      if (!line.endsWith(` ${mark}`) && !line.endsWith(` "${mark}"`)) return false;
      verified.set(entry.dir, { pid: entry.pid, marker: mark, at: now() });
      return true;
    } catch (error) {
      // A process that is gone makes ps exit with status 1; other failures mean we could not look.
      if (!windows && (error as { code?: unknown }).code === 1) return false;
      return null;
    }
  }
  function forget(entry: Entry) {
    supervisors.delete(entry.dir);
    verified.delete(entry.dir);
  }

  function start(entry: Entry, adapter: Adapter, prompt: string) {
    const { rule, agent } = entry.job;
    const cwd = rule.cwd.replace(/^~(?=[/\\])/, homedir());
    const turn: Turn = {
      prompt,
      session: entry.session,
      resume: entry.resume,
      cwd,
      model: agent.model,
      effort: agent.effort,
      tier: agent.tier,
      access: agent.access as Turn["access"],
      command: agent.command,
      program: agent.program,
      contextFile: files(entry).context,
      folder: entry.dir,
    };
    if (!existsSync(cwd)) throw new Error(`在 ${cwd} 启动不了：这个目录不存在`);
    const argv = adapter.command(turn);
    const { out, err, exit, command } = files(entry);
    // Track the process before closing our copies of its handles. Even a failed close leaves a live child.
    function track(child: ChildProcess) {
      child.on("error", (error) => log(`run ${entry.run}: ${error}`));
      child.unref();
      entry.pid = child.pid;
      if (process.platform === "win32" && child.pid !== undefined) supervisors.set(entry.dir, child);
    }
    if (process.platform === "win32") {
      writeFileSync(command, JSON.stringify({ argv, cwd, exit }), { mode: 0o600 });
      const output = openSync(out, "w");
      let errors: number | undefined;
      try {
        errors = openSync(err, "w");
        const child = spawn(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            path.join(import.meta.dirname, "run.ts"),
            "--supervise",
            command,
            marker(entry),
          ],
          {
            cwd,
            env: { ...agentEnvironment(entry), AGENT_AUTOLOOP_NODE: process.execPath },
            detached: true,
            windowsHide: true,
            stdio: ["ignore", output, errors],
          },
        );
        track(child);
      } finally {
        try {
          closeSync(output);
        } finally {
          if (errors !== undefined) closeSync(errors);
        }
      }
    } else {
      // Login shells don't agree on how a command reads its arguments (fish has no $0 or $@), so the command waits in a
      // file for /bin/sh. Its path travels by environment because the install path can hold any character.
      writeFileSync(command, `unset AGENT_AUTOLOOP_COMMAND\nexec ${argv.map(quoted).join(" ")}\n`, { mode: 0o600 });
      // Output and the exit code go through the shell, so they land in their files even if this program has gone by then.
      const script = [
        "out=$1",
        "err=$2",
        "result=$3",
        "shift 3",
        "umask 077",
        '"$@" >"$out" 2>"$err"',
        'echo $? >"$result.tmp"',
        'mv "$result.tmp" "$result"',
        // A final external command can replace the shell before publishing its exit file.
        ":",
      ].join("\n");
      // The login shell gives it the PATH and sign-in its owner has in a terminal; launchd and systemd give neither.
      const login = [process.env.SHELL ?? "/bin/sh", "-lc", 'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"'];
      const child = spawn("/bin/sh", ["-c", script, marker(entry), out, err, exit, ...login], {
        cwd,
        env: { ...agentEnvironment(entry), AGENT_AUTOLOOP_COMMAND: command },
        detached: true,
        stdio: "ignore",
      });
      track(child);
    }
  }

  async function terminate(entry: Entry) {
    const child = supervisor(entry);
    if (child || process.platform !== "win32" || (await alive(entry, true)) === true) signal(entry, "SIGTERM", child);
  }

  /** While stopping, wait for the whole group. Never signal an unverified Windows PID. */
  async function stopping(entry: Entry, overdue: boolean) {
    const child = supervisor(entry);
    const going = process.platform === "win32" ? await alive(entry, overdue) : await groupAlive(entry);
    if (overdue && (going === true || (going === null && (process.platform !== "win32" || child)))) {
      signal(entry, "SIGKILL", child);
    }
    return going;
  }
  return { start, alive, terminate, stopping, forget, resetChecks: () => verified.clear() };
}
