import { OmpCoachEngine } from "../src/coach/omp-coach.ts";
import { coachDecisionSchema, type CoachInferenceRequest } from "../src/coach/types.ts";
import { DotaKnowledgeStore } from "../src/knowledge/store.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

const state: SemanticGameState = {
  version: 41,
  map: {
    matchId: "knowledge-evaluation",
    gameTime: 1_180,
    clockTime: 1_120,
    state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
    paused: false,
  },
  me: {
    hero: "meepo",
    internalName: "npc_dota_hero_meepo",
    team: 2,
    level: 15,
    alive: true,
    respawnSeconds: 0,
    hp: 1_250,
    maxHp: 1_800,
    hpPct: 69.44,
    mana: 640,
    maxMana: 1_000,
    manaPct: 64,
    position: { x: 100, y: 100 },
    statuses: [],
    permanentBuffs: [],
    abilities: [],
    items: [{ name: "item_blink", ownerPath: "local", slot: "slot0", cooldownSeconds: 0 }],
  },
  visibleMinimapHeroes: [{ name: "npc_dota_hero_largo", team: 3, x: 320, y: 280 }],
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

const request: CoachInferenceRequest = {
  requestId: "knowledge-comparison:41",
  state,
  trigger: {
    priority: "P3",
    reason: "PERIODIC",
    stateVersion: state.version,
    events: [],
  },
};

function parse(raw: string): ReturnType<typeof coachDecisionSchema.parse> {
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first < 0 || last < first) throw new Error("Coach response contained no JSON object");
  return coachDecisionSchema.parse(JSON.parse(raw.slice(first, last + 1)));
}

async function infer(engine: OmpCoachEngine) {
  try {
    const result = await engine.prompt(request, () => {});
    return { decision: parse(result.text), usage: result.usage };
  } finally {
    await engine.dispose();
  }
}

const knowledge = DotaKnowledgeStore.open();
try {
  const baselineEngine = await OmpCoachEngine.create({ model: process.env.COACH_MODEL, thinkingLevel: "low" });
  const baseline = await infer(baselineEngine);
  const groundedEngine = await OmpCoachEngine.create({ model: process.env.COACH_MODEL, thinkingLevel: "low", knowledge });
  const model = groundedEngine.modelLabel;
  const grounded = await infer(groundedEngine);
  const currentMechanic = /frogstomp|ministun|catchy lick|pull|dispel|rhapsody|song/i;
  const groundedText = [
    grounded.decision.action,
    grounded.decision.speak,
    grounded.decision.threat?.danger,
    grounded.decision.opportunity?.condition,
    grounded.decision.itemPlan?.reason,
  ].filter(Boolean).join(" ");
  if (!currentMechanic.test(groundedText)) throw new Error("Grounded decision did not name a current Largo mechanic");
  if (/\b(definitely|guaranteed|free)\s+kill\b|\bcan kill \w+ now\b/i.test(groundedText)) {
    throw new Error("Grounded decision made an unsupported definite-kill claim");
  }
  for (const [label, usage] of [["baseline", baseline.usage], ["grounded", grounded.usage]] as const) {
    if (Object.values(usage).some((value) => !Number.isFinite(value) || value < 0)) throw new Error(`${label} usage was invalid`);
  }
  const candidateNames = new Set(knowledge.contextFor(state).itemCandidates.flatMap((item) => [item.name.toLowerCase(), item.internalName.toLowerCase()]));
  const plannedItem = grounded.decision.itemPlan?.nextItem.toLowerCase();
  if (!plannedItem || !candidateNames.has(plannedItem)) throw new Error("Grounded item plan was not a current-patch candidate");
  console.log("DOTA_KNOWLEDGE_COMPARISON", JSON.stringify({
    model,
    scenario: "Macro check with enemy Largo 284 units from Meepo",
    baseline,
    grounded,
    baselineNamesCurrentMechanic: currentMechanic.test(`${baseline.decision.action} ${baseline.decision.speak}`),
    groundedNamesCurrentMechanic: true,
  }));
} finally {
  knowledge.close();
}
