// Per-repository advisory merge lock on the local host: lets multiple PRs review, run initial checks, and wait for
// Ship concurrently, while serializing only the brief final sync -> check -> merge gate for the same repository.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const STALE_MS = 40 * 60_000;
const RETRY_MS = 500;

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStale(lockDir: string, ownerFile: string, now: number): boolean {
  try {
    const info = JSON.parse(readFileSync(ownerFile, "utf8")) as { pid?: number; at?: number };
    if (typeof info.at === "number" && now - info.at > STALE_MS) return true;
    if (typeof info.pid === "number" && !alive(info.pid)) return true;
    return false;
  } catch {
    try {
      // Lock directory created without a readable owner file (e.g. abrupt crash before writeFileSync).
      return now - statSync(lockDir).mtimeMs > 10_000;
    } catch {
      return false;
    }
  }
}

export function createMergeLock(repo: string, root = join(homedir(), ".cache/agent-autoloop-delivery-locks")) {
  const safe = repo.toLowerCase().replace(/[^a-z0-9._-]+/g, "--");
  const lockDir = join(root, `${safe}.lock`);
  const ownerFile = join(lockDir, "owner.json");
  return async <T>(fn: () => Promise<T>, signal?: { deadline?: number }): Promise<T> => {
    mkdirSync(root, { recursive: true });
    let acquired = false;
    while (!acquired) {
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (isStale(lockDir, ownerFile, Date.now())) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
        if (signal?.deadline && Date.now() > signal.deadline) {
          throw new Error("等待同仓库合并队列超时，稍后重试");
        }
        await setTimeout(RETRY_MS);
      }
    }
    try {
      return await fn();
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  };
}
