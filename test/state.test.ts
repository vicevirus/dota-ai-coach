import assert from "node:assert/strict";
import test from "node:test";
import { EnemyTracker } from "../src/state/enemy-tracker.ts";
import { normalizeGameState } from "../src/state/normalize.ts";
import { buildCoachPrompt } from "../src/coach/context.ts";
import { RawStateStore } from "../src/state/raw-store.ts";
import { gsiPayloadSchema } from "../src/gsi/schemas.ts";
import { locateMapLane, summarizeLaneSafety } from "../src/state/spatial.ts";



test("RawStateStore replaces present snapshots and preserves absent sections", () => {
  const store = new RawStateStore();
  store.ingest({
    map: { name: "start", clock_time: 1 },
    minimap: {
      o0: { name: "npc_dota_hero_meepo", xpos: 10, ypos: 20 },
      o1: { unitname: "npc_dota_goodguys_tower1_mid" },
    },
  });

  const transition = store.ingest({
    minimap: {
      o0: { name: "npc_dota_hero_meepo", xpos: 30, ypos: 40 },
    },
    previously: { minimap: { o0: { xpos: 10, ypos: 20 }, o1: true } },
  });

  assert.equal(transition.version, 2);
  assert.equal(store.current.map?.clock_time, 1);
  assert.deepEqual(Object.keys(store.current.minimap ?? {}), ["o0"]);
  assert.equal(store.current.minimap?.o0?.xpos, 30);
  assert.deepEqual(transition.previously, { minimap: { o0: { xpos: 10, ypos: 20 }, o1: true } });
});
test("accepts string team labels from live bounty-rune events", () => {
  const parsed = gsiPayloadSchema.parse({
    events: [{
      game_time: 105,
      event_type: "bounty_rune_pickup",
      player_id: 0,
      team: "radiant",
      bounty_value: 40,
      team_gold: 200,
    }],
  });

  assert.equal(parsed.events?.[0]?.team, "radiant");
});


test("classifies captured hero positions by physical map lane", () => {
  assert.equal(locateMapLane({ x: 6_167, y: -3_652 }).lane, "bottom");
  assert.equal(locateMapLane({ x: -155, y: -152 }).lane, "mid");
  assert.equal(locateMapLane({ x: -5_149, y: 5_474 }).lane, "top");
  assert.equal(locateMapLane({ x: 2_500, y: 4_800 }).lane, undefined);
});

test("normalizeGameState compacts local facts without losing controlled-unit items", () => {
  const store = new RawStateStore();
  store.ingest({
    map: { name: "hero_demo_main", clock_time: 42, paused: false },
    player: { gold: 900, kills: 2, deaths: 1, assists: 3, denies: 4, kill_streak: 2, gpm: 510, xpm: 620, hero_damage: 8_400 },
    hero: {
      name: "npc_dota_hero_meepo",
      facet: 2,
      level: 12,
      alive: true,
      xp: 8_500,
      buyback_cost: 1_500,
      buyback_cooldown: 0,
      health: 720,
      max_health: 1000,
      mana: 250,
      max_mana: 500,
      stunned: true,
      aghanims_shard: true,
      permanent_buffs: { modifier_test_scaling: { stack_count: 6 } },
      xpos: 100,
      ypos: 200,
    },
    abilities: {
      ability0: { name: "meepo_earthbind", level: 4, can_cast: false, cooldown: 3 },
    },
    items: {
      slot0: { name: "item_blink", can_cast: true, cooldown: 0, max_cooldown: 15, passive: false },
      slot1: { name: "empty" },
      additional_inventory_npc_dota_hero_meepo: {
        slot0: { name: "item_tpscroll", item_charges: 2 },
      },
    },
    minimap: {
      o0: { name: "npc_dota_hero_meepo", team: 2, xpos: 100, ypos: 200 },
      o1: { name: "npc_dota_hero_axe", team: 3, xpos: 400, ypos: 500 },
      o2: { unitname: "npc_dota_badguys_tower1_mid", team: 3 },
      o3: { name: "npc_dota_hero_target_dummy", team: 3, xpos: 250, ypos: 250 },
    },
  });

  const state = normalizeGameState(store.current, store.version);
  assert.ok(state);
  assert.equal(state.me.hero, "meepo");
  assert.equal(state.me.hpPct, 72);
  assert.equal(state.me.manaPct, 50);
  assert.deepEqual(state.me.statuses, ["stunned"]);
  assert.equal(state.me.gpm, 510);
  assert.equal(state.me.xpm, 620);
  assert.equal(state.me.buybackCost, 1_500);
  assert.equal(state.me.hasAghanimShard, true);
  assert.deepEqual(state.me.permanentBuffs, [{ name: "modifier_test_scaling", stacks: 6 }]);
  assert.equal(state.me.items[0]?.maxCooldownSeconds, 15);
  assert.deepEqual(state.me.items.map(({ ownerPath, slot, name, charges }) => ({ ownerPath, slot, name, charges })), [
    { ownerPath: "local", slot: "slot0", name: "item_blink", charges: undefined },
    { ownerPath: "additional_inventory_npc_dota_hero_meepo", slot: "slot0", name: "item_tpscroll", charges: 2 },
  ]);
  assert.deepEqual(state.visibleMinimapHeroes.map((hero) => hero.name), ["meepo", "axe"]);
  assert.equal(state.minimapObjectCount, 4);
});

test("normalizes hero-selection picks and bans without requiring a spawned hero", () => {
  const store = new RawStateStore();
  store.ingest({
    map: { game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION", matchid: "123" },
    player: { team_name: "radiant" },
    draft: {
      activeteam: 2,
      pick: true,
      activeteam_time_remaining: 17,
      radiant_bonus_time: 25,
      dire_bonus_time: 18,
      team2: {
        home_team: true,
        pick0_class: "npc_dota_hero_crystal_maiden",
        pick0_id: 5,
        ban0_class: "npc_dota_hero_lina",
        ban0_id: 25,
      },
      team3: {
        home_team: false,
        pick0_class: "npc_dota_hero_axe",
        pick0_id: 2,
        ban0_class: "npc_dota_hero_slark",
        ban0_id: 93,
      },
    },
  });

  const state = normalizeGameState(store.current, store.version);
  assert.ok(state?.draft);
  assert.equal(state.me.hero, "unselected");
  assert.equal(state.me.team, 2);
  assert.deepEqual(state.draft.picks.map(({ team, hero }) => ({ team, hero })), [
    { team: 2, hero: "crystal maiden" },
    { team: 3, hero: "axe" },
  ]);
  assert.deepEqual(state.draft.bans.map(({ team, hero }) => ({ team, hero })), [
    { team: 2, hero: "lina" },
    { team: 3, hero: "slark" },
  ]);

  const prompt = buildCoachPrompt({
    requestId: "draft:1",
    state,
    currentPlan: { action: "pick_silencer", createdAtMs: 100, horizonSeconds: 18, threat: null, opportunity: null, itemPlan: null },
    trigger: { priority: "P1", reason: "Draft changed", stateVersion: state.version, events: [] },
  });
  assert.match(prompt, /^DRAFT MODE\n/);
  assert.match(prompt, /"currentRecommendation":"pick_silencer"/);
  assert.match(prompt, /"alliedPicks":\["crystal maiden"\]/);
  assert.match(prompt, /"enemyPicks":\["axe"\]/);
  assert.match(prompt, /"bans":\["lina","slark"\]/);

  store.ingest({
    map: { game_state: "DOTA_GAMERULES_STATE_PRE_GAME" },
    hero: { name: "npc_dota_hero_crystal_maiden", alive: true },
  });
  assert.equal(normalizeGameState(store.current, store.version)?.draft, undefined);
});

test("EnemyTracker retains drafted enemies, positions, and pause-safe missing time", () => {
  const tracker = new EnemyTracker();
  const store = new RawStateStore();
  store.ingest({
    map: { game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION", matchid: "123" },
    player: { team_name: "radiant" },
    draft: {
      team2: { pick0_class: "npc_dota_hero_meepo", pick0_id: 82 },
      team3: { pick0_class: "npc_dota_hero_axe", pick0_id: 2 },
    },
  });
  const draft = normalizeGameState(store.current, store.version);
  assert.ok(draft);
  const seeded = tracker.enrich(draft, 1_000);
  assert.deepEqual(seeded.knownEnemies, [{
    name: "axe",
    internalName: "npc_dota_hero_axe",
    team: 3,
    visible: false,
    lifeState: "unknown",
  }]);

  const visible = tracker.enrich({
    ...seeded,
    version: 2,
    draft: undefined,
    map: { ...seeded.map, state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clockTime: 100 },
    me: { ...seeded.me, hero: "meepo", internalName: "npc_dota_hero_meepo", alive: true },
    visibleMinimapHeroes: [{ name: "axe", internalName: "npc_dota_hero_axe", team: 3, x: 300, y: 400 }],
  }, 2_000);
  assert.deepEqual(visible.knownEnemies[0], {
    name: "axe",
    internalName: "npc_dota_hero_axe",
    team: 3,
    visible: true,
    lifeState: "alive",
    lifeStateConfidence: "confirmed",
    lastSeenClockTime: 100,
    lastPosition: { x: 300, y: 400 },
  });

  const missing = tracker.enrich({
    ...visible,
    version: 3,
    map: { ...visible.map, clockTime: 107 },
    visibleMinimapHeroes: [],
  }, 9_000);
  assert.deepEqual(missing.knownEnemies[0], {
    name: "axe",
    internalName: "npc_dota_hero_axe",
    team: 3,
    visible: false,
    lifeState: "unknown",
    lastSeenClockTime: 100,
    missingSeconds: 7,
    lastPosition: { x: 300, y: 400 },
  });

  const paused = tracker.enrich({
    ...missing,
    version: 4,
    map: { ...missing.map, paused: true, clockTime: 107 },
  }, 12_000);
  assert.equal(paused.knownEnemies[0]?.missingSeconds, 7);

  const backwardClock = tracker.enrich({
    ...paused,
    version: 5,
    map: { ...paused.map, paused: false, clockTime: 99 },
  }, 14_000);
  assert.equal(backwardClock.knownEnemies[0]?.missingSeconds, 12);

  tracker.reset();
  const reset = tracker.enrich({ ...backwardClock, version: 6, knownEnemies: [] }, 15_000);
  assert.deepEqual(reset.knownEnemies, []);
});

test("EnemyTracker identifies a public enemy death without treating the corpse icon as alive", () => {
  const tracker = new EnemyTracker();
  const store = new RawStateStore();
  store.ingest({
    map: { game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", matchid: "death", clock_time: 99 },
    player: { team_name: "radiant", team_slot: 0 },
    hero: { name: "npc_dota_hero_meepo", alive: true, xpos: 0, ypos: 0 },
    minimap: {
      enemy: { name: "npc_dota_hero_axe", team: 3, xpos: 300, ypos: 400, image: "minimap_enemyicon" },
    },
    events: [],
  });
  const initial = normalizeGameState(store.current, store.version);
  assert.ok(initial);
  const visible = tracker.enrich(initial, 1_000);
  assert.equal(visible.knownEnemies[0]?.lifeState, "alive");

  const killData = JSON.stringify({
    type: "CHAT_MESSAGE_HERO_KILL",
    playerid1: 5,
    playerid2: 0,
    value2: 240,
    time: 100,
  });
  store.ingest({
    map: { ...store.current.map, clock_time: 100 },
    events: [{ event_type: "generic_event", data: killData }],
  });
  const killedState = normalizeGameState(store.current, store.version);
  assert.ok(killedState);
  const killed = tracker.enrich(killedState, 2_000);
  assert.equal(killed.knownEnemies[0]?.lifeState, "dead");
  assert.equal(killed.knownEnemies[0]?.lifeStateConfidence, "inferred");
  assert.equal(killed.knownEnemies[0]?.playerId, 5);
  assert.equal(killed.visibleMinimapHeroes.some((hero) => hero.name.includes("axe")), false);
  assert.deepEqual(killed.recentEnemyDeaths.map(({ playerId, hero, confirmedDead, association }) => ({
    playerId,
    hero,
    confirmedDead,
    association,
  })), [{ playerId: 5, hero: "axe", confirmedDead: true, association: "identified" }]);

  store.ingest({ map: { ...store.current.map, clock_time: 109 } });
  const corpseState = normalizeGameState(store.current, store.version);
  assert.ok(corpseState);
  const corpse = tracker.enrich(corpseState, 11_000);
  assert.equal(corpse.knownEnemies[0]?.lifeState, "dead");
  assert.equal(corpse.visibleMinimapHeroes.some((hero) => hero.name.includes("axe")), false);

  store.ingest({ map: { ...store.current.map, clock_time: 111 }, minimap: {} });
  const expiredState = normalizeGameState(store.current, store.version);
  assert.ok(expiredState);
  const expired = tracker.enrich(expiredState, 13_000);
  assert.equal(expired.knownEnemies[0]?.lifeState, "unknown");
  assert.equal(expired.recentEnemyDeaths[0]?.confirmedDead, false);
});

test("lane safety exposes creep support and enemy tower teleport risk", () => {
  const player = { x: 6_000, y: 300 };
  const exposed = summarizeLaneSafety([
    { image: "minimap_tower90", team: 3, unitname: "npc_dota_badguys_tower2_bot", xpos: 6_400, ypos: 384 },
    { image: "minimap_creep", team: 3, unitname: "npc_dota_creep_badguys_melee", xpos: 6_100, ypos: 320 },
  ], player, 2);
  assert.equal(exposed.lane, "bottom");
  assert.equal(exposed.enemyTeleportThreat, true);
  assert.equal(exposed.towerDiveRisk, true);
  assert.equal(exposed.unsupportedPush, true);
  assert.equal(exposed.enemyCreepsNearby, 1);

  const supported = summarizeLaneSafety([
    { image: "minimap_tower90", team: 3, unitname: "npc_dota_badguys_tower2_bot", xpos: 6_400, ypos: 384 },
    { image: "minimap_creep", team: 2, unitname: "npc_dota_creep_goodguys_melee", xpos: 5_900, ypos: 280 },
  ], player, 2);
  assert.equal(supported.alliedCreepsNearby, 1);
  assert.equal(supported.unsupportedPush, false);
});
