// One decision, one draft and at most one fact. Time and secrets come in as arguments.
import { cardInputs } from "./cards.ts";
import type { Environment } from "./credentials.ts";
import { put, remove, type Draft } from "./draft.ts";
import { deadlines } from "./due.ts";
import { InputError } from "./errors.ts";
import { answer, ingest } from "./events.ts";
import { iso, keyOf, rows, type Fact, type View } from "./evolve.ts";
import { configuration } from "./query.ts";
import { runInputs } from "./runs.ts";
import { scheduleInputs } from "./schedule.ts";

export type Input = { type: string; args: any[] };

export function decide(view: View, input: Input, now: number, env: Environment): { facts: Fact[]; value: any } {
  const { type, args } = input;
  if (!Object.hasOwn(HANDLERS, type)) throw new InputError(`不认识的输入：${type}`);
  const rules = configuration(view);
  const draft: Draft = { view: view.fork(), seq: view.seq + 1, now, at: iso(now), env, rules, changes: [] };
  const value = HANDLERS[type](draft, ...args);
  // With nothing changed nothing new can come due, and what only the clock changes has a deadline of its own to bring a tick.
  if (!draft.changes.length && type !== "tick") return { facts: [], value };
  const due = deadlines(draft.view, now);
  const previous = new Map(rows(draft.view, "due").map((row) => [keyOf("due", row), row]));
  for (const [key, row] of Object.entries(due)) {
    if (JSON.stringify(previous.get(key)) !== JSON.stringify(row)) put(draft, "due", key, row);
  }
  for (const key of previous.keys()) if (!due[key]) remove(draft, "due", key);
  const { changes, seq } = draft;
  return { facts: changes.length ? [{ version: 1, seq, at: now, type, changes }] : [], value };
}

/** Every input there is, each with its arguments named. What one returns is what the caller is told. */
const HANDLERS: Record<string, (draft: Draft, ...args: any[]) => unknown> = {
  key: (draft, kind, name, hash) =>
    void put(draft, "keys", `${kind}:${name}`, { kind, name, hash, created_at: draft.at }),
  removeKey: (draft, kind, name) => {
    if (!draft.view.get("keys", `${kind}:${name}`)) return false;
    remove(draft, "keys", `${kind}:${name}`);
    return true;
  },
  ingest: (draft, source, given) => ingest(draft, source, given, true),
  answer,
  ...cardInputs,
  ...runInputs,
  ...scheduleInputs,
};
