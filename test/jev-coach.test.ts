import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionsRequest, DecisionsResponse } from "@openrouter/sdk/models";
import { JevCoachEngine, type JevDecisionsRunner } from "../src/coach/jev-coach.ts";
import type { CoachInferenceRequest, CurrentPlan } from "../src/coach/types.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

function liveState(overrides: Partial<SemanticGameState["me"]> = {}): SemanticGameState {
  return {
    version: 7,
    map: {
      name: "start",
      matchId: "42",
      gameTime: 540,
      clockTime: 540,
      state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
      paused: false,
      isDaytime: true,
      radiantScore: 5,
      direScore: 4,
    },
    me: {
      hero: "crystal maiden",
      internalName: "npc_dota_hero_crystal_maiden",
      team: 2,
      level: 8,
      alive: true,
      respawnSeconds: 0,
      hp: 800,
      maxHp: 1_000,
      hpPct: 80,
      mana: 600,
      maxMana: 800,
      manaPct: 75,
      position: { x: 0, y: 0 },
      lane: "mid",
      statuses: [],
      permanentBuffs: [],
      abilities: [{
        slot: "ability0",
        name: "crystal_maiden_crystal_nova",
        level: 4,
        canCast: true,
        passive: false,
        cooldownSeconds: 0,
        ultimate: false,
      }],
      items: [],
      ...overrides,
    },
    visibleMinimapHeroes: [{
      name: "axe",
      internalName: "npc_dota_hero_axe",
      team: 3,
      x: 1_500,
      y: 0,
      lane: "mid",
    }],
    knownEnemies: [{
      name: "axe",
      internalName: "npc_dota_hero_axe",
      team: 3,
      visible: true,
      lifeState: "alive",
      lifeStateConfidence: "confirmed",
      lastPosition: { x: 1_500, y: 0 },
      lastLane: "mid",
    }],
    recentEnemyDeaths: [],
    laneSafety: {
      lane: "mid",
      alliedCreepsNearby: 1,
      enemyCreepsNearby: 1,
      nearestAlliedCreepDistance: 400,
      nearestEnemyCreepDistance: 500,
      nearestAlliedTower: { name: "radiant mid t1", lane: "mid", distance: 1_000, position: { x: -1_000, y: 0 } },
      nearestEnemyTower: { name: "dire mid t1", lane: "mid", distance: 2_300, position: { x: 2_300, y: 0 } },
      enemyTeleportThreat: false,
      towerDiveRisk: false,
      unsupportedPush: false,
    },
    minimapObjectCount: 4,
    sourceEvents: [],
  };
}

function inferenceRequest(state: SemanticGameState, currentPlan?: CurrentPlan): CoachInferenceRequest {
  return {
    requestId: "42:1",
    state,
    trigger: { priority: "P2", reason: "Player requested advice", stateVersion: state.version, events: [] },
    currentPlan,
  };
}

function choiceKey(request: DecisionsRequest, questionName: string, criterionText: string): string {
  const question = request.questions[questionName];
  if (!question || question.type !== "choice") throw new Error(`Missing choice question ${questionName}`);
  const match = Object.entries(question.criteria).find(([, criterion]) => String(criterion).includes(criterionText));
  if (!match) throw new Error(`Missing ${questionName} criterion containing ${criterionText}`);
  return match[0];
}

function standardResponse(request: DecisionsRequest, overrides: Record<string, DecisionsResponse["answers"][string]> = {}): DecisionsResponse {
  const action = choiceKey(request, "action", "Join the local fight");
  const threat = choiceKey(request, "threat", "axe:");
  const opportunity = choiceKey(request, "opportunity", "axe:");
  return {
    id: "gen-test",
    model: "typesafe/jev-1.13-20260917",
    provider: "TypeSafe",
    answers: {
      action: { type: "choice", choice: action, confidence: 0.91, probabilities: { [action]: 0.91 } },
      fightReadiness: { type: "choice", choice: "ready", confidence: 0.84, probabilities: { ready: 0.84 } },
      powerState: { type: "choice", choice: "stable", confidence: 0.8, probabilities: { stable: 0.8 } },
      threat: { type: "choice", choice: threat, confidence: 0.79, probabilities: { [threat]: 0.79 } },
      opportunity: { type: "choice", choice: opportunity, confidence: 0.74, probabilities: { [opportunity]: 0.74 } },
      item: { type: "choice", choice: "none", confidence: 0.7, probabilities: { none: 0.7 } },
      ...overrides,
    },
    usage: { inputTokens: 420, outputTokens: 70, cost: 0.00002 },
  };
}

test("batches independent JEV judgments and composes bounded fight advice", async () => {
  const requests: DecisionsRequest[] = [];
  const engine = JevCoachEngine.create({
    model: "openrouter/typesafe/jev-1.13",
    runDecisions: async (request) => {
      requests.push(request);
      return standardResponse(request);
    },
  });

  const inference = await engine.prompt(inferenceRequest(liveState()), () => undefined);
  const decision = JSON.parse(inference.text) as Record<string, unknown>;

  assert.equal(requests.length, 1);
  assert.deepEqual(Object.keys(requests[0]!.questions).sort(), ["action", "fightReadiness", "opportunity", "powerState", "threat"]);
  assert.equal(decision.decision, "FIGHT");
  assert.match(String(decision.action), /Join the local fight in mid lane/);
  assert.deepEqual(decision.opportunity, {
    hero: "axe",
    confidence: "conditional",
    condition: "axe: visible within local fight range in mid; matchup traits not supplied. Choose only as a conditional target, never as a guaranteed kill.",
  });
  assert.equal(inference.combatReadiness?.fightReadiness, "ready");
  assert.equal(inference.usage.totalTokens, 490);
  assert.equal(engine.modelLabel, "openrouter/typesafe/jev-1.13-20260917");
});

test("turns a recently missing lane enemy into an actionable fog boundary", async () => {
  const state = liveState();
  state.visibleMinimapHeroes = [];
  state.knownEnemies[0]!.visible = false;
  state.knownEnemies[0]!.missingSeconds = 6;
  const request = inferenceRequest(state);
  request.trigger = {
    priority: "P1",
    reason: "ENEMY_DISAPPEARED",
    stateVersion: state.version,
    events: [{
      id: "missing:axe",
      kind: "ENEMY_DISAPPEARED",
      priority: "P1",
      stateVersion: state.version,
      observedAtMs: 1,
      summary: "Axe disappeared from mid",
      facts: { hero: "axe", lastLane: "mid", missingSeconds: 6 },
    }],
  };
  const engine = JevCoachEngine.create({
    runDecisions: async (request) => {
      const action = choiceKey(request, "action", "Stop showing on mid");
      const threat = choiceKey(request, "threat", "axe:");
      return {
        model: "typesafe/jev-1.13-20260917",
        answers: {
          action: { type: "choice", choice: action, confidence: 0.9 },
          fightReadiness: { type: "choice", choice: "conditional", confidence: 0.8 },
          powerState: { type: "choice", choice: "stable", confidence: 0.8 },
          threat: { type: "choice", choice: threat, confidence: 0.8 },
        },
        usage: { inputTokens: 320, outputTokens: 40 },
      };
    },
  });

  const inference = await engine.prompt(request, () => undefined);
  const decision = JSON.parse(inference.text) as { decision: string; action: string; speak: string };

  assert.equal(decision.decision, "WARNING");
  assert.match(decision.action, /Stop showing on mid/);
  assert.match(decision.speak, /axe left mid/);
});

test("rejects every model except the pinned JEV 1.13 decision model", () => {
  assert.throws(
    () => JevCoachEngine.create({
      model: "typesafe/jev-1.12",
      runDecisions: async () => {
        throw new Error("not called");
      },
    }),
    /requires typesafe\/jev-1\.13/,
  );
});

test("keeps the current plan when the independent change judgment is below policy threshold", async () => {
  const currentPlan: CurrentPlan = {
    action: "Farm the next safe bottom wave near allied creeps.",
    reason: "Two enemies are visible top while bottom is open.",
    cancelWhen: ["an enemy disappears toward bottom"],
    createdAtMs: 100,
    horizonSeconds: 25,
    threat: null,
    opportunity: null,
    itemPlan: null,
    lanePlan: null,
    macroJob: { label: "farming_core", rationale: "Carry role", farmPriority: "high" },
  };
  const engine = JevCoachEngine.create({
    runDecisions: async (request) => standardResponse(request, {
      changePlan: { type: "noul", noul: 0.38 },
    }),
  });

  const inference = await engine.prompt(inferenceRequest(liveState(), currentPlan), () => undefined);
  const decision = JSON.parse(inference.text) as { decision: string; action: string; speak: string };

  assert.equal(decision.decision, "NO_CHANGE");
  assert.equal(decision.action, currentPlan.action);
  assert.equal(decision.speak, "");
});

test("stays silent while dead instead of issuing generic respawn advice", async () => {
  const state = liveState({ alive: false, respawnSeconds: 18, hp: 0, hpPct: 0 });
  state.visibleMinimapHeroes = [];
  state.knownEnemies[0]!.visible = false;
  const engine = JevCoachEngine.create({
    runDecisions: async (request) => ({
      model: "typesafe/jev-1.13-20260917",
      answers: {
        fightReadiness: { type: "choice", choice: "ready", confidence: 0.95 },
        powerState: { type: "choice", choice: "spike", confidence: 0.8 },
        threat: { type: "choice", choice: choiceKey(request, "threat", "No supplied enemy"), confidence: 0.9 },
        deathCause: { type: "choice", choice: "unknown", confidence: 0.7 },
      },
      usage: { inputTokens: 300, outputTokens: 60 },
    }),
  });

  const inference = await engine.prompt(inferenceRequest(state), () => undefined);
  assert.equal(inference.combatReadiness?.fightReadiness, "not_ready");
  assert.equal(inference.combatReadiness?.deathReview?.confidence, "possible");
  assert.match(inference.combatReadiness?.deathReview?.cause ?? "", /does not identify a reliable death cause/);
  assert.equal(JSON.parse(inference.text).decision, "NO_CHANGE");
});

test("blocks a model-selected fight without emitting obvious low-health micro coaching", async () => {
  const state = liveState({ hp: 200, hpPct: 20 });
  const engine = JevCoachEngine.create({
    runDecisions: async (request) => standardResponse(request),
  });

  const inference = await engine.prompt(inferenceRequest(state), () => undefined);
  const decision = JSON.parse(inference.text) as { decision: string; action: string; opportunity: unknown };

  assert.equal(inference.combatReadiness?.fightReadiness, "not_ready");
  assert.equal(decision.decision, "WARNING");
  assert.match(decision.action, /Defend the mid tower/);
  assert.doesNotMatch(decision.action, /health|heal|low/i);
  assert.equal(decision.opportunity, null);
});

test("rejects an out-of-candidate model choice instead of executing it", async () => {
  const engine = JevCoachEngine.create({
    runDecisions: async (request) => standardResponse(request, {
      action: { type: "choice", choice: "invented_action", confidence: 1 },
    }),
  });

  await assert.rejects(
    engine.prompt(inferenceRequest(liveState()), () => undefined),
    /invalid action choice/,
  );
});

test("aborts the active OpenRouter Decisions request", async () => {
  const started = Promise.withResolvers<void>();
  const runDecisions: JevDecisionsRunner = async (_request, signal) => {
    started.resolve();
    return await new Promise<DecisionsResponse>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  };
  const engine = JevCoachEngine.create({ runDecisions });
  const prompt = engine.prompt(inferenceRequest(liveState()), () => undefined);
  await started.promise;
  await engine.abort();
  await assert.rejects(prompt, /aborted/);
});
