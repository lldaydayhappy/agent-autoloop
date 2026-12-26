// Execute one reviewer against a plain-text snapshot. The PR itself never becomes a checkout.
import { commandLine } from "../../host/command.ts";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Reviewer } from "./project.ts";
import { inTheApp } from "../codex/agent.ts";
import { findProgram, tail } from "../../worker/agents.ts";
import { DEFAULT_MODEL } from "./review-policy.ts";
import {
  clearReviewSlot,
  prepareSnapshotDir,
  readReviewSession,
  reviewSlotDir,
  saveReviewSession,
} from "./review-sessions.ts";

/** High and medium findings are listed for the lead developer's decision; low findings are reference only. */
export type Finding = { level: "high" | "medium" | "low"; title: string; how: string; text: string };
// 挡上线 and 建议 are the levels review.command was documented to print before 1.12.0. They are deprecated, read as
// high and low so existing reviewer commands keep working, and go away in the next major version.
const LEVELS: Record<string, Finding["level"]> = { 高: "high", 中: "medium", 低: "low", 挡上线: "high", 建议: "low" };
export const isActionable = (finding: Finding) => finding.level === "high" || finding.level === "medium";

export function parseReview(text: string): Finding[] {
  const value = JSON.parse(text);
  const filled = (field: unknown) => typeof field === "string" && field.trim();
  const wellFormed = (finding: any) =>
    finding &&
    Object.hasOwn(LEVELS, finding.level) &&
    filled(finding.title) &&
    filled(finding.how) &&
    filled(finding.text);
  if (!value || !Array.isArray(value.findings) || !value.findings.every(wellFormed)) {
    throw new Error("审查没有交回可读的 findings 列表，或有一条没写级别和怎么发生");
  }
  return value.findings.map(({ level, title, how, text }: any) => ({ level: LEVELS[level], title, how, text }));
}

export function codexCommand(
  output: string,
  effort: string,
  model = DEFAULT_MODEL,
  options: { ephemeral?: boolean; resume?: string } = {},
) {
  const common = [
    "--ignore-user-config",
    "--disable",
    "memories",
    "--skip-git-repo-check",
    "-m",
    model,
    "-c",
    `model_reasoning_effort="${effort}"`,
    "-c",
    'approval_policy="never"',
    "-c",
    'default_permissions="review"',
    "-c",
    'permissions.review.filesystem={":minimal"="read",":workspace_roots"={"."="read"}}',
    "-o",
    output,
  ];
  if (options.resume) {
    // `codex exec resume` takes sandbox_mode as config rather than `--sandbox`.
    return ["exec", "resume", ...common, "-c", 'sandbox_mode="read-only"', options.resume, "-"];
  }
  return ["exec", ...(options.ephemeral !== false ? ["--ephemeral"] : []), "--sandbox", "read-only", ...common, "-"];
}

const MAX_FILE_BYTES = 512 * 1024;
const SKIP_EXTENSIONS =
  /\.(?:png|jpe?g|webp|gif|ico|bmp|tiff?|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|bz2|xz|7z|wasm|db|sqlite3?|mp[34]|mov|avi|wav|ogg|exe|dll|so|dylib|class|jar|pyc)$/i;
const SKIP_BASENAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock"]);

function isSafeRelPath(rel: string) {
  if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((part) => part && part !== "." && part !== ".." && part !== ".git");
}

function shouldExportFile(rel: string, size: number) {
  if (!isSafeRelPath(rel) || size > MAX_FILE_BYTES) return false;
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  if (SKIP_BASENAMES.has(base) || SKIP_EXTENSIONS.test(base)) return false;
  return true;
}

/** Export plain, non-executable text blobs from a git tree into `dest`. Symlinks, submodules, and binaries are skipped. */
function exportTreeText(
  bare: string,
  treeish: string,
  dest: string,
  options: { paths?: string[]; maxBytes: number; maxFiles: number },
) {
  if (options.paths && !options.paths.length) return;
  const lsArgs = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotePath=false",
    "ls-tree",
    "-r",
    "-l",
    "-z",
    treeish,
    ...(options.paths ? ["--", ...options.paths] : []),
  ];
  const raw = execFileSync("git", lsArgs, {
    cwd: bare,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const selected: { sha: string; path: string }[] = [];
  let budget = options.maxBytes;
  let offset = 0;
  while (offset < raw.length && selected.length < options.maxFiles) {
    const nul = raw.indexOf(0, offset);
    const slice = raw.subarray(offset, nul < 0 ? raw.length : nul);
    offset = nul < 0 ? raw.length : nul + 1;
    if (!slice.length) continue;
    const tab = slice.indexOf(9);
    if (tab < 0) continue;
    const meta = slice.subarray(0, tab).toString("utf8").trim().split(/\s+/);
    const rel = slice.subarray(tab + 1).toString("utf8");
    const [mode, type, sha, sizeText] = meta;
    // Regular files only: never materialize symlinks (120000) or gitlinks (160000).
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    const size = Number(sizeText);
    if (!Number.isFinite(size) || size < 0 || !shouldExportFile(rel, size) || size > budget) continue;
    selected.push({ sha, path: rel });
    budget -= size;
  }
  if (!selected.length) return;
  const batchInput = selected.map((entry) => entry.sha).join("\n") + "\n";
  const out = execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "cat-file", "--batch"],
    {
      cwd: bare,
      input: batchInput,
      maxBuffer: options.maxBytes + 8 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let cursor = 0;
  for (const entry of selected) {
    const nl = out.indexOf(10, cursor);
    if (nl < 0) break;
    const header = out.subarray(cursor, nl).toString("utf8");
    cursor = nl + 1;
    const match = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!match) continue;
    const size = Number(match[1]);
    const content = out.subarray(cursor, cursor + size);
    cursor += size + 1; // trailing newline emitted by cat-file --batch
    // Skip binary blobs containing NUL bytes.
    if (content.subarray(0, Math.min(content.length, 8192)).includes(0)) continue;
    const target = join(dest, entry.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { mode: 0o644 });
  }
}

// A change of a few thousand lines read in depth takes longer than ten minutes; a limit under that ends every retry the
// same way, from the start, while the project's one delivery slot waits. The round itself has two hours.
export const REVIEW_MINUTES = 30;
const SESSION_ID_RE = /^session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/im;
const SESSION_GONE_RE = /session.*not found|no (?:recorded |matching )?session|thread.*not found|unknown session/i;

function execReviewerProcess(
  argv: string[],
  snapshotDir: string,
  changesFile: string,
  prompt: string,
  extraEnv?: Record<string, string>,
) {
  const args = argv.slice(1).map((arg) => arg.replaceAll("{input}", changesFile));
  const child = execFile(...commandLine([argv[0], ...args]), {
    cwd: snapshotDir,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    timeout: REVIEW_MINUTES * 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  // A reviewer can stop before it reads its prompt, and a long one then fails the write. An error nobody listens for would
  // end this whole run; the exit code and stderr already say why the review didn't happen.
  child.stdin!.on("error", () => {});
  child.stdin!.end(prompt);
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) =>
      code === 0
        ? resolve({ stdout, stderr })
        : reject(
            Object.assign(
              new Error(
                signal && child.killed
                  ? `审查超过 ${REVIEW_MINUTES} 分钟没有完成，已停止`
                  : `审查没有完成：${tail(stderr, 1000)}`,
              ),
              { stderr },
            ),
          ),
    );
  });
}

export async function runReviewer(
  bare: string,
  snapshot: string,
  reviewer: Reviewer,
  effort: string,
  input: { diff: string; prompt: string; main: string; head: string; changedPaths: string[] },
  session: {
    repo: string;
    prNumber: number;
    slot: string;
    sessionDir?: string;
    policyCovered: boolean;
    sessionEffort: string;
  },
) {
  const { command, model = DEFAULT_MODEL } = reviewer;
  const { repo, prNumber, slot, sessionDir, policyCovered, sessionEffort } = session;
  const persist = Boolean(sessionDir);
  const saved = persist && policyCovered ? readReviewSession(repo, prNumber, slot, sessionDir) : null;
  // A light recheck keeps the original session depth for the next lookup.
  const previous = saved && (command || saved.model === model) && saved.effort === sessionEffort ? saved : null;
  const snapshotDir =
    previous?.snapshotDir ?? (persist ? reviewSlotDir(repo, prNumber, slot, sessionDir) : join(snapshot, slot));
  prepareSnapshotDir(snapshotDir);
  const changesFile = join(snapshotDir, "changes.txt");
  writeFileSync(changesFile, input.diff, { mode: 0o644 });
  exportTreeText(bare, input.main, join(snapshotDir, "main"), { maxBytes: 30 * 1024 * 1024, maxFiles: 5000 });
  exportTreeText(bare, input.head, join(snapshotDir, "changed"), {
    paths: input.changedPaths,
    maxBytes: 10 * 1024 * 1024,
    maxFiles: 500,
  });
  const output = join(snapshotDir, "review.json");
  const run = (resume?: string) => {
    const argv = command ?? [
      findProgram("codex", inTheApp),
      ...codexCommand(output, effort, model, { ephemeral: !persist, resume }),
    ];
    const env = command
      ? { AGENT_REVIEW_DIR: snapshotDir, ...(resume ? { AGENT_REVIEW_RESUME: resume } : {}) }
      : undefined;
    return execReviewerProcess(argv, snapshotDir, changesFile, input.prompt, env);
  };
  let result;
  let activeResume = previous?.sessionId;
  try {
    result = await run(activeResume);
  } catch (error) {
    // If a persisted session was rotated or removed on disk, clear it and run a clean turn in the same snapshot dir.
    const errText = `${(error as { stderr?: string }).stderr ?? ""}\n${(error as Error).message ?? ""}`;
    if (!activeResume || command || !SESSION_GONE_RE.test(errText)) throw error;
    if (repo && prNumber !== undefined) {
      clearReviewSlot(repo, prNumber, slot, sessionDir);
    }
    activeResume = undefined;
    result = await run();
  }
  const sid = activeResume ?? SESSION_ID_RE.exec(result.stderr)?.[1];
  if (persist && sid && repo && prNumber !== undefined) {
    saveReviewSession(repo, prNumber, slot, { sessionId: sid, model, effort: sessionEffort, snapshotDir }, sessionDir);
  }
  return parseReview(command ? result.stdout : readFileSync(output, "utf8"));
}
