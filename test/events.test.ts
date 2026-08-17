import assert from "node:assert/strict";
import test from "node:test";
import { EventDetector } from "../src/events/detector.ts";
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
      abilities: [],
      items: [],
      ...overrides,
    },
    visibleMinimapHeroes: [{ name: "meepo", team: 2, x: 0, y: 0 }],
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

test("prioritizes a newly visible nearby enemy and detects disappearance", () => {
  const detector = new EventDetector();
  const baseline = state(1);
  detector.ingest(baseline, 0);

  const enemyVisible = structuredClone(state(2));
  enemyVisible.visibleMinimapHeroes.push({ name: "axe", team: 3, x: 500, y: 0 });
  const appeared = detector.ingest(enemyVisible, 100);
  assert.equal(appeared[0]?.kind, "ENEMY_BECAME_VISIBLE");
  assert.equal(appeared[0]?.priority, "P0");
  assert.equal(appeared[0]?.facts.distance, 500);

  const disappeared = detector.ingest(state(3), 200);
  assert.equal(disappeared[0]?.kind, "ENEMY_DISAPPEARED");
  assert.equal(disappeared[0]?.priority, "P1");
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
