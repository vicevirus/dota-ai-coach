import assert from "node:assert/strict";
import test from "node:test";
import type { CoachInferenceEngine, CoachInferenceRequest } from "../src/coach/types.ts";
import { LiveMatchRuntime } from "../src/live/match-runtime.ts";

class ImmediateEngine implements CoachInferenceEngine {
  readonly modelLabel = "fake/lifecycle";
  readonly firstPrompt = Promise.withResolvers<void>();
  readonly disposed = Promise.withResolvers<void>();
  readonly requests: CoachInferenceRequest[] = [];
  promptCount = 0;

  async prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<string> {
    this.promptCount++;
    this.requests.push(request);
    this.firstPrompt.resolve();
    const result = JSON.stringify({
      decision: "ACT",
      action: "farm_safe_wave",
      speak: "Farm the safe wave",
      horizonSeconds: 8,
      urgency: "normal",
    });
    onTextDelta(result);
    return result;
  }

  async abort(): Promise<void> {}

  async dispose(): Promise<void> {
    this.disposed.resolve();
  }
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
