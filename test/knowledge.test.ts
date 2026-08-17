import assert from "node:assert/strict";
import test from "node:test";
import { buildCoachPrompt } from "../src/coach/context.ts";
import { DotaKnowledgeStore } from "../src/knowledge/store.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

function state(): SemanticGameState {
  return {
    version: 12,
    map: {
      matchId: "42",
      gameTime: 900,
      clockTime: 850,
      state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
      paused: false,
    },
    me: {
      hero: "meepo",
      internalName: "npc_dota_hero_meepo",
      team: 2,
      level: 12,
      alive: true,
      respawnSeconds: 0,
      hp: 1_000,
      maxHp: 1_500,
      hpPct: 66.67,
      mana: 500,
      maxMana: 800,
      manaPct: 62.5,
      position: { x: 100, y: 200 },
      statuses: [],
      abilities: [],
      items: [{ name: "item_blink", slot: "slot0" }],
    },
    visibleMinimapHeroes: [{ name: "npc_dota_hero_largo", team: 3, x: 300, y: 400 }],
    minimapObjectCount: 1,
    sourceEvents: [],
  };
}

test("loads current-patch hero and item mechanics into the coach prompt", () => {
  const knowledge = DotaKnowledgeStore.open();
  try {
    const semantic = state();
    const context = knowledge.contextFor(semantic);
    const largo = context.heroes.find((hero) => hero.name === "Largo");

    assert.equal(context.patch, "7.41e");
    assert.equal(largo?.relation, "enemy");
    assert.ok(largo?.abilities.some((ability) => ability.name === "Frogstomp" && ability.tags.includes("stun")));
    assert.equal(context.items[0]?.name, "Blink Dagger");

    const prompt = buildCoachPrompt({
      requestId: "knowledge:12",
      state: semantic,
      trigger: { priority: "P3", reason: "PERIODIC", stateVersion: 12, events: [] },
    }, context);
    assert.match(prompt, /"patch":"7\.41e"/);
    assert.match(prompt, /"name":"Frogstomp"/);
    assert.match(prompt, /"name":"Blink Dagger"/);
  } finally {
    knowledge.close();
  }
});
