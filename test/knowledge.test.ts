import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionsResponse } from "@openrouter/sdk/models";
import { z } from "zod";
import { JevCoachEngine } from "../src/coach/jev-coach.ts";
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

test("loads current-patch mechanics and excludes unavailable draft heroes", () => {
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

    semantic.draft = {
      activeTeam: 2,
      isPick: true,
      picks: [{ type: "pick", team: 2, order: 0, hero: "meepo", internalName: "npc_dota_hero_meepo" }],
      bans: [{ type: "ban", team: 3, order: 0, hero: "largo", internalName: "npc_dota_hero_largo" }],
    };
    const available = knowledge.availableDraftHeroes(semantic);
    assert.ok(available.length > 100);
    assert.equal(available.some((hero) => hero.internalName === "npc_dota_hero_meepo"), false);
    assert.equal(available.some((hero) => hero.internalName === "npc_dota_hero_largo"), false);
    assert.ok(available.some((hero) => hero.name === "Axe" && hero.roles.length > 0));
  } finally {
    knowledge.close();
  }
});

test("JEV receives current-patch enemy mechanics for fight and item decisions", async () => {
  const knowledge = DotaKnowledgeStore.open();
  let sentState: unknown;
  try {
    const engine = JevCoachEngine.create({
      knowledge,
      runDecisions: async (request) => {
        sentState = request.state;
        assert.match(request.questions.item?.instructions ?? "", /matchupFacts/);
        const answers: DecisionsResponse["answers"] = {};
        for (const [name, question] of Object.entries(request.questions)) {
          if (question.type === "choice") {
            const choice = Object.keys(question.criteria)[0];
            if (!choice) throw new Error(`Question ${name} had no choices`);
            answers[name] = { type: "choice", choice, confidence: 0.8 };
          } else if (question.type === "noul") {
            answers[name] = { type: "noul", noul: 0.8 };
          }
        }
        return {
          model: "typesafe/jev-1.13-20260917",
          answers,
          usage: { inputTokens: 900, outputTokens: 60 },
        };
      },
    });

    await engine.prompt({
      requestId: "matchup:1",
      state: state(),
      trigger: { priority: "P1", reason: "Largo stayed missing from mid", stateVersion: 12, events: [] },
    }, () => undefined);

    const parsedState = z.object({
      matchupFacts: z.array(z.object({
        hero: z.string(),
        keyAbilities: z.array(z.object({ name: z.string(), tags: z.array(z.string()) })),
      })),
    }).parse(sentState);
    const largo = parsedState.matchupFacts.find((hero) => hero.hero === "Largo");
    assert.ok(largo?.keyAbilities.some((ability) => ability.name === "Frogstomp" && ability.tags.includes("stun")));
    assert.ok(largo?.keyAbilities.some((ability) => ability.name === "Catchy Lick" && ability.tags.includes("dispel")));
  } finally {
    knowledge.close();
  }
});

test("JEV draft coaching selects only heroes still available from GSI", async () => {
  const knowledge = DotaKnowledgeStore.open();
  try {
    const semantic = state();
    semantic.me.hero = "unselected";
    semantic.me.internalName = "";
    semantic.draft = {
      activeTeam: 2,
      isPick: true,
      remainingSeconds: 14,
      picks: [{ type: "pick", team: 2, order: 0, hero: "meepo", internalName: "npc_dota_hero_meepo" }],
      bans: [{ type: "ban", team: 3, order: 0, hero: "largo", internalName: "npc_dota_hero_largo" }],
    };
    const engine = JevCoachEngine.create({
      knowledge,
      runDecisions: async (request) => {
        const question = request.questions.draftHero;
        if (!question || question.type !== "choice") throw new Error("Missing draft hero choice");
        const entries = Object.entries(question.criteria);
        assert.equal(entries.some(([, criterion]) => String(criterion).startsWith("Meepo:")), false);
        assert.equal(entries.some(([, criterion]) => String(criterion).startsWith("Largo:")), false);
        const axe = entries.find(([, criterion]) => String(criterion).startsWith("Axe:"));
        if (!axe) throw new Error("Axe was not an available draft candidate");
        return {
          model: "typesafe/jev-1.13-20260917",
          answers: { draftHero: { type: "choice", choice: axe[0], confidence: 0.82 } },
          usage: { inputTokens: 1_200, outputTokens: 20 },
        };
      },
    });

    const inference = await engine.prompt({
      requestId: "draft:1",
      state: semantic,
      trigger: { priority: "P1", reason: "Draft state changed", stateVersion: semantic.version, events: [] },
    }, () => undefined);
    assert.deepEqual(JSON.parse(inference.text), {
      decision: "ACT",
      action: "Pick Axe.",
      speak: "Pick Axe.",
      reason: "Axe best fits the supplied current draft and patch-role evidence.",
      cancelWhen: [],
      horizonSeconds: 14,
      urgency: "normal",
      threat: null,
      opportunity: null,
      itemPlan: null,
      macroJob: null,
      lanePlan: null,
    });
  } finally {
    knowledge.close();
  }
});
