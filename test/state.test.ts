import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGameState } from "../src/state/normalize.ts";
import { buildCoachPrompt } from "../src/coach/context.ts";
import { RawStateStore } from "../src/state/raw-store.ts";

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

test("normalizeGameState compacts local facts without losing controlled-unit items", () => {
  const store = new RawStateStore();
  store.ingest({
    map: { name: "hero_demo_main", clock_time: 42, paused: false },
    player: { gold: 900, kills: 2, deaths: 1, assists: 3 },
    hero: {
      name: "npc_dota_hero_meepo",
      facet: 2,
      level: 12,
      alive: true,
      health: 720,
      max_health: 1000,
      mana: 250,
      max_mana: 500,
      stunned: true,
      xpos: 100,
      ypos: 200,
    },
    abilities: {
      ability0: { name: "meepo_earthbind", level: 4, can_cast: false, cooldown: 3 },
    },
    items: {
      slot0: { name: "item_blink", can_cast: true, cooldown: 0 },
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
    currentPlan: { action: "pick_silencer", createdAtMs: 100, horizonSeconds: 18 },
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
