import assert from "node:assert/strict";
import test from "node:test";
import type { CoachInferenceEngine, CoachInferenceRequest, PublishedCoachDecision, RejectedCoachResponse } from "../src/coach/types.ts";
import type { DetectedGameEvent } from "../src/events/types.ts";
import { CoachScheduler } from "../src/scheduler/coach-scheduler.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

interface PendingInference {
  request: CoachInferenceRequest;
  resolve: (value: string) => void;
  reject: (reason?: unknown) => void;
}
interface CallWaiter {
  count: number;
  resolve: () => void;
}


class FakeEngine implements CoachInferenceEngine {
  readonly modelLabel = "fake/test";
  readonly calls: PendingInference[] = [];
  abortCount = 0;
  readonly #callWaiters: CallWaiter[] = [];


  prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    this.calls.push({ request, resolve, reject });
    this.#notifyCallWaiters();
    onTextDelta("{");
    return promise;
  }

  waitForCalls(count: number): Promise<void> {
    if (this.calls.length >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#callWaiters.push({ count, resolve });
    return promise;
  }

  #notifyCallWaiters(): void {
    for (let index = this.#callWaiters.length - 1; index >= 0; index--) {
      const waiter = this.#callWaiters[index];
      if (!waiter || this.calls.length < waiter.count) continue;
      this.#callWaiters.splice(index, 1);
      waiter.resolve();
    }
  }

  async abort(): Promise<void> {
    this.abortCount++;
    this.calls.at(-1)?.reject(new Error("aborted"));
  }

  async dispose(): Promise<void> {}
}

function state(version: number, hpPct = 100): SemanticGameState {
  return {
    version,
    map: { matchId: "42", state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", paused: false },
    me: {
      hero: "meepo",
      internalName: "npc_dota_hero_meepo",
      team: 2,
      level: 10,
      alive: true,
      respawnSeconds: 0,
      hp: hpPct * 10,
      maxHp: 1_000,
      hpPct,
      mana: 500,
      maxMana: 500,
      manaPct: 100,
      position: { x: 0, y: 0 },
      statuses: [],
      abilities: [],
      items: [],
    },
    visibleMinimapHeroes: [],
    minimapObjectCount: 0,
    sourceEvents: [],
  };
}

function event(version: number, priority: "P0" | "P1", summary: string): DetectedGameEvent {
  return { id: `${version}:${priority}`, kind: "PLAYER_HP_SPIKE_DOWN", priority, stateVersion: version, observedAtMs: version, summary, facts: {} };
}


const validDecision = JSON.stringify({
  decision: "FIGHT",
  action: "retreat",
  speak: "Back now",
  horizonSeconds: 4,
  urgency: "critical",
});

test("urgent state preempts macro inference and publishes only fresh advice", async () => {
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const rejected: RejectedCoachResponse[] = [];
  const decisionReady = Promise.withResolvers<void>();
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: (decision) => {
      decisions.push(decision);
      decisionReady.resolve();
    },
    onRejected: (response) => rejected.push(response),
  });

  scheduler.observe(state(1), []);
  scheduler.requestPeriodic();
  await engine.waitForCalls(1);
  scheduler.observe(state(2, 60), [event(2, "P0", "HP collapsed")]);

  await engine.waitForCalls(2);
  assert.equal(engine.abortCount, 1);
  assert.equal(engine.calls[1]?.request.state.version, 2);
  engine.calls[1]?.resolve(validDecision);
  await decisionReady.promise;

  assert.equal(decisions[0]?.stateVersion, 2);
  assert.equal(decisions[0]?.trigger.priority, "P0");
  assert.equal(rejected[0]?.reason, "aborted");
  await scheduler.dispose();
});

test("new critical version rejects an older same-priority response", async () => {
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const rejected: RejectedCoachResponse[] = [];
  const decisionReady = Promise.withResolvers<void>();
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: (decision) => {
      decisions.push(decision);
      decisionReady.resolve();
    },
    onRejected: (response) => rejected.push(response),
  });

  scheduler.observe(state(1), []);
  scheduler.observe(state(2, 70), [event(2, "P0", "Enemy jumped")]);
  await engine.waitForCalls(1);
  scheduler.observe(state(3, 40), [event(3, "P0", "More damage")]);
  engine.calls[0]?.resolve(validDecision);

  await engine.waitForCalls(2);
  assert.equal(rejected[0]?.reason, "stale");
  assert.equal(decisions.length, 0);
  engine.calls[1]?.resolve(validDecision);
  await decisionReady.promise;
  assert.equal(decisions[0]?.stateVersion, 3);
  await scheduler.dispose();
});

test("keeps a fresh macro plan without paying for repeated periodic calls", async () => {
  const engine = new FakeEngine();
  const decisionReady = Promise.withResolvers<void>();
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: () => decisionReady.resolve(),
  });
  scheduler.observe(state(1), []);
  scheduler.requestPeriodic();
  await engine.waitForCalls(1);
  engine.calls[0]?.resolve(JSON.stringify({
    decision: "WARNING",
    action: "farm_radiant_triangle_avoid_axe_blink",
    speak: "Axe can blink-call you from fog. Farm behind vision.",
    horizonSeconds: 45,
    urgency: "normal",
  }));
  await decisionReady.promise;

  scheduler.observe(state(2), []);
  scheduler.requestPeriodic();
  assert.equal(engine.calls.length, 1);
  await scheduler.dispose();
});

test("does not publish a no-change response", async () => {
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: (decision) => decisions.push(decision),
  });
  scheduler.observe(state(1), []);
  scheduler.requestPeriodic();
  await engine.waitForCalls(1);
  engine.calls[0]?.resolve(JSON.stringify({
    decision: "NO_CHANGE",
    action: "retain_current_plan",
    speak: "",
    horizonSeconds: 45,
    urgency: "low",
  }));
  await scheduler.dispose();
  assert.deepEqual(decisions, []);
});
