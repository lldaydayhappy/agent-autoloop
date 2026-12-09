// An agent can name a fallback: another agent that takes its work while it is held at its usage limit. Seen on
// 2026-12-06: Codex used up its week on two machines, and three rounds of maintenance failed within seconds, hour after
// hour, on their way to being given up, while two other agents on the same machines had quota to spare. Failure cases:
// the fallback isn't used and the work waits for the reset anyway; the round that hit the limit waits out the usual
// backoff first; the fallback's go has the number of the go that hit the limit, which a worker takes for the same go (seen
// the same night: the worker read Codex's exit as agy's, took agy for finished while it worked on, and the round was due
// to be done again an hour later); a fallback that is held itself gets the work;
// with all of them held, the round waits for the reset of the one that failed last instead of the first one back; a chain
// that comes back to where it started goes round forever; the agent the rule names doesn't get its work back once it
// resets; a session one agent started is handed to another, or an answer leaves the agent that asked the question while
// that one is free; a review or an answer for the same matter takes a round waiting to try again in its own session to the
// other agent, or the round's merge with one queued meanwhile gives one agent the other's session; work put off to the
// reset of an agent that is given a fallback only then still waits for the reset; the third failure in a row isn't told when
// it is the one handed on; a fallback that isn't a registered agent, or is the agent itself, is taken; the owner is told the work
// waits for the reset when it has gone to a fallback; a reset time already past, or more than a week out, holds the agent anyway.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";
import { invariants } from "../sim/invariants.ts";

const env = { secret: "fallback", publicUrl: "https://hub.test" };
const given = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));
const MINUTE = 60_000;

/** The fixture's agents, all on w1, each with the fallback given here, and its one rule for feedback. */
function rulesWith(fallbacks: Record<string, string>) {
  const agents = Object.fromEntries(
    Object.entries(given.agents).map(([id, agent]) => [
      id,
      { ...(agent as object), worker: "w1", ...(fallbacks[id] && { fallback: fallbacks[id] }) },
    ]),
  );
  const rules = given.rules.filter((rule: { name: string }) => rule.name === "意见");
  return JSON.stringify({ ...given, agents, rules });
}

function hub(fallbacks: Record<string, string> = { a1: "a2", a2: "a3" }) {
  let view = empty();
  let now = Date.UTC(2026, 11, 7, 1, 27);
  const log: Fact[] = [];
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", parseRules(rulesWith(fallbacks), 0, "UTC"));
  let events = 0;
  let claims = 0;
  return {
    act,
    message: (subject = "#1") => act("ingest", "app", { id: `e${++events}`, type: "feedback.new", subject }),
    claim: () => act("claimNext", "w1", `c${++claims}`),
    /** What an agent at its usage limit hands back. */
    limited: (minutes: number) => ({
      outcome: "failed",
      error: "You've hit your usage limit",
      limitedUntil: new Date(now + minutes * MINUTE).toISOString(),
    }),
    pass: (minutes: number) => void (now += minutes * MINUTE),
    at: (minutes: number) => new Date(now + minutes * MINUTE).toISOString(),
    notices: () => rows(view, "cards").filter((card) => card.key.startsWith("limit:")),
    cards: () => rows(view, "cards"),
    question: () => rows(view, "cards").find((card) => card.kind === "ask")!.id,
    check: () => invariants(view, log),
  };
}

test("an agent at its usage limit hands its work to its fallback at once, as a go of its own", () => {
  const it = hub();
  it.message("#1");
  const first = it.claim();
  assert.equal(first.agent.id, "a1");
  it.act("finish", first.run, first.token, { ...it.limited(60), session: "S" });
  const again = it.claim();
  assert.equal(again.run, first.run, "the same round, without waiting");
  assert.deepEqual([again.agent.id, again.session], ["a2", null]);
  assert.notEqual(again.attempt, first.attempt, "a worker tells one go from the next by its number");
  it.message("#2");
  assert.equal(it.claim().agent.id, "a2", "what comes meanwhile goes to the fallback too");
  assert.match(it.notices()[0].text, /替补/);
  it.check();
});

test("the third failure in a row is told even when it is the one handed to a fallback", () => {
  // Told only on the third go: skipped there, a failing fallback was never told at all.
  const it = hub();
  it.message("#1");
  let job = it.claim();
  it.act("finish", job.run, job.token, { outcome: "failed", error: "超时" });
  it.pass(5);
  job = it.claim();
  it.act("finish", job.run, job.token, { outcome: "failed", error: "超时" });
  it.pass(10);
  job = it.claim();
  assert.equal(job.agent.id, "a1");
  it.act("finish", job.run, job.token, it.limited(60));
  assert.equal(it.claim().agent.id, "a2", "handed on at once");
  const told = it.cards().find((card) => card.key === `run:${job.run}:failing`);
  assert.match(
    told?.text ?? "",
    /连续 3 次自动处理没跑完（卡在：.*），已交给替补马上接着做/,
    "the owner hears of three in a row",
  );
  it.check();
});

test("a held fallback is passed over, and with all of them held the round waits for the first one back", () => {
  // Round in a ring: a chain that comes back to where it started stops there.
  const it = hub({ a1: "a2", a2: "a3", a3: "a1" });
  it.message("#1");
  let job = it.claim();
  const round = job.run;
  it.act("finish", job.run, job.token, it.limited(60));
  job = it.claim();
  assert.equal(job.agent.id, "a2");
  it.act("finish", job.run, job.token, it.limited(30));
  job = it.claim();
  assert.equal(job.agent.id, "a3", "the next one in line");
  it.act("finish", job.run, job.token, it.limited(90));
  assert.equal(it.claim(), null, "all held");
  it.pass(30);
  it.act("tick");
  job = it.claim();
  assert.deepEqual([job?.run, job?.agent.id], [round, "a2"], "the first one back takes it");
  it.check();
});

test("the agent a rule names gets its work back once it resets", () => {
  const it = hub();
  it.message("#1");
  let job = it.claim();
  it.act("finish", job.run, job.token, it.limited(60));
  job = it.claim();
  it.act("finish", job.run, job.token, { outcome: "done", session: "T" });
  it.pass(60);
  it.act("tick");
  it.message("#2");
  assert.equal(it.claim().agent.id, "a1");
  assert.equal(it.notices()[0].state, "closed");
  it.check();
});

test("an answer goes on in the session of the agent that asked while that one is free, and elsewhere starts anew", () => {
  const ask = [{ title: "选哪个", text: "x", options: ["甲", "乙"] }];
  /** a1 is held for an hour, and a2 asks a question in its session T. */
  const asking = () => {
    const it = hub();
    it.message("#1");
    let job = it.claim();
    it.act("finish", job.run, job.token, it.limited(60));
    job = it.claim();
    it.act("finish", job.run, job.token, { outcome: "done", session: "T", ask });
    return it;
  };
  const back = asking();
  back.pass(60);
  back.act("tick");
  back.act("answer", back.question(), { choice: 0 });
  const going = back.claim();
  assert.deepEqual([going.agent.id, going.session], ["a2", "T"], "a1 is back, but the question was a2's");
  back.check();
  const held = asking();
  held.message("#2");
  const other = held.claim();
  held.act("finish", other.run, other.token, held.limited(60));
  held.act("answer", held.question(), { choice: 0 });
  const anew = [held.claim(), held.claim()].find((job) => job?.context.events[0].type === "card.answered");
  assert.deepEqual([anew?.agent.id, anew?.session], ["a3", null], "a2 is held too: the next one free starts anew");
  held.check();
});

test("a session goes on only with the agent that has it", () => {
  /** a2, standing in while a1 is held, sets a review in its session T; a1 is back and starts on the same matter. */
  const reviewing = () => {
    const it = hub({ a1: "a2" });
    it.message("#1");
    let job = it.claim();
    it.act("finish", job.run, job.token, it.limited(60));
    job = it.claim();
    const later = [{ key: "k", at: it.at(75), about: "再看一眼" }];
    it.act("finish", job.run, job.token, { outcome: "done", session: "T", later });
    it.pass(61);
    it.act("tick");
    it.message("#1");
    job = it.claim();
    assert.equal(job.agent.id, "a1");
    return { it, job };
  };
  // The review comes due while a1's round waits to try again in its own session S.
  const waiting = reviewing();
  waiting.it.act("started", waiting.job.run, waiting.job.token, { session: "S" });
  waiting.it.act("finish", waiting.job.run, waiting.job.token, { outcome: "failed", error: "超时", session: "S" });
  waiting.it.pass(15);
  waiting.it.act("tick");
  const again = waiting.it.claim();
  assert.deepEqual([again?.agent.id, again?.session], ["a1", "S"], "the round stays a1's, in its own session");
  waiting.it.check();
  // It comes due while a1's round runs, and that round breaks before it has a session.
  const running = reviewing();
  running.it.pass(15);
  running.it.act("tick");
  running.it.act("finish", running.job.run, running.job.token, { outcome: "failed", error: "启动不了" });
  running.it.pass(6);
  running.it.act("tick");
  const merged = running.it.claim();
  assert.deepEqual([merged?.agent.id, merged?.session], ["a2", "T"], "T goes on with a2, whose it is");
  running.it.check();
  // The same, but the round's session S comes in only with its failure, as from an agent that says it only at the end.
  const late = reviewing();
  late.it.pass(15);
  late.it.act("tick");
  late.it.act("finish", late.job.run, late.job.token, { outcome: "failed", error: "超时", session: "S" });
  late.it.pass(6);
  late.it.act("tick");
  const own = late.it.claim();
  assert.deepEqual([own?.agent.id, own?.session], ["a1", "S"], "S is a1's, and the round goes on in it");
  late.it.check();
});

test("a fallback written while an agent is held takes at once the work put off to its reset", () => {
  const it = hub({});
  it.message("#1");
  const job = it.claim();
  it.act("finish", job.run, job.token, it.limited(3 * 24 * 60));
  assert.equal(it.claim(), null, "put off to the reset");
  it.act("rules", parseRules(rulesWith({ a1: "a2" }), 0, "UTC"));
  const taken = it.claim();
  assert.deepEqual([taken?.run, taken?.agent.id], [job.run, "a2"]);
  it.check();
});

test("a reset time already past, or more than a week out, is a misread and holds nothing", () => {
  // A usage limit resets within a week: a time outside that is read wrong, and holding the agent to it would cost it a
  // week or more of work. The round then goes on like any other failure instead.
  for (const [said, minutes] of [
    ["more than a week out", 9 * 24 * 60],
    ["already past", -60],
  ] as const) {
    const it = hub();
    it.message("#1");
    const job = it.claim();
    it.act("finish", job.run, job.token, it.limited(minutes));
    assert.deepEqual(it.notices(), [], `${said}: a misread time puts no hold on a1, so the owner is told nothing`);
    assert.equal(it.claim(), null, `${said}: the round waits the usual backoff, not a reset`);
    it.pass(5);
    const again = it.claim();
    assert.deepEqual(
      [again?.run, again?.agent.id],
      [job.run, "a1"],
      `${said}: it goes back to a1 itself, not to its fallback`,
    );
    it.check();
  }
});

test("a fallback has to be another registered agent", () => {
  assert.throws(() => parseRules(rulesWith({ a1: "nobody" }), 0, "UTC"), /fallback/);
  assert.throws(() => parseRules(rulesWith({ a1: "a1" }), 0, "UTC"), /fallback/);
});
