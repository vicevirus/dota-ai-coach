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
    abilities: [],
    items: [{ name: "item_blink", slot: "slot0", cooldownSeconds: 0 }],
  },
  visibleMinimapHeroes: [{ name: "npc_dota_hero_largo", team: 3, x: 320, y: 280 }],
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

async function infer(engine: OmpCoachEngine): Promise<ReturnType<typeof coachDecisionSchema.parse>> {
  try {
    return parse(await engine.prompt(request, () => {}));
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
  console.log("DOTA_KNOWLEDGE_COMPARISON", JSON.stringify({
    model,
    scenario: "Macro check with enemy Largo 284 units from Meepo",
    baseline,
    grounded,
    baselineNamesCurrentMechanic: currentMechanic.test(`${baseline.action} ${baseline.speak}`),
    groundedNamesCurrentMechanic: currentMechanic.test(`${grounded.action} ${grounded.speak}`),
  }));
} finally {
  knowledge.close();
}
