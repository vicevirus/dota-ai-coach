import assert from "node:assert/strict";
import test from "node:test";
import type { CoachInferenceEngine, CoachInferenceRequest, CoachInferenceResult } from "../src/coach/types.ts";
import { LiveMatchRuntime } from "../src/live/match-runtime.ts";

class ImmediateEngine implements CoachInferenceEngine {
  readonly modelLabel = "fake/lifecycle";
  readonly firstPrompt = Promise.withResolvers<void>();
  readonly disposed = Promise.withResolvers<void>();
  readonly requests: CoachInferenceRequest[] = [];
  promptCount = 0;

  async prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<CoachInferenceResult> {
    this.promptCount++;
    this.requests.push(request);
    this.firstPrompt.resolve();
    const result = JSON.stringify({
      decision: "ACT",
      action: "farm_safe_wave",
      speak: "Farm the safe wave",
      horizonSeconds: 15,
      urgency: "normal",
      threat: null,
      opportunity: null,
      itemPlan: null,
    });
    onTextDelta(result);
    return {
      text: result,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 15,
        costUsd: 0,
        premiumRequests: 0,
      },
    };
  }

  async abort(): Promise<void> {}


  async dispose(): Promise<void> {
    this.disposed.resolve();
  }
}
async function waitForRequestCount(engine: ImmediateEngine, count: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (engine.requests.length >= count) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Engine request count did not reach ${count}`);
}

function payload(matchId: string, gameState: string, health = 700): unknown {
  return {
    auth: { token: "dota-ai-coach-local" },
    map: {
      name: "start",
      matchid: matchId,
      game_time: 10,
      clock_time: 10,
      game_state: gameState,
      paused: false,
    },
    player: { team_name: "radiant", gold: 600 },
    hero: {
      name: "npc_dota_hero_meepo",
      alive: true,
      level: 1,
      health,
      max_health: 700,
      mana: 300,
      max_mana: 300,
    },
    abilities: {},
    items: {},
    minimap: {},
  };
}

test("creates one engine per match and disposes it at post-game", async () => {
  const engines: ImmediateEngine[] = [];
  const firstFactoryCall = Promise.withResolvers<void>();
  const secondFactoryCall = Promise.withResolvers<void>();
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    engineFactory: async () => {
      const engine = new ImmediateEngine();
      engines.push(engine);
      if (engines.length === 1) firstFactoryCall.resolve();
      if (engines.length === 2) secondFactoryCall.resolve();
      return engine;
    },
  });

  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"), 0);
  await firstFactoryCall.promise;
  await engines[0].firstPrompt.promise;
  assert.equal(engines.length, 1);
  assert.equal(runtime.status.matchId, "42");
  assert.equal(runtime.status.matchActive, true);

  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_POST_GAME"), 100);
  await engines[0].disposed.promise;
  assert.equal(runtime.status.matchActive, false);

  runtime.ingest(payload("43", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"), 200);
  await secondFactoryCall.promise;
  await engines[1]?.firstPrompt.promise;
  assert.equal(engines.length, 2);
  assert.equal(runtime.status.matchId, "43");

  await runtime.dispose();
});

test("drops critical events that became stale while the match session initialized", async () => {
  const engine = new ImmediateEngine();
  const engineReady = Promise.withResolvers<CoachInferenceEngine>();
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    engineFactory: () => engineReady.promise,
  });

  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", 700), 0);
  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", 350), 100);
  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", 350), 2_000);
  engineReady.resolve(engine);

  await engine.firstPrompt.promise;
  assert.equal(engine.requests[0]?.state.version, 3);
  assert.equal(engine.requests[0]?.trigger.priority, "P3");
  await runtime.dispose();
});

test("starts coaching during hero selection from draft data alone", async () => {
  const engine = new ImmediateEngine();
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    engineFactory: async () => engine,
  });

  runtime.ingest({
    auth: { token: "dota-ai-coach-local" },
    map: { matchid: "77", game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION" },
    player: { team_name: "radiant" },
    draft: {
      activeteam: 2,
      pick: true,
      activeteam_time_remaining: 19,
      team2: { home_team: true, pick0_class: "npc_dota_hero_crystal_maiden" },
      team3: { home_team: false, pick0_class: "npc_dota_hero_axe", ban0_class: "npc_dota_hero_lina" },
    },
  }, 0);

  await engine.firstPrompt.promise;
  assert.equal(runtime.status.matchActive, true);
  assert.equal(runtime.status.draftAvailable, true);
  assert.equal(runtime.status.hero, "unselected");
  assert.deepEqual(engine.requests[0]?.state.draft?.picks.map((entry) => entry.hero), ["crystal maiden", "axe"]);
  assert.equal(engine.requests[0]?.trigger.reason, "Draft recommendation");

  await runtime.dispose();
});

test("expires a stopped GSI stream and starts the next match from clean state", async () => {
  const engines: ImmediateEngine[] = [];
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    engineFactory: async () => {
      const engine = new ImmediateEngine();
      engines.push(engine);
      return engine;
    },
  });

  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"), 100);
  while (engines.length < 1) await Promise.resolve();
  await engines[0]!.firstPrompt.promise;
  assert.equal(runtime.expireIfInactive(1_099, 1_000), false);
  assert.equal(runtime.expireIfInactive(1_100, 1_000), true);
  await engines[0]!.disposed.promise;
  assert.equal(runtime.status.gsiConnected, false);
  assert.equal(runtime.status.matchActive, false);
  assert.equal(runtime.status.gameState, undefined);
  assert.equal(runtime.status.hero, undefined);

  runtime.ingest(payload("43", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"), 1_200);
  while (engines.length < 2) await Promise.resolve();
  await engines[1]!.firstPrompt.promise;
  assert.equal(runtime.status.gsiConnected, true);
  assert.equal(runtime.status.matchActive, true);
  assert.equal(runtime.status.matchId, "43");

  await runtime.dispose();
});

test("uses visible draft observations when player GSI hides the draft", async () => {
  const engine = new ImmediateEngine();
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    engineFactory: async () => engine,
  });
  const initial = runtime.ingest({
    auth: { token: "dota-ai-coach-local" },
    map: { matchid: "88", game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION" },
    player: { team_name: "radiant" },
    hero: { id: 0 },
    draft: {},
  }, 0);
  assert.equal(initial.semantic, false);

  const observed = runtime.ingestDraftVision({
    picks: [
      { type: "pick", team: 2, order: 0, hero: "crystal maiden" },
      { type: "pick", team: 3, order: 0, hero: "axe" },
    ],
    bans: [{ type: "ban", team: 2, order: 0, hero: "lina" }],
  }, 100);
  assert.equal(observed?.semantic, true);
  await engine.firstPrompt.promise;
  assert.equal(runtime.status.draftSource, "vision");
  assert.deepEqual(engine.requests[0]?.state.draft?.picks.map((entry) => entry.hero), ["crystal maiden", "axe"]);

  await runtime.dispose();
});

test("suppresses reactive inference during danger and reassesses once after quiet", async () => {
  const engine = new ImmediateEngine();
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    dangerQuietWindowMs: 20,
    engineFactory: async () => engine,
  });

  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", 700), 0);
  await engine.firstPrompt.promise;
  assert.equal(engine.promptCount, 1);

  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", 500), 100);
  runtime.ingest(payload("42", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", 200), 1_200);
  assert.equal(engine.promptCount, 1);

  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(engine.promptCount, 2);
  assert.equal(engine.requests[1]?.trigger.priority, "P2");
  assert.equal(engine.requests[1]?.trigger.reason, "Post-danger strategic reassessment");
  assert.equal(Math.round(engine.requests[1]?.state.me.hpPct ?? 0), 29);

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(engine.promptCount, 2);
  await runtime.dispose();
});

test("carries drafted enemy memory into live inference and clears it with danger timers on match reset", async () => {
  const engines: ImmediateEngine[] = [];
  const runtime = new LiveMatchRuntime({
    macroIntervalMs: 60_000,
    dangerQuietWindowMs: 20,
    engineFactory: async () => {
      const engine = new ImmediateEngine();
      engines.push(engine);
      return engine;
    },
  });

  runtime.ingest({
    map: { matchid: "42", game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION" },
    player: { team_name: "radiant" },
    draft: {
      team2: { pick0_class: "npc_dota_hero_meepo" },
      team3: { pick0_class: "npc_dota_hero_axe" },
    },
  }, 0);
  while (!engines[0]) await new Promise<void>((resolve) => setImmediate(resolve));
  await waitForRequestCount(engines[0]!, 1);
  assert.equal(engines[0]!.requests[0]?.state.knownEnemies[0]?.internalName, "npc_dota_hero_axe");

  const live = (clockTime: number, health: number, minimap: Record<string, unknown>) => ({
    map: {
      matchid: "42",
      game_time: clockTime,
      clock_time: clockTime,
      game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
      paused: false,
    },
    player: { team_name: "radiant", gold: 600 },
    hero: {
      name: "npc_dota_hero_meepo",
      alive: true,
      level: 10,
      xpos: 0,
      ypos: 0,
      health,
      max_health: 1_000,
      mana: 500,
      max_mana: 500,
    },
    abilities: {},
    items: {},
    minimap,
  });

  runtime.ingest(live(100, 1_000, {
    axe: { name: "npc_dota_hero_axe", team: 3, xpos: 300, ypos: 400 },
  }), 1_000);
  assert.equal(runtime.requestManual("Inspect visible enemy"), true);
  await waitForRequestCount(engines[0]!, 2);
  assert.equal(engines[0]!.requests[1]?.state.knownEnemies[0]?.visible, true);

  runtime.ingest(live(107, 1_000, {}), 8_000);
  runtime.ingest(live(109.5, 1_000, {}), 10_500);
  assert.equal(runtime.requestManual("Inspect missing enemy"), true);
  await waitForRequestCount(engines[0]!, 3);
  assert.deepEqual(engines[0]!.requests[2]?.state.knownEnemies[0], {
    name: "axe",
    internalName: "npc_dota_hero_axe",
    team: 3,
    visible: false,
    lifeState: "unknown",
    lastSeenClockTime: 100,
    missingSeconds: 9.5,
    lastPosition: { x: 300, y: 400 },
    lastLane: "mid",
  });

  runtime.ingest(live(108, 200, {}), 9_200);
  runtime.ingest({ map: { matchid: "42", game_state: "DOTA_GAMERULES_STATE_POST_GAME" } }, 9_300);
  await engines[0]!.disposed.promise;
  runtime.ingest(payload("43", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"), 9_400);
  while (!engines[1]) await new Promise<void>((resolve) => setImmediate(resolve));
  await waitForRequestCount(engines[1]!, 1);
  assert.deepEqual(engines[1]!.requests[0]?.state.knownEnemies, []);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(engines[1]!.requests.length, 1);

  await runtime.dispose();
});
