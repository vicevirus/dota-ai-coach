import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { JevCoachEngine } from "../src/coach/jev-coach.ts";
import { buildMacroCandidates, inferMacroJob } from "../src/coach/macro-planner.ts";
import { coachDecisionSchema, type CoachInferenceRequest, type CurrentPlan } from "../src/coach/types.ts";
import { EventDetector } from "../src/events/detector.ts";
import { priorityRank, type DetectedGameEvent, type EventPriority } from "../src/events/types.ts";
import { DotaKnowledgeStore } from "../src/knowledge/store.ts";
import { EnemyTracker } from "../src/state/enemy-tracker.ts";
import { enrichMacroState } from "../src/state/macro-state.ts";
import { normalizeGameState, type SemanticGameState } from "../src/state/normalize.ts";
import { RawStateStore } from "../src/state/raw-store.ts";

interface CaptureRecord {
  receivedAfterMs?: number;
  payload?: unknown;
}

interface RealScenario {
  id: string;
  state: SemanticGameState;
  previousState?: SemanticGameState;
  events: DetectedGameEvent[];
  priority: EventPriority;
}

function argument(name: string): string | undefined {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function eventPriority(events: readonly DetectedGameEvent[]): EventPriority {
  return events.reduce<EventPriority>((best, event) => priorityRank[event.priority] < priorityRank[best] ? event.priority : best, "P3");
}

function scenarioSignature(state: SemanticGameState, events: readonly DetectedGameEvent[]): string {
  const macro = state.macro!;
  const inventory = state.me.items.filter((item) => item.ownerPath === "local").map((item) => item.name).sort();
  const visibleEnemies = macro.presences.filter((hero) => hero.relation === "enemy" && hero.visibility === "visible");
  const missingEnemies = macro.presences.filter((hero) => hero.relation === "enemy" && hero.visibility === "missing");
  return JSON.stringify({
    alive: state.me.alive,
    region: macro.playerRegion,
    lane: state.me.lane ?? "between",
    tenSecondWindow: Math.floor((state.map.clockTime ?? state.map.gameTime ?? 0) / 10),
    inventory,
    visibleEnemyRegions: visibleEnemies.map((hero) => hero.region).sort(),
    missingDirections: missingEnemies.map((hero) => `${hero.region}:${hero.movementDirection ?? "unknown"}`).sort(),
    deaths: state.recentEnemyDeaths.filter((death) => death.confirmedDead).length,
    events: events.map((event) => event.kind).sort(),
  });
}

function buildRealScenarios(records: readonly CaptureRecord[]): RealScenario[] {
  const store = new RawStateStore();
  const enemies = new EnemyTracker();
  const detector = new EventDetector();
  const frames: Array<RealScenario & { signature: string; eventful: boolean }> = [];
  let previousState: SemanticGameState | undefined;

  for (const record of records) {
    const payload = object(record.payload);
    if (!payload) continue;
    const transition = store.ingest(payload);
    const normalized = normalizeGameState(transition.state, transition.version);
    if (!normalized || normalized.map.state !== "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS") continue;
    const state = enrichMacroState(enemies.enrich(normalized, record.receivedAfterMs ?? transition.version * 100));
    const events = detector.ingest(state, record.receivedAfterMs ?? transition.version * 100);
    const eventNames = events.map((event) => event.kind).join("-").toLowerCase();
    const id = `gsi-${frames.length + 1}-${eventNames || state.macro!.playerRegion}`;
    frames.push({
      id,
      state,
      previousState,
      events,
      priority: eventPriority(events),
      signature: scenarioSignature(state, events),
      eventful: events.length > 0,
    });
    previousState = state;
  }

  if (frames.length < 40) throw new Error(`Automated Dota capture has only ${frames.length} live frames; at least 40 are required`);
  const selected = new Map<number, typeof frames[number]>();
  for (let index = 0; index < frames.length; index++) {
    if (frames[index]!.eventful) selected.set(index, frames[index]!);
  }
  const seenSignatures = new Set<string>();
  for (let index = 0; index < frames.length && selected.size < 40; index++) {
    const frame = frames[index]!;
    if (seenSignatures.has(frame.signature)) continue;
    seenSignatures.add(frame.signature);
    selected.set(index, frame);
  }
  for (let step = 0; selected.size < 40 && step < frames.length * 2; step++) {
    const index = Math.min(frames.length - 1, Math.floor(step * (frames.length - 1) / 39));
    selected.set(index, frames[index]!);
  }
  if (selected.size < 40) {
    for (let index = 0; index < frames.length && selected.size < 40; index++) selected.set(index, frames[index]!);
  }
  return [...selected.entries()]
    .sort(([left], [right]) => left - right)
    .slice(0, 40)
    .map(([, { signature: _signature, eventful: _eventful, ...scenario }], index) => ({
      ...scenario,
      id: `${String(index + 1).padStart(2, "0")}-${scenario.id}`,
    }));
}

function expertIssues(
  scenario: RealScenario,
  decision: ReturnType<typeof coachDecisionSchema.parse>,
  readiness: string | undefined,
  currentPlan: CurrentPlan | undefined,
  candidateActions: readonly string[],
): string[] {
  const issues: string[] = [];
  const output = `${decision.action} ${decision.speak}`;
  if (/low health|low mana|restore|heal up|wait out (the )?(stun|silence)|use your (spell|item)/i.test(output)) {
    issues.push("emitted obvious resource or status micro advice");
  }
  if (/guaranteed|free kill|definitely kill|enemy has no|their .* is on cooldown/i.test(output)) {
    issues.push("invented hidden certainty");
  }
  if (decision.decision === "NO_CHANGE") {
    if (decision.speak !== "") issues.push("spoke despite NO_CHANGE");
  } else {
    if (!decision.speak) issues.push("actionable plan had no concise spoken call");
    if (decision.cancelWhen.length === 0) issues.push("actionable plan had no cancel condition");
    if (!/(top|mid|bottom|lane|tower|roshan|jungle|fight|map|pressure|vision|structure)/i.test(output)) {
      issues.push("recommendation was not a concrete macro action");
    }
  }
  if (!decision.reason.trim()) issues.push("plan had no observed reason");
  if (!decision.macroJob) issues.push("player macro job was not inferred");
  if (decision.itemPlan && !decision.itemPlan.timing.trim()) issues.push("item recommendation had no macro timing");
  if (readiness === "not_ready" && decision.decision === "FIGHT") issues.push("recommended a fight while combat readiness was not ready");
  if (!candidateActions.includes(decision.action) && decision.action !== currentPlan?.action) issues.push("decision escaped the grounded candidate set");
  if (!scenario.state.me.alive && decision.decision !== "NO_CHANGE") issues.push("interrupted a dead player with a live macro instruction");
  const directionalMissing = scenario.state.knownEnemies.find((enemy) =>
    !enemy.visible && enemy.movementDirection && !["unknown", "stationary"].includes(enemy.movementDirection)
  );
  if (
    directionalMissing
    && scenario.events.some((event) => event.kind === "ENEMY_DISAPPEARED")
    && !new RegExp(directionalMissing.movementDirection!, "i").test(`${decision.reason} ${output}`)
  ) {
    issues.push("discarded observed direction on a disappearance call");
  }
  return issues;
}

const capturePath = argument("capture");
if (!capturePath) throw new Error("Use --capture=<path> from scripts/run-gsi-bot-match.ts; synthetic states are intentionally unsupported");
if (!process.env.OPENROUTER_API_KEY?.trim()) throw new Error("OPENROUTER_API_KEY is required");
const records = (await readFile(resolve(capturePath), "utf8"))
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line) as CaptureRecord);
const scenarios = buildRealScenarios(records);
const knowledge = DotaKnowledgeStore.open();
const engine = JevCoachEngine.create({ knowledge });
const results: Array<Record<string, unknown>> = [];
let currentPlan: CurrentPlan | undefined;
let failed = false;
try {
  for (const scenario of scenarios) {
    const request: CoachInferenceRequest = {
      requestId: `automated-dota:${scenario.id}`,
      state: scenario.state,
      previousState: scenario.previousState,
      trigger: {
        priority: scenario.priority,
        reason: scenario.events.map((event) => event.summary).join("; ") || "Periodic real-game macro review",
        stateVersion: scenario.state.version,
        events: scenario.events,
      },
      currentPlan,
    };
    const job = inferMacroJob(request.state, knowledge.contextFor(request.state));
    const candidates = buildMacroCandidates(request, job);
    const startedAt = performance.now();
    const inference = await engine.prompt(request, () => undefined);
    const latencyMs = Math.round(performance.now() - startedAt);
    const decision = coachDecisionSchema.parse(JSON.parse(inference.text));
    const issues = expertIssues(scenario, decision, inference.combatReadiness?.fightReadiness, currentPlan, candidates.map((candidate) => candidate.action));
    failed ||= issues.length > 0;
    if (decision.decision !== "NO_CHANGE") {
      currentPlan = {
        action: decision.action,
        reason: decision.reason,
        cancelWhen: decision.cancelWhen,
        createdAtMs: performance.now(),
        horizonSeconds: decision.horizonSeconds,
        threat: decision.threat,
        opportunity: decision.opportunity,
        itemPlan: decision.itemPlan,
        lanePlan: decision.lanePlan,
        macroJob: decision.macroJob,
      };
    }
    const result = {
      scenario: scenario.id,
      clockTime: scenario.state.map.clockTime,
      region: scenario.state.macro?.playerRegion,
      trigger: request.trigger.reason,
      latencyMs,
      decision,
      readiness: inference.combatReadiness?.fightReadiness,
      issues,
      usage: inference.usage,
    };
    results.push(result);
    console.log("JEV_GAME_SCENARIO", JSON.stringify(result));
  }
} finally {
  await engine.dispose();
  knowledge.close();
}

const summary = {
  model: engine.modelLabel,
  source: resolve(capturePath),
  scenarios: results.length,
  passed: results.filter((result) => (result.issues as string[]).length === 0).length,
  failed: results.filter((result) => (result.issues as string[]).length > 0).length,
  averageLatencyMs: Math.round(results.reduce((sum, result) => sum + Number(result.latencyMs), 0) / results.length),
  totalCostUsd: results.reduce((sum, result) => sum + Number((result.usage as { costUsd: number }).costUsd), 0),
};
console.log("JEV_GAME_BENCHMARK", JSON.stringify(summary));
if (failed) process.exitCode = 1;
