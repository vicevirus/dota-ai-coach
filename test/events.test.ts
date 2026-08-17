import assert from "node:assert/strict";
import test from "node:test";
import { EventDetector } from "../src/events/detector.ts";
import { routeEvent } from "../src/events/routing.ts";
import type { DetectedGameEvent, GameEventKind } from "../src/events/types.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

function state(version: number, overrides: Partial<SemanticGameState["me"]> = {}): SemanticGameState {
  return {
    version,
    map: { paused: false, state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS" },
    me: {
      hero: "meepo",
      internalName: "npc_dota_hero_meepo",
      team: 2,
      level: 10,
      alive: true,
      respawnSeconds: 0,
      hp: 1_000,
      maxHp: 1_000,
      hpPct: 100,
      mana: 500,
      maxMana: 500,
      manaPct: 100,
      position: { x: 0, y: 0 },
      statuses: [],
      permanentBuffs: [],
      abilities: [],
      items: [],
      ...overrides,
    },
    visibleMinimapHeroes: [{ name: "meepo", team: 2, x: 0, y: 0 }],
    knownEnemies: [],
    recentEnemyDeaths: [],
    laneSafety: {
      alliedCreepsNearby: 0,
      enemyCreepsNearby: 0,
      enemyTeleportThreat: false,
      towerDiveRisk: false,
      unsupportedPush: false,
    },
    minimapObjectCount: 1,
    sourceEvents: [],
  };
}

test("detects a rolling-window HP collapse once during its cooldown", () => {
  const detector = new EventDetector();
  assert.deepEqual(detector.ingest(state(1), 0), []);
  assert.deepEqual(detector.ingest(state(2, { hpPct: 85 }), 250), []);

  const collapse = detector.ingest(state(3, { hpPct: 70 }), 500);
  assert.deepEqual(collapse.map((event) => [event.kind, event.priority]), [["PLAYER_HP_SPIKE_DOWN", "P0"]]);
  assert.deepEqual(detector.ingest(state(4, { hpPct: 60 }), 750), []);
});

test("emits status transitions without repeating unchanged status", () => {
  const detector = new EventDetector();
  detector.ingest(state(1), 0);

  const applied = detector.ingest(state(2, { statuses: ["stunned"] }), 100);
  assert.equal(applied[0]?.kind, "STATUS_APPLIED");
  assert.equal(applied[0]?.priority, "P0");
  assert.deepEqual(detector.ingest(state(3, { statuses: ["stunned"] }), 200), []);

  const cleared = detector.ingest(state(4), 300);
  assert.equal(cleared[0]?.kind, "STATUS_CLEARED");
  assert.equal(cleared[0]?.priority, "P1");
});

test("does not escalate spawn statuses during respawn", () => {
  const detector = new EventDetector();
  detector.ingest(state(1, { alive: false, hpPct: 0 }), 0);
  const events = detector.ingest(state(2, { alive: true, statuses: ["disarmed"] }), 100);
  assert.deepEqual(events.map((event) => event.kind), ["PLAYER_RESPAWNED"]);
});

test("debounces vision flicker and emits only sustained disappearance", () => {
  const detector = new EventDetector();
  const baseline = state(1);
  detector.ingest(baseline, 0);

  const enemyVisible = structuredClone(state(2));
  enemyVisible.me.lane = "mid";
  enemyVisible.visibleMinimapHeroes.push({ name: "axe", team: 3, x: 500, y: 0, lane: "mid" });
  const appeared = detector.ingest(enemyVisible, 100);
  assert.equal(appeared[0]?.kind, "ENEMY_BECAME_VISIBLE");
  assert.equal(appeared[0]?.priority, "P0");
  assert.equal(appeared[0]?.facts.distance, 500);

  const brieflyMissing = state(3);
  brieflyMissing.me.lane = "mid";
  assert.deepEqual(detector.ingest(brieflyMissing, 200), []);
  const visibleAgain = structuredClone(state(4));
  visibleAgain.me.lane = "mid";
  visibleAgain.visibleMinimapHeroes.push({ name: "axe", team: 3, x: 500, y: 0, lane: "mid" });
  assert.deepEqual(detector.ingest(visibleAgain, 1_000), []);

  const missingAgain = state(5);
  missingAgain.me.lane = "mid";
  assert.deepEqual(detector.ingest(missingAgain, 1_100), []);
  assert.deepEqual(detector.ingest({ ...missingAgain, version: 6 }, 5_099), []);
  const disappeared = detector.ingest({ ...missingAgain, version: 7 }, 5_100);
  assert.equal(disappeared[0]?.kind, "ENEMY_DISAPPEARED");
  assert.equal(disappeared[0]?.facts.lane, "mid");
  assert.equal(disappeared[0]?.facts.sameLane, true);
  assert.equal(disappeared[0]?.facts.missingSeconds, 4);
});

test("emits a lane change only after the new lane remains stable", () => {
  const detector = new EventDetector();
  const top = state(1);
  top.me.lane = "bottom";
  top.visibleMinimapHeroes.push({ name: "axe", team: 3, x: -5_149, y: 5_474, lane: "top" });
  detector.ingest(top, 0);

  const bottom = structuredClone(state(2));
  bottom.me.lane = "bottom";
  bottom.visibleMinimapHeroes.push({ name: "axe", team: 3, x: 6_167, y: -3_652, lane: "bottom" });
  assert.deepEqual(detector.ingest(bottom, 100), []);
  assert.deepEqual(detector.ingest({ ...bottom, version: 3 }, 4_099), []);
  const changed = detector.ingest({ ...bottom, version: 4 }, 4_100);
  assert.equal(changed[0]?.kind, "ENEMY_LANE_CHANGED");
  assert.equal(changed[0]?.facts.fromLane, "top");
  assert.equal(changed[0]?.facts.toLane, "bottom");
  assert.equal(changed[0]?.facts.enteredPlayerLane, true);
});


test("does not treat slot movement as a new item", () => {
  const detector = new EventDetector();
  detector.ingest(state(1, {
    items: [{ ownerPath: "local", slot: "slot0", name: "item_blink" }],
  }), 0);

  assert.deepEqual(detector.ingest(state(2, {
    items: [{ ownerPath: "local", slot: "slot1", name: "item_blink" }],
  }), 100), []);

  const added = detector.ingest(state(3, {
    items: [
      { ownerPath: "local", slot: "slot1", name: "item_blink" },
      { ownerPath: "local", slot: "slot0", name: "item_black_king_bar", cooldownSeconds: 0 },
    ],
  }), 200);
  assert.deepEqual(added.map((event) => event.kind), ["ITEM_ADDED"]);
});

test("rejects stale state versions", () => {
  const detector = new EventDetector();
  detector.ingest(state(2), 0);
  assert.throws(() => detector.ingest(state(2), 100), /State version must increase/);
});

test("emits draft picks and local pick-turn changes", () => {
  const detector = new EventDetector();
  const opening = state(1);
  opening.map.state = "DOTA_GAMERULES_STATE_HERO_SELECTION";
  opening.draft = {
    activeTeam: 3,
    isPick: true,
    remainingSeconds: 20,
    picks: [{ type: "pick", team: 2, order: 0, hero: "crystal maiden" }],
    bans: [],
  };
  detector.ingest(opening, 0);

  const changed = state(2);
  changed.map.state = "DOTA_GAMERULES_STATE_HERO_SELECTION";
  changed.draft = {
    activeTeam: 2,
    isPick: true,
    remainingSeconds: 18,
    picks: [
      { type: "pick", team: 2, order: 0, hero: "crystal maiden" },
      { type: "pick", team: 3, order: 0, hero: "axe" },
    ],
    bans: [],
  };

  const events = detector.ingest(changed, 100);
  assert.deepEqual(events.map((event) => [event.kind, event.priority]), [
    ["DRAFT_PICKED", "P1"],
    ["DRAFT_TURN_STARTED", "P1"],
  ]);
});

test("routes danger into settled reassessment without producing local alerts", () => {
  const routed = (kind: GameEventKind, priority: "P0" | "P1", facts: DetectedGameEvent["facts"] = {}) =>
    routeEvent({ id: kind, kind, priority, stateVersion: 1, observedAtMs: 500, summary: kind, facts });

  assert.deepEqual(routed("STATUS_APPLIED", "P0", { status: "stunned" }), {
    requestStrategic: false,
    restartQuietWindow: true,
  });
  assert.equal(routed("PLAYER_HP_SPIKE_DOWN", "P0", { toHpPct: 31 }).requestStrategic, false);
  assert.equal(routed("PLAYER_LOW_HEALTH", "P0", { hpPct: 24 }).requestStrategic, false);
  assert.equal(routed("ENEMY_BECAME_VISIBLE", "P0", { hero: "axe" }).restartQuietWindow, true);
  assert.equal(routed("ENEMY_BECAME_VISIBLE", "P1", { hero: "axe" }).restartQuietWindow, false);

  assert.equal(routed("ENEMY_DISAPPEARED", "P1").requestStrategic, false);
  assert.equal(routed("ENEMY_DISAPPEARED", "P1", { sameLane: true, distance: 4_000 }).requestStrategic, false);
  assert.equal(routed("ENEMY_DISAPPEARED", "P1", { sameLane: false, distance: 6_000 }).requestStrategic, false);
  assert.equal(routed("ENEMY_LANE_CHANGED", "P1", { enteredPlayerLane: true, distance: 6_000 }).requestStrategic, true);
  assert.equal(routed("ITEM_ADDED", "P1").requestStrategic, false);
  assert.equal(routed("PLAYER_DIED", "P1").requestStrategic, true);
  assert.equal(routed("PLAYER_RESPAWNED", "P1").requestStrategic, true);
  assert.equal(routed("ENEMY_DIED", "P1", { hero: "axe" }).requestStrategic, true);
  assert.equal(routed("IMPORTANT_ITEM_USED", "P1").restartQuietWindow, true);
  assert.equal(routed("ULTIMATE_USED", "P1").restartQuietWindow, true);
  assert.deepEqual(routed("SOURCE_GAME_EVENT", "P1"), {
    requestStrategic: false,
    restartQuietWindow: false,
  });
});

test("emits a strategic enemy-death transition once", () => {
  const detector = new EventDetector();
  detector.ingest(state(1), 0);
  const death = {
    id: "enemy-death:100:5",
    playerId: 5,
    hero: "axe",
    deathClockTime: 100,
    secondsAgo: 0,
    confirmedDead: true,
    association: "identified" as const,
  };
  const changed = { ...state(2), recentEnemyDeaths: [death] };
  const events = detector.ingest(changed, 100);
  assert.deepEqual(events.filter((event) => event.kind === "ENEMY_DIED").map((event) => ({
    priority: event.priority,
    summary: event.summary,
    facts: event.facts,
  })), [{
    priority: "P1",
    summary: "axe died",
    facts: { hero: "axe", playerId: 5, association: "identified", confirmedDeadSeconds: 10 },
  }]);
  assert.equal(detector.ingest({ ...changed, version: 3 }, 200).some((event) => event.kind === "ENEMY_DIED"), false);
});
