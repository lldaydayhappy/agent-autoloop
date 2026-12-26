// Each decision edits only this overlay. Keep every intermediate change, in order, for the fact log.
import type { Environment } from "./credentials.ts";
import type { Change, Row, Table, View } from "./evolve.ts";
import { ruleOf, type Rules } from "./rules.ts";

export const NOT_TRYING = { tries: 0, first_try_at: null, not_before: null };
export const NOT_DELIVERED: Row = { version: 0, ref: null, ...NOT_TRYING, error: null, given_up: 0 };

export const nulls = (...names: string[]) => Object.fromEntries(names.map((name) => [name, null]));
const CARD_BASICS = { text: "", options: "[]", recommend: null, about: "", state: "open", fyi: 0, quiet: 0 };
const DEFAULTS: Partial<Record<Table, Row>> = {
  runs: {
    attempts: 0,
    ...nulls("claim", "issued", "last_issued", "last_result", "last_answer", "cancel_at", "resume", "session", "link"),
    ...nulls("claimed_at", "seen_at", "finished_at", "summary", "error", "usage"),
  },
  cards: {
    ...CARD_BASICS,
    ...nulls("choice", "answer", "by", "result", "rule"),
    lane: "",
    ...nulls("grp", "source", "agent", "session", "run_id", "answer_event"),
    version: 1,
    ...nulls("decided_at", "closed_at"),
  },
  deliveries: NOT_DELIVERED,
};

/** One input being decided: what holds throughout, and the view with its changes so far. */
export type Draft = {
  seq: number;
  now: number;
  at: string;
  env: Environment;
  rules: Rules;
  view: View;
  changes: Change[];
};

function record<T extends Row | null>(draft: Draft, table: Table, key: string | number, row: T): T {
  const change = { table, key: String(key), row };
  draft.changes.push(change);
  draft.view.set(table, change.key, row);
  return row;
}

export const remove = (draft: Draft, table: Table, key: string | number) => record(draft, table, key, null);

export const put = (draft: Draft, table: Table, key: string | number, fields: Row) =>
  record(draft, table, key, { ...DEFAULTS[table], ...draft.view.get(table, key), ...fields });

export function add(draft: Draft, table: Table, fields: Row) {
  const id = (draft.view.next[table] ?? 0) + 1;
  return put(draft, table, id, { ...fields, id });
}

export const ruleNamed = (draft: Draft, name: string) => ruleOf(draft.rules, name);

export const threadOf = (run: Row) => ({ rule: run.rule, lane: run.lane, grp: run.grp });
