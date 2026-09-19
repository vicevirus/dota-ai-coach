import assert from "node:assert/strict";
import test from "node:test";
import type { MatchKnowledge } from "../src/knowledge/store.ts";
import { buildMacroCandidates, candidateIsUseful, inferMacroJob } from "../src/coach/macro-planner.ts";
import type { CoachInferenceRequest } from "../src/coach/types.ts";
import { enrichMacroState } from "../src/state/macro-state.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";
import { locateStrategicRegion } from "../src/state/spatial.ts";

function state(): SemanticGameState {
  return {
    version: 10,
    map: { matchId: "macro", clockTime: 1_200, gameTime: 1_200, state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", paused: false },
    me: {
      hero: "slark",
      internalName: "npc_dota_hero_slark",
      team: 2,
      level: 15,
      alive: true,
      respawnSeconds: 0,
      hp: 1_800,
      maxHp: 2_000,
      hpPct: 90,
      mana: 600,
      maxMana: 800,
      manaPct: 75,
      position: { x: 0, y: -6_100 },
      lane: "bottom",
      statuses: [],
      permanentBuffs: [],
      abilities: [],
      items: [],
    },
    visibleMinimapHeroes: [],
    knownEnemies: [],
    recentEnemyDeaths: [],
    laneSafety: {
      lane: "bottom",
      alliedCreepsNearby: 3,
      enemyCreepsNearby: 3,
      enemyTeleportThreat: false,
      towerDiveRisk: false,
      unsupportedPush: false,
    },
    minimapObjectCount: 12,
    sourceEvents: [],
  };
}

const carryKnowledge: MatchKnowledge = {
  patch: "test",
  clientVersion: 1,
  buildId: 1,
  heroes: [{
    name: "Slark",
    internalName: "npc_dota_hero_slark",
    relation: "self",
    roles: ["Carry", "Escape"],
    threatTags: [],
    abilities: [],
  }],
  items: [],
  itemCandidates: [],
};

function request(input: SemanticGameState, events: CoachInferenceRequest["trigger"]["events"] = []): CoachInferenceRequest {
  const enriched = enrichMacroState(input);
  return {
    requestId: "macro:1",
    state: enriched,
    trigger: { priority: events.length ? "P1" : "P3", reason: events[0]?.summary ?? "Periodic", stateVersion: enriched.version, events },
  };
}

test("classifies lanes, jungles, bases, and Roshan river as strategic regions", () => {
  assert.equal(locateStrategicRegion({ x: -6_200, y: -6_000 }), "radiant_base");
  assert.equal(locateStrategicRegion({ x: 6_200, y: 6_000 }), "dire_base");
  assert.equal(locateStrategicRegion({ x: 0, y: -6_100 }), "bottom_lane");
  assert.equal(locateStrategicRegion({ x: 2_350, y: -1_850 }), "roshan_river");
  assert.equal(locateStrategicRegion({ x: 4_500, y: -2_500 }), "radiant_triangle");
});

test("builds lane occupancy and uncertainty from visible and last-seen heroes", () => {
  const input = state();
  input.visibleMinimapHeroes = [{ name: "crystal maiden", team: 2, x: -500, y: -6_000, lane: "bottom" }];
  input.knownEnemies = [{
    name: "spirit breaker",
    internalName: "npc_dota_hero_spirit_breaker",
    team: 3,
    visible: false,
    lifeState: "unknown",
    missingSeconds: 7,
    lastPosition: { x: 100, y: 0 },
    lastLane: "mid",
    lastRegion: "mid_lane",
    movementDirection: "south",
  }];
  const macro = enrichMacroState(input).macro!;
  assert.deepEqual(macro.lanes.find((lane) => lane.lane === "bottom")?.allies.sort(), ["crystal maiden", "slark"]);
  assert.match(macro.uncertainty[0] ?? "", /spirit breaker missing 7s from mid lane moving south/);
});

test("infers a farming-core job from current-patch Carry role evidence", () => {
  const input = enrichMacroState(state());
  assert.deepEqual(inferMacroJob(input, carryKnowledge), {
    label: "farming_core",
    farmPriority: "high",
    rationale: "Patch role includes Carry; preserve scalable farm unless a high-confidence conversion exists.",
  });
});

test("creates a concrete cross-map trade when multiple enemies show opposite", () => {
  const input = state();
  input.visibleMinimapHeroes = [
    { name: "axe", team: 3, x: -2_000, y: 6_000, lane: "top" },
    { name: "dazzle", team: 3, x: 500, y: 6_000, lane: "top" },
  ];
  input.knownEnemies = input.visibleMinimapHeroes.map((hero) => ({
    name: hero.name,
    internalName: `npc_dota_hero_${hero.name}`,
    team: 3,
    visible: true,
    lifeState: "alive" as const,
    lastPosition: { x: hero.x!, y: hero.y! },
    lastLane: "top" as const,
  }));
  const req = request(input);
  const candidate = buildMacroCandidates(req, inferMacroJob(req.state, carryKnowledge)).find((entry) => entry.kind === "trade");
  assert.ok(candidate);
  assert.match(candidate.action, /Push bottom.*instead of joining top/);
  assert.match(candidate.reason, /axe and dazzle are visible top/);
  assert.ok(candidate.cancelWhen.some((condition) => /disappears/.test(condition)));
});

test("preserves observed direction in a missing-enemy macro boundary", () => {
  const input = state();
  input.knownEnemies = [{
    name: "storm spirit",
    internalName: "npc_dota_hero_storm_spirit",
    team: 3,
    visible: false,
    lifeState: "unknown",
    missingSeconds: 5,
    movementDirection: "south",
    lastRegion: "mid_lane",
    lastLane: "mid",
    lastPosition: { x: 0, y: 0 },
  }];
  const event = {
    id: "missing:storm",
    kind: "ENEMY_DISAPPEARED" as const,
    priority: "P1" as const,
    stateVersion: 10,
    observedAtMs: 1,
    summary: "Storm Spirit disappeared from mid",
    facts: { hero: "storm spirit", sameLane: false },
  };
  const req = request(input, [event]);
  const track = buildMacroCandidates(req, inferMacroJob(req.state, carryKnowledge)).find((entry) => entry.kind === "track");
  assert.ok(track);
  assert.match(`${track.speak} ${track.reason}`, /moving south/);
  assert.doesNotMatch(`${track.action} ${track.reason}`, /is now bottom|currently bottom/);
});

test("converts a confirmed enemy death and live Roshan into setup, not a blind start", () => {
  const input = state();
  input.objectives = { roshan: { alive: true, healthPct: 100, state: "alive" } };
  input.recentEnemyDeaths = [{ id: "death:axe", playerId: 5, hero: "axe", secondsAgo: 3, confirmedDead: true, association: "identified" }];
  const req = request(input);
  const objective = buildMacroCandidates(req, inferMacroJob(req.state, carryKnowledge)).find((entry) => entry.kind === "objective");
  assert.ok(objective);
  assert.match(objective.action, /Push the nearest pit-side lane.*start only with enemies accounted for/);
  assert.ok(candidateIsUseful(objective, req, 0.8));
});

test("keeps ordinary wave availability silent without a material conversion", () => {
  const req = request(state());
  const candidates = buildMacroCandidates(req, inferMacroJob(req.state, carryKnowledge));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.kind, "pressure");
  assert.equal(candidates[0]?.speak, "");
  assert.equal(candidateIsUseful(candidates[0]!, req, 1), false);
});

test("does not send a support alone to cover an empty lane", () => {
  const input = state();
  input.me.hero = "crystal maiden";
  input.me.internalName = "npc_dota_hero_crystal_maiden";
  input.visibleMinimapHeroes = [
    { name: "slark", team: 2, x: 200, y: -6_000, lane: "bottom" },
    { name: "axe", team: 3, x: -2_000, y: 6_000, lane: "top" },
    { name: "dazzle", team: 3, x: 500, y: 6_000, lane: "top" },
  ];
  const supportKnowledge: MatchKnowledge = {
    ...carryKnowledge,
    heroes: [{ name: "Crystal Maiden", internalName: "npc_dota_hero_crystal_maiden", relation: "self", roles: ["Support", "Disabler"], threatTags: [], abilities: [] }],
  };
  const req = request(input);
  const candidates = buildMacroCandidates(req, inferMacroJob(req.state, supportKnowledge));
  assert.equal(candidates.some((entry) => entry.kind === "allocate"), false);
});
