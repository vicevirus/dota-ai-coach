import assert from "node:assert/strict";
import test from "node:test";
import { buildCoachPrompt, buildCombatReadinessPrompt } from "../src/coach/context.ts";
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
      permanentBuffs: [],
      abilities: [],
      items: [{ name: "item_blink", ownerPath: "local", slot: "slot0", canCast: true, cooldownSeconds: 0 }],
    },
    visibleMinimapHeroes: [],
    knownEnemies: [{
      name: "largo",
      internalName: "npc_dota_hero_largo",
      team: 3,
      visible: false,
      lifeState: "unknown",
      lastSeenClockTime: 843,
      missingSeconds: 7,
      lastPosition: { x: 300, y: 400 },
    }],
    recentEnemyDeaths: [],
    laneSafety: {
      alliedCreepsNearby: 0,
      enemyCreepsNearby: 0,
      enemyTeleportThreat: false,
      towerDiveRisk: false,
      unsupportedPush: false,
    },
    minimapObjectCount: 0,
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
    const meepo = context.heroes.find((hero) => hero.relation === "self");
    assert.ok((meepo?.roles.length ?? 0) > 0);
    assert.ok(largo?.abilities.some((ability) => ability.name === "Frogstomp" && ability.tags.includes("stun")));
    assert.ok(largo?.abilities.some((ability) => ability.name === "Catchy Lick" && ability.description?.toLowerCase().includes("dispel")));
    assert.equal(context.items[0]?.name, "Blink Dagger");
    assert.ok(context.itemCandidates.length > 0);
    assert.ok(context.itemCandidates.every((item) => item.internalName !== "item_blink"));
    assert.equal("sourceSha256" in context, false);
    assert.ok(meepo?.abilities.some((ability) => ability.description));

    const request = {
      requestId: "knowledge:12",
      state: semantic,
      trigger: { priority: "P3" as const, reason: "PERIODIC", stateVersion: 12, events: [] },
      combatReadiness: {
        powerState: "stable" as const,
        fightReadiness: "conditional" as const,
        confidence: "medium" as const,
        reasons: ["Blink Dagger is ready"],
        risks: ["Largo is missing"],
        engageOnlyIf: "Largo shows without nearby support",
        targetPriority: null,
        deathReview: null,
      },
    };
    const prompt = buildCoachPrompt(request, context);
    assert.match(prompt, /"patch":"7\.41e"/);
    assert.match(prompt, /"name":"Frogstomp"/);
    assert.match(prompt, /"name":"Blink Dagger"/);
    assert.match(prompt, /"missingSeconds":7/);
    assert.match(prompt, /"itemCandidates":/);
    assert.match(prompt, /Explicitly decide TP\/rotate\/fight versus farm/);
    assert.match(prompt, /local player's highest-win-chance course/);
    assert.match(prompt, /"assignedRole":null/);
    assert.match(prompt, /"fightReadiness":"conditional"/);
    const analystPrompt = buildCombatReadinessPrompt(request, context);
    assert.match(analystPrompt, /"ownerPath":"local","slot":"slot0","ready":true/);
    assert.match(analystPrompt, /"name":"Blink Dagger"/);

    semantic.knownEnemies[0] = {
      ...semantic.knownEnemies[0]!,
      visible: false,
      lifeState: "dead",
      lifeStateConfidence: "inferred",
      deathClockTime: 850,
      deathSecondsAgo: 0,
      confirmedDeadUntilClockTime: 860,
    };
    semantic.recentEnemyDeaths = [{
      id: "enemy-death:850:5",
      playerId: 5,
      hero: "largo",
      deathClockTime: 850,
      secondsAgo: 0,
      confirmedDead: true,
      association: "identified",
    }];
    semantic.laneSafety = {
      lane: "bottom",
      alliedCreepsNearby: 0,
      enemyCreepsNearby: 4,
      nearestEnemyTower: {
        name: "npc_dota_badguys_tower2_bot",
        lane: "bottom",
        distance: 1_200,
        position: { x: 500, y: 500 },
      },
      enemyTeleportThreat: true,
      towerDiveRisk: true,
      unsupportedPush: true,
    };
    const awarePrompt = buildCoachPrompt({ ...request, state: semantic }, context);
    assert.match(awarePrompt, /"state":"dead","confidence":"inferred"/);
    assert.match(awarePrompt, /"confirmedDead":true/);
    assert.match(awarePrompt, /"enemyTeleportThreat":true/);
    assert.match(awarePrompt, /"unsupportedPush":true/);

    semantic.me.level = 1;
    semantic.map.clockTime = 30;
    semantic.map.gameTime = 30;
    const openingPrompt = buildCoachPrompt({ ...request, state: semantic }, context);
    const openingAnalystPrompt = buildCombatReadinessPrompt({ ...request, state: semantic }, context);
    assert.match(openingPrompt, /"enemyLevels":"not_exposed_by_gsi"/);
    assert.match(openingPrompt, /"enemyUltimateAvailability":"not_plausible_without_cast_evidence"/);
    assert.match(openingPrompt, /No enemy ultimate and no unsupported lethal\/burst claim/);
    assert.match(openingAnalystPrompt, /"enemyUltimateAvailability":"not_plausible_without_cast_evidence"/);
    assert.match(openingAnalystPrompt, /Enemy levels are unknown; obey progression/);
  } finally {
    knowledge.close();
  }
});
