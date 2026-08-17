import assert from "node:assert/strict";
import test from "node:test";
import type { CoachInferenceEngine, CoachInferenceRequest, CoachInferenceResult } from "../src/coach/types.ts";
import { createLiveServer } from "../src/live-server.ts";

class ImmediateCoachEngine implements CoachInferenceEngine {
  readonly modelLabel = "fake/server";
  readonly requests: CoachInferenceRequest[] = [];

  async prompt(request: CoachInferenceRequest): Promise<CoachInferenceResult> {
    this.requests.push(request);
    const draft = request.state.draft !== undefined;
    return {
      text: JSON.stringify({
        decision: "ACT",
        action: draft ? "pick_abaddon" : "ignore_distant_action_and_farm_triangle",
        speak: draft ? "Pick Abaddon." : "Ignore distant action; keep farming triangle.",
        horizonSeconds: draft ? 18 : 15,
        urgency: "normal",
        threat: null,
        opportunity: null,
        itemPlan: null,
      }),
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
  async dispose(): Promise<void> {}
}

function livePayload(health: number): unknown {
  return {
    auth: { token: "test-token" },
    map: {
      matchid: "42",
      game_time: 100,
      clock_time: 100,
      game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
      paused: false,
    },
    player: { team_name: "radiant", gold: 600 },
    hero: {
      name: "npc_dota_hero_meepo",
      alive: true,
      level: 10,
      health,
      max_health: 1_000,
      mana: 500,
      max_mana: 500,
    },
    abilities: {},
    items: {},
    minimap: {},
  };
}

async function waitForUsage(server: ReturnType<typeof createLiveServer>, count: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((server.runtime.status.scheduler?.usage.requestCount ?? 0) >= count) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Scheduler usage did not reach ${count}`);
}

test("structured GSI draft blocks draft vision engine creation", async () => {
  let visionFactoryCalls = 0;
  const server = createLiveServer({
    authToken: "test-token",
    macroIntervalMs: 60_000,
    coachEngineFactory: async () => new ImmediateCoachEngine(),
    draftVisionEngineFactory: async () => {
      visionFactoryCalls++;
      throw new Error("vision factory must not run");
    },
  });
  try {
    await server.app.inject({
      method: "POST",
      url: "/gsi",
      payload: {
        auth: { token: "test-token" },
        map: { matchid: "77", game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION" },
        player: { team_name: "radiant" },
        draft: {
          activeteam: 2,
          pick: true,
          team2: { pick0_class: "npc_dota_hero_meepo" },
          team3: { pick0_class: "npc_dota_hero_axe" },
        },
      },
    });
    const response = await server.app.inject({
      method: "POST",
      url: "/draft/vision",
      payload: { imageBase64: "AA==", mimeType: "image/png" },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, accepted: false, reason: "gsi_draft_available" });
    assert.equal(visionFactoryCalls, 0);
  } finally {
    await server.close();
  }
});

test("danger updates neither broadcast tactical alerts nor buy immediate inference", async () => {
  const engine = new ImmediateCoachEngine();
  const server = createLiveServer({
    authToken: "test-token",
    macroIntervalMs: 60_000,
    coachEngineFactory: async () => engine,
  });
  const responseReady = Promise.withResolvers<{ payload: string }>();
  server.app.inject({ method: "GET", url: "/events" }, (error, response) => {
    if (error) responseReady.reject(error);
    else responseReady.resolve(response);
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  await server.app.inject({ method: "POST", url: "/gsi", payload: livePayload(1_000) });
  await waitForUsage(server, 1);
  const usageBefore = server.runtime.status.scheduler!.usage.requestCount;
  await server.app.inject({ method: "POST", url: "/gsi", payload: livePayload(600) });
  assert.equal(server.runtime.status.scheduler!.usage.requestCount, usageBefore);

  await server.close();
  const stream = await responseReady.promise;
  assert.doesNotMatch(stream.payload, /event: alert/);
});
