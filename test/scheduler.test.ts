import assert from "node:assert/strict";
import test from "node:test";
import type { CoachInferenceEngine, CoachInferenceRequest, CoachInferenceResult, CoachInferenceUsage, CombatReadinessAssessment, PublishedCoachDecision, RejectedCoachResponse } from "../src/coach/types.ts";
import type { DetectedGameEvent, GameEventKind } from "../src/events/types.ts";
import { CoachScheduler } from "../src/scheduler/coach-scheduler.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

interface PendingInference {
  request: CoachInferenceRequest;
  resolve: (value: string, usage?: CoachInferenceUsage, combatReadiness?: CombatReadinessAssessment) => void;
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


  prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<CoachInferenceResult> {
    const { promise, resolve, reject } = Promise.withResolvers<CoachInferenceResult>();
    this.calls.push({
      request,
      resolve: (text, usage = {
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 1,
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
        totalTokens: 18,
        costUsd: 0.01,
        premiumRequests: 0,
      }, combatReadiness) => resolve({ text, usage, combatReadiness }),
      reject,
    });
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
      permanentBuffs: [],
      abilities: [],
      items: [],
    },
    visibleMinimapHeroes: [],
    knownEnemies: [],
    recentEnemyDeaths: [],
    laneSafety: {
      alliedCreepsNearby: 0,
      enemyCreepsNearby: 0,
      enemyTeleportThreat: false,
      towerDiveRisk: false,
      unsupportedPush: false,
    },
    minimapObjectCount: 0,
    sourceEvents: [],
  };
}

function event(version: number, kind: GameEventKind, priority: "P0" | "P1", summary: string): DetectedGameEvent {
  return {
    id: `${version}:${kind}`,
    kind,
    priority,
    stateVersion: version,
    observedAtMs: version,
    summary,
    facts: {
      hero: "axe",
      ...(kind === "ENEMY_LANE_CHANGED" ? { fromLane: "top", toLane: "mid", enteredPlayerLane: true, distance: 500 } : {}),
    },
  };
}

function draftState(version: number, enemyPicks: string[] = ["axe"]): SemanticGameState {
  const result = state(version);
  result.map.state = "DOTA_GAMERULES_STATE_HERO_SELECTION";
  result.draft = {
    activeTeam: 2,
    isPick: true,
    picks: [
      { type: "pick", team: 2, order: 0, hero: "meepo" },
      ...enemyPicks.map((hero, order) => ({ type: "pick" as const, team: 3 as const, order, hero })),
    ],
    bans: [],
  };
  return result;
}

const validDecision = JSON.stringify({
  decision: "FIGHT",
  action: "retreat_then_farm_safe_triangle",
  speak: "Retreat, then farm triangle; Axe can Blink Call.",
  horizonSeconds: 30,
  urgency: "critical",
  threat: { hero: "Axe", danger: "Blink Call starts a lethal chain" },
  opportunity: null,
  itemPlan: null,
  lanePlan: null,
});

const noChangeDecision = (horizonSeconds: number) => JSON.stringify({
  decision: "NO_CHANGE",
  action: "retain_current_plan",
  speak: "",
  horizonSeconds,
  urgency: "low",
  threat: null,
  opportunity: null,
  itemPlan: null,
  lanePlan: null,
});

const draftDecision = JSON.stringify({
  decision: "ACT",
  action: "pick_abaddon",
  speak: "Pick Abaddon to protect Meepo.",
  horizonSeconds: 18,
  urgency: "normal",
  threat: null,
  opportunity: null,
  itemPlan: null,
  lanePlan: null,
});

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("P0 aborts stale macro inference without buying a replacement, while a lane rotation requests P1", async () => {
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const rejected: RejectedCoachResponse[] = [];
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: (decision) => decisions.push(decision),
    onRejected: (response) => rejected.push(response),
  });

  scheduler.observe(state(1), []);
  scheduler.requestPeriodic();
  await engine.waitForCalls(1);
  scheduler.observe(state(2, 60), [event(2, "ENEMY_BECAME_VISIBLE", "P0", "Axe appeared nearby")]);
  await settle();
  assert.equal(engine.abortCount, 1);
  assert.equal(engine.calls.length, 1);
  assert.equal(rejected[0]?.reason, "aborted");

  scheduler.observe(state(3, 60), [event(3, "ENEMY_LANE_CHANGED", "P1", "Axe entered mid")]);
  await engine.waitForCalls(2);
  assert.equal(engine.calls[1]?.request.trigger.priority, "P1");
  engine.calls[1]?.resolve(validDecision);
  await settle();
  assert.equal(decisions[0]?.stateVersion, 3);
  await scheduler.dispose();
});

test("post-danger reassessment enters inference only as P2", async () => {
  const engine = new FakeEngine();
  const scheduler = new CoachScheduler(engine, { matchId: "42", onDecision: () => {} });
  scheduler.observe(state(1), [event(1, "ENEMY_BECAME_VISIBLE", "P0", "Axe appeared nearby")]);
  assert.equal(engine.calls.length, 0);
  scheduler.requestManual("Post-danger strategic reassessment");
  await engine.waitForCalls(1);
  assert.equal(engine.calls[0]?.request.trigger.priority, "P2");
  engine.calls[0]?.resolve(validDecision);
  await settle();
  await scheduler.dispose();
});

test("gates periodic evaluations by the active 25–40 second macro horizon", async () => {
  let now = 0;
  const engine = new FakeEngine();
  const scheduler = new CoachScheduler(engine, { matchId: "42", now: () => now, onDecision: () => {} });
  scheduler.observe(state(1), []);
  scheduler.requestPeriodic();
  await engine.waitForCalls(1);
  engine.calls[0]?.resolve(validDecision);
  await settle();

  now = 29_999;
  scheduler.observe(state(2), []);
  scheduler.requestPeriodic();
  assert.equal(engine.calls.length, 1);
  now = 30_000;
  scheduler.requestPeriodic();
  await engine.waitForCalls(2);
  engine.calls[1]?.resolve(noChangeDecision(30));
  await settle();

  now = 59_999;
  scheduler.requestPeriodic();
  assert.equal(engine.calls.length, 2);
  now = 60_000;
  scheduler.requestPeriodic();
  await engine.waitForCalls(3);
  engine.calls[2]?.resolve(noChangeDecision(15));
  await settle();
  await scheduler.dispose();
});

test("suppresses unchanged draft frames and retries invalid signatures after 15 seconds", async () => {
  let now = 0;
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const rejected: RejectedCoachResponse[] = [];
  const scheduler = new CoachScheduler(engine, {
    matchId: "draft",
    now: () => now,
    onDecision: (decision) => decisions.push(decision),
    onRejected: (response) => rejected.push(response),
  });

  scheduler.observe(draftState(1), []);
  await engine.waitForCalls(1);
  assert.equal(engine.calls[0]?.request.trigger.reason, "Draft recommendation");
  scheduler.observe(draftState(2), []);
  assert.equal(engine.calls.length, 1);
  engine.calls[0]?.resolve("{}");
  await settle();
  assert.equal(rejected[0]?.reason, "invalid");

  now = 14_999;
  scheduler.observe(draftState(3), []);
  assert.equal(engine.calls.length, 1);
  now = 15_000;
  scheduler.requestPeriodic();
  await engine.waitForCalls(2);
  engine.calls[1]?.resolve(draftDecision);
  await settle();
  assert.equal(decisions.length, 1);

  scheduler.observe(draftState(4), []);
  assert.equal(engine.calls.length, 2);
  scheduler.observe(draftState(5, ["axe", "lion"]), [event(5, "DRAFT_PICKED", "P1", "Dire picked Lion")]);
  await engine.waitForCalls(3);
  assert.equal(engine.calls[2]?.request.trigger.priority, "P1");
  engine.calls[2]?.resolve(JSON.stringify({
    ...JSON.parse(draftDecision),
    threat: { hero: "Axe", danger: "Call" },
  }));
  await settle();
  assert.equal(rejected.at(-1)?.reason, "invalid");
  assert.match(rejected.at(-1)?.detail ?? "", /Draft responses/);
  await scheduler.dispose();
});

test("aggregates usage for ACT, NO_CHANGE, and invalid grounded responses", async () => {
  const engine = new FakeEngine();
  const rejected: RejectedCoachResponse[] = [];
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: () => {},
    onRejected: (response) => rejected.push(response),
  });
  scheduler.observe(state(1), []);
  scheduler.requestManual();
  await engine.waitForCalls(1);
  engine.calls[0]?.resolve(validDecision);
  await settle();

  scheduler.observe(state(2), []);
  scheduler.requestManual();
  await engine.waitForCalls(2);
  engine.calls[1]?.resolve(noChangeDecision(20));
  assert.equal(engine.calls[1]?.request.currentPlan?.action, "retreat_then_farm_safe_triangle");
  assert.equal(engine.calls[1]?.request.currentPlan?.threat?.hero, "Axe");
  await settle();

  scheduler.observe(state(3), []);
  scheduler.requestManual();
  await engine.waitForCalls(3);
  engine.calls[2]?.resolve(JSON.stringify({
    decision: "FIGHT",
    action: "kill_axe_now",
    speak: "Kill Axe now.",
    horizonSeconds: 30,
    urgency: "high",
    threat: null,
    opportunity: { hero: "Axe", confidence: "strong", condition: "Axe is weak" },
    itemPlan: null,
    lanePlan: null,
  }));
  await settle();

  assert.equal(rejected.at(-1)?.reason, "invalid");
  assert.match(rejected.at(-1)?.detail ?? "", /Strong opportunity/);
  assert.deepEqual(scheduler.status.usage, {
    requestCount: 3,
    inputTokens: 30,
    outputTokens: 15,
    reasoningTokens: 3,
    cacheReadTokens: 6,
    cacheWriteTokens: 0,
    totalTokens: 54,
    costUsd: 0.03,
    premiumRequests: 0,
  });
  await scheduler.dispose();
});

test("enforces and publishes the combat-readiness analyst handoff", async () => {
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const rejected: RejectedCoachResponse[] = [];
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: (decision) => decisions.push(decision),
    onRejected: (response) => rejected.push(response),
  });
  const notReady: CombatReadinessAssessment = {
    powerState: "trough",
    fightReadiness: "not_ready",
    confidence: "high",
    reasons: ["Shadow Dance is unavailable"],
    risks: ["Two enemies are missing"],
    engageOnlyIf: null,
    targetPriority: null,
    deathReview: null,
  };

  scheduler.observe(state(1), []);
  scheduler.requestManual();
  await engine.waitForCalls(1);
  engine.calls[0]?.resolve(JSON.stringify({
    decision: "FIGHT",
    action: "take_the_next_fight",
    speak: "Take the next fight.",
    horizonSeconds: 30,
    urgency: "high",
    threat: null,
    opportunity: null,
    itemPlan: null,
    lanePlan: null,
  }), undefined, notReady);
  await settle();
  assert.equal(rejected.at(-1)?.reason, "invalid");
  assert.match(rejected.at(-1)?.detail ?? "", /combat-readiness/);

  const ready: CombatReadinessAssessment = {
    powerState: "spike",
    fightReadiness: "ready",
    confidence: "medium",
    reasons: ["Black King Bar and ultimate are ready"],
    risks: ["Enemy support positions are unknown"],
    engageOnlyIf: "initiation reaches an isolated visible core",
    targetPriority: {
      hero: "Warlock",
      why: "Removing the golem controller cuts follow-up control",
      engageOnlyIf: "Warlock is visible and isolated",
    },
    deathReview: null,
  };
  scheduler.observe(state(2), []);
  scheduler.requestManual();
  await engine.waitForCalls(2);
  engine.calls[1]?.resolve(validDecision, undefined, ready);
  await settle();
  assert.deepEqual(decisions.at(-1)?.combatReadiness, ready);
  await scheduler.dispose();
});

test("rejects an item plan completed while inference was running and immediately reassesses", async () => {
  const engine = new FakeEngine();
  const decisions: PublishedCoachDecision[] = [];
  const rejected: RejectedCoachResponse[] = [];
  const invalidations: string[] = [];
  const scheduler = new CoachScheduler(engine, {
    matchId: "42",
    onDecision: (decision) => decisions.push(decision),
    onRejected: (response) => rejected.push(response),
    onPlanInvalidated: (reason) => invalidations.push(reason),
  });

  scheduler.observe(state(1), []);
  scheduler.requestManual("Assess next item");
  await engine.waitForCalls(1);
  const withPike = state(2);
  withPike.me.items = [{
    ownerPath: "local",
    slot: "slot1",
    name: "item_hurricane_pike",
    canCast: true,
    cooldownSeconds: 0,
  }];
  scheduler.observe(withPike, [{
    id: "2:ITEM_ADDED",
    kind: "ITEM_ADDED",
    priority: "P1",
    stateVersion: 2,
    observedAtMs: 2,
    summary: "item_hurricane_pike added to inventory",
    facts: { item: "item_hurricane_pike", count: 1 },
  }]);
  engine.calls[0]?.resolve(JSON.stringify({
    decision: "ACT",
    action: "Buy Hurricane Pike, then join the next ranged fight.",
    speak: "Buy Pike, then join from range.",
    horizonSeconds: 20,
    urgency: "normal",
    threat: null,
    opportunity: null,
    itemPlan: { nextItem: "Hurricane Pike", reason: "Create distance from Axe." },
    lanePlan: null,
  }));
  await engine.waitForCalls(2);

  assert.equal(decisions.length, 0);
  assert.equal(rejected.at(-1)?.reason, "stale");
  assert.match(rejected.at(-1)?.detail ?? "", /already owned/);
  assert.match(invalidations.at(-1) ?? "", /acquired while coaching/);
  assert.equal(engine.calls[1]?.request.state.me.items[0]?.name, "item_hurricane_pike");
  engine.calls[1]?.resolve(validDecision);
  await settle();
  await scheduler.dispose();
});
