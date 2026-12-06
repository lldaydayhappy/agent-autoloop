// The delivery's way to GitHub: the signed-in `gh`, conditional ETag caching (304 = zero rate-limit cost), and bare
// Git objects fetched into a scratch folder.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { DeliveryIO, DeliveryReport } from "./delivery.ts";
import { parseIncludedHttp, readCached, writeCached } from "./etag.ts";
import { createMergeLock } from "./merge-lock.ts";
import { git, liveRelease, releaseRequired, REPO } from "./project.ts";
import { readSharedPolicy, reviewDelivery } from "./review.ts";

const LONGEST_WAIT = 1800000;
// Fast adaptive polling: ETag 304 Not Modified costs zero rate-limit quota, so polling every 5s (then 10s after 2 min)
// cuts check/sync/ship latency by 3-6x without exhausting the 5,000/hr user API budget.
const POLL_FAST = 5_000;
const POLL_STEADY = 10_000;
const FAST_WINDOW = 120_000;
class GitHubHiccup extends Error {}
export function isGitHubHiccup(error: unknown): boolean {
  return error instanceof GitHubHiccup || (error instanceof Error && !!error.cause && isGitHubHiccup(error.cause));
}

export type DeliveryOptions = {
  autoMerge?: boolean;
  toolkit?: string;
  reviewPolicy?: string;
  reviewStatus?: string;
  report?: DeliveryReport;
  mergeLock?: boolean;
  lockDir?: string;
  cacheDir?: string;
};

export function gh(args: string[], input?: object) {
  const stdin = input === undefined ? undefined : JSON.stringify(input);
  try {
    return execFileSync("gh", args, {
      input: stdin,
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    if (stderr && /\bHTTP 5\d\d\b|Something went wrong while executing your query/.test(stderr))
      throw new GitHubHiccup(stderr);
    throw error;
  }
}

function ghGetCached(endpoint: string, cacheDir?: string): { text: string; headers?: Map<string, string> } {
  const cached = readCached(endpoint, cacheDir);
  const args = ["api", endpoint, "--method", "GET", "-i", ...(cached ? ["-H", `If-None-Match: ${cached.etag}`] : [])];
  let raw: string;
  try {
    raw = gh(args);
  } catch (error) {
    // Real `gh api -i` exits with status 1 and stderr `gh: HTTP 304` on 304 Not Modified.
    const err = error as { stdout?: string; stderr?: string };
    const stdout = typeof err.stdout === "string" ? err.stdout.trim() : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    const parsed = stdout ? parseIncludedHttp(stdout) : null;
    if (cached && (parsed?.status === 304 || /\bHTTP\s+304\b/i.test(stderr))) {
      return { text: cached.body, headers: parsed?.headers ?? new Map() };
    }
    throw error;
  }
  const parsed = parseIncludedHttp(raw);
  if (!parsed) return { text: raw };
  if (parsed.status === 304 && cached) return { text: cached.body, headers: parsed.headers };
  const etag = parsed.headers.get("etag");
  const hasNext = /\brel="next"/.test(parsed.headers.get("link") ?? "");
  if (parsed.status >= 200 && parsed.status < 300 && etag && !hasNext) {
    writeCached(endpoint, etag, parsed.body, cacheDir);
  }
  return { text: parsed.body, headers: parsed.headers };
}

export function github(repo: string, cacheDir?: string) {
  if (!REPO.test(repo)) throw new Error("仓库要写成 owner/name");
  return async (path: string, body?: any, method = body === undefined ? "GET" : "POST") => {
    const ready = /^pulls\/(\d+)\/(ready|draft)$/.exec(path);
    if (ready) {
      gh(["pr", "ready", ready[1], "--repo", repo, ...(ready[2] === "draft" ? ["--undo"] : [])]);
      return {};
    }
    const endpoint = `repos/${repo}/${path}`;
    if (method === "GET" && body === undefined) {
      const { text } = ghGetCached(endpoint, cacheDir);
      return text ? JSON.parse(text) : {};
    }
    const text = gh(["api", endpoint, "--method", method, ...(body === undefined ? [] : ["--input", "-"])], body);
    return text ? JSON.parse(text) : {};
  };
}

export function pages(repo: string, path: string, cacheDir?: string): any[] {
  if (!REPO.test(repo)) throw new Error("仓库要写成 owner/name");
  const endpoint = `repos/${repo}/${path}`;
  const { text, headers } = ghGetCached(endpoint, cacheDir);
  if (!headers) {
    // Plain JSON from a non-HTTP shim (or --slurp compatible array).
    const data = text ? JSON.parse(text) : [];
    return Array.isArray(data) ? data.flat() : [];
  }
  const link = headers.get("link") ?? "";
  if (/\brel="next"/.test(link)) {
    return JSON.parse(gh(["api", endpoint, "--paginate", "--slurp"])).flat();
  }
  const data = text ? JSON.parse(text) : [];
  return Array.isArray(data) ? data : [];
}

const commitSha = /^[a-f0-9]{40}$/;
const commitPrefix = /^[a-f0-9]{7,40}$/;

function decoded(file: { content: string }) {
  return JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
}

export function createIO(repo: string, folder: string, options: DeliveryOptions = {}): DeliveryIO {
  const api = github(repo, options.cacheDir);
  const bare = join(folder, "objects.git");
  const started = Date.now();
  let initialized = false;
  const fetched = new Set<string>();
  const localCommit = (sha: string) => {
    if (!initialized || !commitPrefix.test(sha)) return;
    try {
      return git(bare, "rev-parse", "--verify", `${sha}^{commit}`);
    } catch (error) {
      if ((error as { status?: number }).status !== 128) throw error;
    }
  };
  const fetchObjects = (...refs: string[]) => {
    if (!initialized) {
      mkdirSync(bare, { recursive: true });
      git(bare, "init", "--bare", "--template=");
      git(bare, "config", "remote.origin.url", `https://github.com/${repo}.git`);
      initialized = true;
    }
    const missing = refs.filter((ref) => !commitSha.test(ref) || (!fetched.has(ref) && !localCommit(ref)));
    if (missing.length) {
      git(bare, "fetch", "--no-tags", "origin", ...missing);
      missing.filter((ref) => commitSha.test(ref)).forEach((ref) => fetched.add(ref));
    }
  };
  const ancestors = new Map<string, boolean>();
  let reviewer: number | undefined;
  const review: NonNullable<DeliveryIO["review"]> = (pr, config, main) => checkReview(pr, config, main, false);
  const verifyReview: NonNullable<DeliveryIO["verifyReview"]> = (pr, config, main) =>
    checkReview(pr, config, main, true);
  async function checkReview(pr: any, config: Parameters<DeliveryIO["review"]>[1], main: string, verifyOnly: boolean) {
    fetchObjects(main, pr.head.sha);
    const policy = options.reviewPolicy
      ? await readSharedPolicy(options.reviewPolicy, (r) => github(r, options.cacheDir))
      : undefined;
    return reviewDelivery(bare, join(folder, `review-${pr.head.sha}`), main, pr, config, {
      api,
      statuses: (sha) => pages(repo, `commits/${sha}/statuses?per_page=100`, options.cacheDir),
      policy,
      reviewerId: () => (reviewer ??= Number(gh(["api", "user", "--jq", ".id"]))),
      verifyOnly,
      onReview: () => options.report?.("reviewing", pr.head.sha),
    });
  }
  const kit =
    options.toolkit && options.toolkit.toLowerCase() !== repo.toLowerCase()
      ? github(options.toolkit, options.cacheDir)
      : null;
  const mergeLock = options.mergeLock ? createMergeLock(repo, options.lockDir) : undefined;
  return {
    api,
    review,
    verifyReview,
    reviewStatus: options.reviewStatus,
    report: options.report,
    now: Date.now,
    ...(mergeLock && {
      withMergeLock: <T>(fn: () => Promise<T>) => mergeLock(fn, { deadline: started + LONGEST_WAIT }),
    }),
    ...(options.autoMerge && {
      async enableAuto(pr: any) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            gh([
              "pr",
              "merge",
              String(pr.number),
              "--repo",
              repo,
              "--auto",
              "--squash",
              "--match-head-commit",
              pr.head.sha,
            ]);
            return;
          } catch (error) {
            const stderr = String((error as { stderr?: unknown })?.stderr ?? (error as Error)?.message ?? "");
            // GitHub GraphQL rejects enablePullRequestAutoMerge with "unstable status" or "clean status" right after
            // required checks pass or while a just-posted commit status settles: fall back to direct squash merge.
            if (/in (?:unstable|clean) status/i.test(stderr)) {
              try {
                const merged = await api(
                  `pulls/${pr.number}/merge`,
                  { sha: pr.head.sha, merge_method: "squash" },
                  "PUT",
                );
                if (merged?.merged) return;
              } catch (mergeError) {
                const msg = String(
                  (mergeError as { stderr?: unknown })?.stderr ?? (mergeError as Error)?.message ?? "",
                );
                if (attempt < 2 && /Required status check|not mergeable|unstable|Base branch was modified/i.test(msg)) {
                  await setTimeout(2_000);
                  continue;
                }
                if (attempt === 2) throw mergeError;
              }
              if (attempt < 2) {
                await setTimeout(2_000);
                continue;
              }
            }
            throw error;
          }
        }
      },
    }),
    ...(kit && {
      async verifyTools(head: string) {
        const installed = decoded(await api(`contents/ops/delivery/kit.json?ref=${head}`)).kit;
        const main = (await kit("git/ref/heads/main")).object.sha;
        const latest = (await kit(`commits?sha=${main}&path=delivery&per_page=1`))[0]?.sha;
        if (!commitSha.test(installed ?? "") || !commitSha.test(latest ?? ""))
          throw new Error("无法识别项目安装的交付工具或工具仓库 main 上的版本");
        const includes = async (base: string, head: string) =>
          base === head || ["ahead", "identical"].includes((await kit(`compare/${base}...${head}`)).status);
        if ((await includes(installed, main)) && (await includes(latest, installed))) return null;
        return `ops/delivery/ 装的是 ${options.toolkit} ${installed.slice(0, 12)}，不是 main 上的最新版（交付工具最近一次改在 ${latest.slice(0, 12)}）。请重新安装并提交后再交付。`;
      },
    }),
    async merge(pr, config) {
      if (config.admin_merge.includes(pr.user.login)) {
        const number = String(pr.number);
        gh(["pr", "merge", number, "--repo", repo, "--squash", "--admin", "--match-head-commit", pr.head.sha]);
        return;
      }
      const result = await api(`pulls/${pr.number}/merge`, { sha: pr.head.sha, merge_method: "squash" }, "PUT");
      if (!result.merged) throw new Error("GitHub 没有接受合并");
    },
    async disableAuto(number) {
      gh(["pr", "merge", String(number), "--repo", repo, "--disable-auto"]);
    },
    prepareShip() {
      // Every older Ship run would otherwise consume a compare request, even when the exact merge is already live.
      fetchObjects("refs/heads/main");
    },
    async contains(base, head) {
      if (base === head) return true;
      const key = `${base}:${head}`;
      if (!ancestors.has(key)) {
        if (initialized && commitPrefix.test(base) && commitPrefix.test(head)) {
          try {
            git(bare, "merge-base", "--is-ancestor", base, head);
            ancestors.set(key, true);
            return true;
          } catch (error) {
            const status = (error as { status?: number }).status;
            // All objects in this scratch repository are fetched with their full history.
            if (status === 1) {
              ancestors.set(key, false);
              return false;
            }
            if (status !== 128) throw error;
          }
        }
        const { status } = await api(`compare/${base}...${head}`);
        ancestors.set(key, ["ahead", "identical"].includes(status));
      }
      return ancestors.get(key)!;
    },
    async releaseRequired(base, head, patterns) {
      let full;
      try {
        full = localCommit(base) ?? (base.length < 40 ? (await api(`commits/${base}`)).sha : base);
        fetchObjects(full, head);
      } catch (error) {
        if (isGitHubHiccup(error)) throw error;
        return true;
      }
      return releaseRequired(bare, full, head, patterns);
    },
    live: liveRelease,
    async wait() {
      const elapsed = Date.now() - started;
      if (elapsed > LONGEST_WAIT) throw new Error("等待超过半小时，保留远端状态，稍后继续核实");
      await setTimeout(elapsed < FAST_WINDOW ? POLL_FAST : POLL_STEADY);
    },
  };
}
