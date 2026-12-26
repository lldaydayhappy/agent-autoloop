// Outstanding attempts live on disk. Only publish a new in-memory state after the corresponding write succeeds.
import { mkdirSync, promises as fs, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { HOME } from "../host/home.ts";
import { writePrivate } from "../host/files.ts";
import type { Job } from "../protocol/job.ts";
import type { Result } from "../protocol/validate.ts";
import type { Usage } from "./agents.ts";

const RUNS = path.join(HOME, "worker", "runs");
export const KEEP_DAYS = 14;
const RESTORE_BATCH = 32;
/** A worker can run for months, so clearing can't wait for it to start again. */
const TIDY_EVERY = 60 * 60_000;

export type Entry = {
  run: number;
  token: string;
  attempt: number;
  job: Job;
  dir: string;
  prompt: string;
  turn: number;
  session: string;
  resume: string | null;
  repairs: number;
  triedFresh: boolean;
  usage?: Usage;
  usageBaseline?: Usage;
  pid?: number;
  launchedAt?: number;
  finishedAt?: number;
  told?: string;
  stopping?: number;
  why?: "cancel" | "timeout" | "finished";
  result?: Result;
};
const entryFile = (dir: string) => path.join(dir, "entry.json");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function createJournal(now: () => number, sayOnce: (line: string) => void, onRestore: () => void) {
  let tidied = -Infinity;
  let restored = false;
  let recovery: Promise<void> | undefined;
  let cleaning: Promise<void> | undefined;
  const active = new Map<string, Entry>();
  const unreadable = new Set<string>();
  mkdirSync(RUNS, { recursive: true, mode: 0o700 });

  // Whoever holds the worker may ask before its first round, and sees the runs in hand then too.
  const entries = async () => {
    if (!restored) await ensureRestored();
    return Array.from(active.values(), (entry) => ({ ...entry }));
  };
  const folders = async () =>
    (await fs.readdir(RUNS, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(RUNS, entry.name));

  function save(entry: Entry) {
    const file = entryFile(entry.dir);
    writePrivate(file, JSON.stringify(entry));
    // Keep the last persisted state even if a later update cannot be written.
    active.set(entry.dir, { ...entry });
  }

  async function recoverEntry(dir: string) {
    try {
      const entry = JSON.parse(await fs.readFile(entryFile(dir), "utf8")) as Entry;
      if (!entry || !Number.isSafeInteger(entry.run)) throw new Error("invalid run entry");
      active.set(dir, { ...entry, dir });
      unreadable.delete(dir);
    } catch (error) {
      if (missing(error)) unreadable.delete(dir);
      else {
        unreadable.add(dir);
        sayOnce(`couldn't recover ${dir}: ${error}`);
      }
    }
  }

  /** Reads the folders once, when the worker starts or after the folder went wrong, not every round. */
  async function restore() {
    const dirs = await folders();
    active.clear();
    onRestore();
    unreadable.clear();
    // Bound disk concurrency so recovery leaves the hub free to serve requests.
    for (let offset = 0; offset < dirs.length; offset += RESTORE_BATCH) {
      await Promise.all(dirs.slice(offset, offset + RESTORE_BATCH).map(recoverEntry));
    }
    restored = true;
  }

  function ensureRestored() {
    return (recovery ??= restore().finally(() => {
      recovery = undefined;
    }));
  }

  function begin(job: Job, session: string) {
    const dir = path.join(RUNS, `${job.run}-${job.attempt}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry: Entry = {
      run: job.run,
      token: job.token,
      attempt: job.attempt,
      job,
      dir,
      prompt: "",
      turn: 0,
      session,
      resume: job.session,
      repairs: 0,
      triedFresh: false,
    };
    // Kept before anything slow: a worker stopped from here on still has the job.
    save(entry);
    return entry;
  }

  function release(entry: Entry) {
    try {
      unlinkSync(entryFile(entry.dir));
    } catch (error) {
      if (!missing(error)) throw error;
    }
    active.delete(entry.dir);
  }

  async function refresh() {
    if (restored) {
      try {
        if (!statSync(RUNS).isDirectory()) throw new Error(`Not a directory: ${RUNS}`);
      } catch (error) {
        restored = false;
        throw error;
      }
      for (const dir of [...unreadable]) await recoverEntry(dir);
    } else await ensureRestored();
    const moment = now();
    if (moment - tidied >= TIDY_EVERY) void tidy(moment);
  }

  /** Output of finished runs is kept a while for looking into, then goes. */
  function tidy(moment = now()) {
    if (cleaning) return cleaning;
    tidied = moment;
    cleaning = (async () => {
      for (const dir of await folders()) {
        try {
          if (active.has(dir) || moment - (await fs.stat(dir)).mtimeMs <= KEEP_DAYS * 24 * 3600_000) continue;
          try {
            await fs.access(entryFile(dir));
            continue;
          } catch (error) {
            if (!missing(error)) throw error;
          }
          if (active.has(dir)) continue;
          await fs.rm(dir, { recursive: true, force: true });
        } catch (error) {
          if (!missing(error)) sayOnce(`couldn't clear ${dir}: ${error}`);
        }
      }
    })()
      .catch((error) => sayOnce(`couldn't list old runs: ${error}`))
      .finally(() => {
        cleaning = undefined;
      });
    return cleaning;
  }

  return { begin, save, entries, release, refresh, tidy };
}
