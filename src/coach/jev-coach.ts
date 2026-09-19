import { OpenRouter } from "@openrouter/sdk";
import type {
  DecisionsResponse,
  DecisionsRequest,
  Questions,
} from "@openrouter/sdk/models";
import type { DotaKnowledgeStore, DraftHeroCandidate, MatchKnowledge } from "../knowledge/store.ts";
import {
  buildMacroCandidates,
  candidateIsUseful,
  inferMacroJob,
  type MacroActionCandidate,
  type MacroJob,
} from "./macro-planner.ts";
import type { SemanticGameState, VisibleMinimapHero } from "../state/normalize.ts";
import {
  coachDecisionSchema,
  type CoachDecision,
  type CoachInferenceEngine,
  type CoachInferenceRequest,
  type CoachInferenceResult,
  type CoachInferenceUsage,
  type CombatReadinessAssessment,
} from "./types.ts";

const DEFAULT_MODEL = "typesafe/jev-1.13";
const CHANGE_THRESHOLD = 0.62;
type DecisionKind = "ACT" | "WARNING" | "FIGHT" | "OBJECTIVE";


interface NamedCandidate<T> {
  id: string;
  value: T;
  criterion: string;
}
interface LanePlanCandidate extends NamedCandidate<{
  recommendedLane: "top" | "mid" | "bottom";
  reason: string;
}> {}


interface ChoiceResult {
  choice: string;
  confidence: number;
}

export type JevDecisionsRunner = (request: DecisionsRequest, signal: AbortSignal) => Promise<DecisionsResponse>;

export interface JevCoachOptions {
  model?: string;
  apiKey?: string;
  knowledge?: DotaKnowledgeStore;
  runDecisions?: JevDecisionsRunner;
}

function cleanName(value: string): string {
  return value.replace(/^item_/, "").replace(/^npc_dota_hero_/, "").replaceAll("_", " ");
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function normalizedModel(model: string | undefined): string {
  const selected = model?.trim() || DEFAULT_MODEL;
  return selected.startsWith("openrouter/") ? selected.slice("openrouter/".length) : selected;
}

function resourceBand(percent: number): "critical" | "low" | "usable" | "healthy" {
  if (percent <= 25) return "critical";
  if (percent <= 45) return "low";
  if (percent <= 70) return "usable";
  return "healthy";
}

function matchPhase(state: SemanticGameState): "draft" | "opening" | "early" | "mid" | "late" | "unknown" {
  if (state.draft) return "draft";
  const seconds = state.map.clockTime ?? state.map.gameTime;
  if (seconds === undefined) return "unknown";
  if (seconds <= 180) return "opening";
  if (seconds <= 900) return "early";
  if (seconds <= 1_800) return "mid";
  return "late";
}

function distanceFromPlayer(state: SemanticGameState, hero: VisibleMinimapHero): number | undefined {
  if (!state.me.position || hero.x === undefined || hero.y === undefined) return undefined;
  return Math.round(Math.hypot(state.me.position.x - hero.x, state.me.position.y - hero.y));
}

function distanceBand(distance: number | undefined): string {
  if (distance === undefined) return "distance unknown";
  if (distance <= 1_200) return "immediately nearby";
  if (distance <= 2_500) return "within local fight range";
  if (distance <= 4_000) return "within short rotation range";
  return "far from the player";
}

function visibleSides(state: SemanticGameState): { allies: VisibleMinimapHero[]; enemies: VisibleMinimapHero[] } {
  const allies: VisibleMinimapHero[] = [];
  const enemies: VisibleMinimapHero[] = [];
  for (const hero of state.visibleMinimapHeroes) {
    if (hero.internalName === state.me.internalName) continue;
    if (state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team) enemies.push(hero);
    else allies.push(hero);
  }
  return { allies, enemies };
}

function eventState(request: CoachInferenceRequest): unknown[] {
  return request.trigger.events.slice(0, 8).map((event) => ({
    priority: event.priority,
    kind: event.kind,
    summary: event.summary,
  }));
}

function currentState(request: CoachInferenceRequest, knowledge: MatchKnowledge | undefined, job: MacroJob): Record<string, unknown> {
  const { state } = request;
  const { allies, enemies } = visibleSides(state);
  const knownEnemyState = state.knownEnemies.map((enemy) => ({
    hero: cleanName(enemy.name),
    visibility: enemy.visible ? "visible now" : "missing",
    life: enemy.lifeState,
    lastLane: enemy.lastLane ?? "unknown",
    missingDuration: enemy.missingSeconds === undefined
      ? "unknown"
      : enemy.missingSeconds <= 8 ? "just disappeared" : enemy.missingSeconds <= 25 ? "recently missing" : "missing for a while",
  }));
  return {
    patch: knowledge?.patch ?? "unknown",
    phase: matchPhase(state),
    trigger: { priority: request.trigger.priority, reason: request.trigger.reason, events: eventState(request) },
    observability: {
      alliedPositions: "current minimap coordinates are supplied when present",
      enemyPositions: "only currently visible positions and cached last-seen lanes are supplied; never infer a hidden live position",
      enemyInventories: "not supplied by Dota GSI; never claim an enemy owns or lacks a specific item",
      enemyCooldownsAndHealth: "not supplied; never infer them",
    },
    currentPlan: request.currentPlan ? {
      action: request.currentPlan.action,
      threat: request.currentPlan.threat?.hero ?? "none",
      opportunity: request.currentPlan.opportunity?.hero ?? "none",
      nextItem: request.currentPlan.itemPlan?.nextItem ?? "none",
    } : "none",
    macroJob: job,
    mapModel: state.macro ?? "not yet enriched",
    player: {
      hero: state.me.hero,
      lane: state.me.lane ?? "between lanes",
      life: state.me.alive ? "alive" : "dead",
      respawn: state.me.alive ? "not applicable" : state.me.respawnSeconds <= 10 ? "soon" : "not soon",
      health: resourceBand(state.me.hpPct),
      mana: resourceBand(state.me.manaPct),
      statuses: state.me.statuses.length ? state.me.statuses : ["none"],
      activeAbilities: state.me.abilities.filter((ability) => ability.level > 0 && !ability.passive && ability.canCast).map((ability) => cleanName(ability.name)),
      unavailableAbilities: state.me.abilities.filter((ability) => ability.level > 0 && !ability.passive && !ability.canCast).map((ability) => cleanName(ability.name)),
      activeItems: state.me.items.filter((item) => item.ownerPath === "local" && item.canCast).map((item) => cleanName(item.name)),
      inventory: state.me.items.filter((item) => item.ownerPath === "local").map((item) => cleanName(item.name)),
      progression: state.me.level <= 2 ? "local hero is at opening levels; do not assume enemy ultimates without direct evidence" : "enemy levels and learned spells are unknown",
    },
    lane: {
      alliedCreepsNearby: state.laneSafety.alliedCreepsNearby ? "yes" : "no",
      enemyCreepsNearby: state.laneSafety.enemyCreepsNearby ? "yes" : "no",
      alliedTowerNearby: state.laneSafety.nearestAlliedTower && state.laneSafety.nearestAlliedTower.distance <= 2_500 ? "yes" : "no",
      enemyTowerNearby: state.laneSafety.nearestEnemyTower && state.laneSafety.nearestEnemyTower.distance <= 2_500 ? "yes" : "no",
      enemyTeleportThreat: state.laneSafety.enemyTeleportThreat ? "present" : "not detected",
      towerDiveRisk: state.laneSafety.towerDiveRisk ? "present" : "not detected",
      unsupportedPush: state.laneSafety.unsupportedPush ? "present" : "not detected",
    },
    macroObjectives: {
      roshan: state.objectives?.roshan ? {
        alive: state.objectives.roshan.alive ?? "unknown",
        health: state.objectives.roshan.healthPct === undefined ? "unknown" : resourceBand(state.objectives.roshan.healthPct),
        state: state.objectives.roshan.state ?? "unknown",
        phaseTimeRemaining: state.objectives.roshan.phaseTimeRemaining ?? "unknown",
      } : "not supplied",
      towers: {
        allied: state.structures?.alliedTowers.map((tower) => ({ name: tower.name, lane: tower.lane ?? "unknown" })) ?? [],
        enemy: state.structures?.enemyTowers.map((tower) => ({ name: tower.name, lane: tower.lane ?? "unknown" })) ?? [],
      },
    },
    visibleAllies: allies.map((hero) => ({ hero: cleanName(hero.name), lane: hero.lane ?? "unknown", proximity: distanceBand(distanceFromPlayer(state, hero)) })),
    visibleEnemies: enemies.map((hero) => ({ hero: cleanName(hero.name), lane: hero.lane ?? "unknown", proximity: distanceBand(distanceFromPlayer(state, hero)) })),
    knownEnemies: knownEnemyState,
    confirmedEnemyDeaths: state.recentEnemyDeaths.filter((death) => death.confirmedDead).map((death) => cleanName(death.hero ?? "unknown enemy")),
    matchupFacts: knowledge?.heroes.map((hero) => ({
      hero: hero.name,
      relation: hero.relation,
      roles: hero.roles,
      threatTraits: hero.threatTags,
      keyAbilities: hero.abilities.slice(0, 6).map((ability) => ({
        name: ability.name,
        ultimate: ability.ultimate,
        tags: ability.tags,
        damageType: ability.damageType ?? "unknown",
        piercesImmunity: ability.piercesImmunity ?? "unknown",
        dispellable: ability.dispellable ?? "unknown",
      })),
    })) ?? [],
    changedFacts: changedFacts(request.previousState, state),
  };
}

function changedFacts(previous: SemanticGameState | undefined, state: SemanticGameState): string[] {
  if (!previous) return ["initial coaching decision"];
  const changes: string[] = [];
  const previousHealth = resourceBand(previous.me.hpPct);
  const health = resourceBand(state.me.hpPct);
  if (previousHealth !== health) changes.push(`health changed from ${previousHealth} to ${health}`);
  const previousMana = resourceBand(previous.me.manaPct);
  const mana = resourceBand(state.me.manaPct);
  if (previousMana !== mana) changes.push(`mana changed from ${previousMana} to ${mana}`);
  if (previous.me.alive !== state.me.alive) changes.push(state.me.alive ? "player respawned" : "player died");
  if (previous.me.lane !== state.me.lane) changes.push(`player moved to ${state.me.lane ?? "between lanes"}`);
  if (previous.me.level !== state.me.level) changes.push(`level changed from ${previous.me.level} to ${state.me.level}`);
  const priorAbilities = new Map(previous.me.abilities.map((ability) => [ability.name, ability]));
  for (const ability of state.me.abilities) {
    const prior = priorAbilities.get(ability.name);
    if (!prior || ability.passive || ability.level === 0 || prior.canCast === ability.canCast) continue;
    changes.push(`${cleanName(ability.name)} became ${ability.canCast ? "ready" : "unavailable"}`);
  }
  const priorItems = new Set(previous.me.items.map((item) => item.name));
  for (const item of state.me.items) if (!priorItems.has(item.name)) changes.push(`acquired ${cleanName(item.name)}`);
  const priorItemReadiness = new Map(previous.me.items.map((item) => [item.name, item.canCast]));
  for (const item of state.me.items) {
    const priorCanCast = priorItemReadiness.get(item.name);
    if (priorCanCast !== undefined && priorCanCast !== item.canCast) changes.push(`${cleanName(item.name)} became ${item.canCast ? "ready" : "unavailable"}`);
  }
  const priorAlliedTowers = previous.structures?.alliedTowers.length;
  const alliedTowers = state.structures?.alliedTowers.length;
  if (priorAlliedTowers !== undefined && alliedTowers !== undefined && priorAlliedTowers !== alliedTowers) {
    changes.push(`allied tower count changed from ${priorAlliedTowers} to ${alliedTowers}`);
  }
  const priorEnemyTowers = previous.structures?.enemyTowers.length;
  const enemyTowers = state.structures?.enemyTowers.length;
  if (priorEnemyTowers !== undefined && enemyTowers !== undefined && priorEnemyTowers !== enemyTowers) {
    changes.push(`enemy tower count changed from ${priorEnemyTowers} to ${enemyTowers}`);
  }
  if (changes.length === 0) changes.push("no material player-state change detected");
  return changes.slice(0, 8);
}


function choiceCriteria<T>(candidates: readonly NamedCandidate<T>[]): Record<string, string> {
  return Object.fromEntries(candidates.map((candidate) => [candidate.id, candidate.criterion]));
}

function actionCriteria(candidates: readonly MacroActionCandidate[]): Record<string, string> {
  return Object.fromEntries(candidates.map((candidate) => [candidate.id, candidate.criterion]));
}

function heroCandidates(state: SemanticGameState, knowledge: MatchKnowledge | undefined, includeNone: boolean): NamedCandidate<string>[] {
  const knownByName = new Map((knowledge?.heroes ?? []).map((hero) => [cleanName(hero.name).toLowerCase(), hero]));
  const result: NamedCandidate<string>[] = [];
  const seen = new Set<string>();
  for (const enemy of state.knownEnemies) {
    const name = cleanName(enemy.name);
    const key = name.toLowerCase();
    if (seen.has(key) || enemy.lifeState === "dead") continue;
    seen.add(key);
    const facts = knownByName.get(key);
    result.push({
      id: `hero_${result.length}`,
      value: name,
      criterion: `${name}: ${enemy.visible ? "visible now" : "currently missing"}; last lane ${enemy.lastLane ?? "unknown"}; known threat traits ${facts?.threatTags.join(", ") || "not supplied"}.`,
    });
  }
  for (const enemy of visibleSides(state).enemies) {
    const name = cleanName(enemy.name);
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const facts = knownByName.get(key);
    result.push({
      id: `hero_${result.length}`,
      value: name,
      criterion: `${name}: visible ${distanceBand(distanceFromPlayer(state, enemy))}; known threat traits ${facts?.threatTags.join(", ") || "not supplied"}.`,
    });
  }
  if (includeNone) result.push({ id: "none", value: "", criterion: "No supplied enemy has enough evidence for this judgment." });
  return result;
}

function opportunityCandidates(state: SemanticGameState, knowledge: MatchKnowledge | undefined): NamedCandidate<string>[] {
  const knownByName = new Map((knowledge?.heroes ?? []).map((hero) => [cleanName(hero.name).toLowerCase(), hero]));
  const result = visibleSides(state).enemies.slice(0, 5).map((enemy, index) => {
    const name = cleanName(enemy.name);
    const facts = knownByName.get(name.toLowerCase());
    return {
      id: `target_${index}`,
      value: name,
      criterion: `${name}: visible ${distanceBand(distanceFromPlayer(state, enemy))} in ${enemy.lane ?? "an unknown lane"}; matchup traits ${facts?.threatTags.join(", ") || "not supplied"}. Choose only as a conditional target, never as a guaranteed kill.`,
    };
  });
  result.push({ id: "none", value: "", criterion: "No visible enemy is a responsible conditional target from the supplied facts." });
  return result;
}

function itemTiming(tags: readonly string[]): string {
  const normalized = tags.map((tag) => tag.toLowerCase());
  if (normalized.some((tag) => tag.includes("dispel") || tag.includes("immunity") || tag.includes("save"))) {
    return "Finish before the next committed grouped fight.";
  }
  if (normalized.some((tag) => tag.includes("mobility") || tag.includes("blink"))) {
    return "Treat completion as a rotation and initiation timing.";
  }
  if (normalized.some((tag) => tag.includes("farm") || tag.includes("attack"))) {
    return "Buy only while the active plan remains farm-first.";
  }
  return "Complete before replacing the current macro plan with a higher-risk move.";
}

function itemCandidates(request: CoachInferenceRequest, knowledge: MatchKnowledge | undefined): NamedCandidate<{ name: string; reason: string; timing: string }>[] {
  const result: NamedCandidate<{ name: string; reason: string; timing: string }>[] = [];
  const currentItem = request.currentPlan?.itemPlan;
  if (currentItem && !request.state.me.items.some((item) => cleanName(item.name).toLowerCase() === currentItem.nextItem.toLowerCase())) {
    result.push({
      id: `item_${result.length}`,
      value: { name: currentItem.nextItem, reason: currentItem.reason, timing: currentItem.timing },
      criterion: `${currentItem.nextItem}: preserve the current item timing unless inventory or a relevant matchup fact materially changed.`,
    });
  }
  for (const item of knowledge?.itemCandidates.slice(0, 10) ?? []) {
    if (result.some((candidate) => candidate.value.name.toLowerCase() === item.name.toLowerCase())) continue;
    const reason = item.description || (item.tags.length ? `Provides ${item.tags.slice(0, 3).join(", ")}.` : "Popular next item for this hero.");
    const timing = itemTiming(item.tags);
    result.push({
      id: `item_${result.length}`,
      value: { name: item.name, reason: reason.slice(0, 240), timing },
      criterion: `${item.name}: ${reason} Macro timing: ${timing} Candidate popularity rank ${item.rank}; choose for matchup utility, not rank alone.`,
    });
  }
  result.push({ id: "none", value: { name: "", reason: "", timing: "" }, criterion: "No supplied item candidate has enough matchup support to recommend now." });
  return result;
}
function lanePlanContext(
  state: SemanticGameState,
  knowledge: MatchKnowledge | undefined,
): {
  candidates: LanePlanCandidate[];
  currentLane: "top" | "mid" | "bottom" | "between_lanes";
  team: NonNullable<CoachDecision["lanePlan"]>["team"];
  opponents: NonNullable<CoachDecision["lanePlan"]>["opponents"];
} | undefined {
  if (!knowledge || !state.me.position) return undefined;
  const heroFacts = new Map(knowledge.heroes.map((hero) => [cleanName(hero.name).toLowerCase(), hero]));
  const team: NonNullable<CoachDecision["lanePlan"]>["team"] = [{
    hero: cleanName(state.me.hero),
    lane: state.me.lane ?? "between_lanes",
    position: state.me.position,
  }];
  for (const ally of visibleSides(state).allies) {
    if (team.length >= 5) break;
    team.push({
      hero: cleanName(ally.name),
      lane: ally.lane ?? "between_lanes",
      position: ally.x !== undefined && ally.y !== undefined ? { x: ally.x, y: ally.y } : null,
    });
  }
  const opponents: NonNullable<CoachDecision["lanePlan"]>["opponents"] = state.knownEnemies.slice(0, 5).map((enemy) => ({
    hero: cleanName(enemy.name),
    lane: enemy.lastLane ?? "unknown",
    visibility: enemy.lifeState === "dead" ? "dead" : enemy.visible ? "visible" : "missing",
    position: enemy.lastPosition ?? null,
  }));
  for (const enemy of visibleSides(state).enemies) {
    const hero = cleanName(enemy.name);
    const existing = opponents.find((opponent) => opponent.hero.toLowerCase() === hero.toLowerCase());
    const position = enemy.x !== undefined && enemy.y !== undefined ? { x: enemy.x, y: enemy.y } : null;
    if (existing) {
      existing.visibility = "visible";
      existing.lane = enemy.lane ?? existing.lane;
      existing.position = position ?? existing.position;
    } else if (opponents.length < 5) {
      opponents.push({ hero, lane: enemy.lane ?? "unknown", visibility: "visible", position });
    }
  }
  const currentLane = state.me.lane ?? state.laneSafety.lane ?? "between_lanes";
  const selfFacts = knowledge.heroes.find((hero) => hero.relation === "self");
  const selfRoles = selfFacts?.roles.join(", ") || "roles unavailable";
  const teamSummary = team.map((hero) => {
    const roles = heroFacts.get(hero.hero.toLowerCase())?.roles.slice(0, 3).join("/") || "roles unknown";
    return `${hero.hero} ${hero.lane} (${roles})`;
  }).join("; ");
  const opponentSummary = opponents.map((hero) => {
    const facts = heroFacts.get(hero.hero.toLowerCase());
    const traits = facts?.threatTags.slice(0, 3).join("/") || "traits unknown";
    return `${hero.hero} ${hero.visibility} ${hero.lane} (${traits})`;
  }).join("; ") || "no enemy lane positions supplied";
  const candidates = (["top", "mid", "bottom"] as const).map((lane) => {
    const occupants = team.filter((hero) => hero.hero !== cleanName(state.me.hero) && hero.lane === lane);
    const occupancy = occupants.length
      ? `${occupants.map((hero) => hero.hero).join(" and ")} already observed ${lane}`
      : `no ally currently observed ${lane}`;
    const opposing = opponents.filter((hero) => hero.lane === lane && hero.visibility !== "dead");
    const opposition = opposing.length
      ? `${opposing.map((hero) => `${hero.hero} ${hero.visibility}`).join(" and ")} on ${lane}`
      : `no living enemy currently tracked on ${lane}`;
    const reason = `${cleanName(state.me.hero)} roles: ${selfRoles}; ${occupancy}; ${opposition}.`;
    return {
      id: `lane_${lane}`,
      value: { recommendedLane: lane, reason },
      criterion: `Recommend ${lane}. ${reason} Allies: ${teamSummary}. Opponents: ${opponentSummary}. Use current-patch roles and threat traits; avoid unnecessary core-role, matchup, or occupancy collisions.`,
    };
  });
  return { candidates, currentLane, team, opponents };
}


function questionChoice(answer: DecisionsResponse["answers"][string] | undefined, allowed: ReadonlySet<string>, name: string): ChoiceResult {
  if (!answer || answer.type !== "choice" || !allowed.has(answer.choice)) throw new Error(`JEV returned an invalid ${name} choice`);
  return { choice: answer.choice, confidence: answer.confidence ?? 0 };
}

function questionNoul(answer: DecisionsResponse["answers"][string] | undefined, name: string): number {
  if (!answer || answer.type !== "noul" || !Number.isFinite(answer.noul)) throw new Error(`JEV returned an invalid ${name} judgment`);
  return clamp(answer.noul, 0, 1);
}

function readinessAssessment(
  request: CoachInferenceRequest,
  readinessChoice: ChoiceResult,
  powerChoice: ChoiceResult,
  target: NamedCandidate<string> | undefined,
  deathCause: string | undefined,
): CombatReadinessAssessment {
  const { state } = request;
  let fightReadiness = readinessChoice.choice as CombatReadinessAssessment["fightReadiness"];
  if (!state.me.alive || state.me.hpPct <= 25 || state.me.statuses.some((status) => ["stunned", "hexed", "disarmed"].includes(status))) {
    fightReadiness = "not_ready";
  }
  const confidenceValue = Math.min(readinessChoice.confidence, powerChoice.confidence);
  const confidence: CombatReadinessAssessment["confidence"] = confidenceValue >= 0.72 ? "high" : confidenceValue >= 0.42 ? "medium" : "low";
  const reasons: string[] = [
    `${resourceBand(state.me.hpPct)} health and ${resourceBand(state.me.manaPct)} mana`,
  ];
  const readyAbilities = state.me.abilities.filter((ability) => ability.level > 0 && !ability.passive && ability.canCast).length;
  const learnedAbilities = state.me.abilities.filter((ability) => ability.level > 0 && !ability.passive).length;
  reasons.push(`${readyAbilities} of ${learnedAbilities} learned active abilities ready`);
  if (state.me.statuses.length) reasons.push(`active statuses: ${state.me.statuses.join(", ")}`);
  const { allies, enemies } = visibleSides(state);
  const nearbyAllies = allies.filter((hero) => (distanceFromPlayer(state, hero) ?? Infinity) <= 2_500).length;
  const nearbyEnemies = enemies.filter((hero) => (distanceFromPlayer(state, hero) ?? Infinity) <= 2_500).length;
  reasons.push(`${nearbyAllies} visible nearby allies and ${nearbyEnemies} visible nearby enemies`);

  const risks: string[] = [];
  if (state.laneSafety.enemyTeleportThreat) risks.push("enemy teleport reinforcement is possible near the enemy tower");
  if (state.laneSafety.towerDiveRisk) risks.push("the visible route carries tower-dive risk");
  if (state.knownEnemies.some((enemy) => !enemy.visible && enemy.lifeState !== "dead")) risks.push("at least one living enemy is missing");
  if (resourceBand(state.me.hpPct) !== "healthy") risks.push(`${resourceBand(state.me.hpPct)} current health`);

  const deathReview = !state.me.alive || request.trigger.events.some((event) => event.kind === "PLAYER_DIED")
    ? {
        confidence: (deathCause === "unknown" ? "possible" : "likely") as "possible" | "likely",
        cause: deathCause === "low_resources"
          ? "The player was exposed with insufficient health or mana."
          : deathCause === "isolated"
            ? "The player was likely too far from visible allied support."
            : deathCause === "outnumbered"
              ? "The supplied local visibility suggests an unfavorable numbers situation."
              : "The supplied telemetry does not identify a reliable death cause.",
        evidence: changedFacts(request.previousState, state).slice(0, 3),
        adjustment: "Re-enter through allied vision and verify local numbers before committing.",
      }
    : null;

  return {
    powerState: powerChoice.choice as CombatReadinessAssessment["powerState"],
    fightReadiness,
    confidence,
    reasons: reasons.slice(0, 4),
    risks: risks.slice(0, 4),
    engageOnlyIf: fightReadiness === "ready" ? "the target remains visible and local numbers do not worsen" : fightReadiness === "conditional" ? "an ally is already present and no additional enemy appears" : null,
    targetPriority: target && target.value && fightReadiness !== "not_ready"
      ? { hero: target.value, why: target.criterion, engageOnlyIf: "the target remains visible, reachable, and not reinforced" }
      : null,
    deathReview,
  };
}

function urgencyFor(request: CoachInferenceRequest, action: MacroActionCandidate): CoachDecision["urgency"] {
  if (request.trigger.priority === "P0") return "critical";
  if (action.kind === "defend" || action.kind === "track" || request.trigger.priority === "P1") return "high";
  if (action.kind === "fight" || action.kind === "objective" || action.kind === "trade" || request.trigger.priority === "P2") return "normal";
  return "low";
}

function decisionKind(action: MacroActionCandidate, urgency: CoachDecision["urgency"]): DecisionKind {
  if (action.kind === "fight") return "FIGHT";
  if (action.kind === "objective") return "OBJECTIVE";
  if ((action.kind === "defend" || action.kind === "track") && (urgency === "high" || urgency === "critical")) return "WARNING";
  return "ACT";
}

function draftQuestion(candidates: readonly DraftHeroCandidate[], action: "pick" | "ban"): Questions {
  return {
    type: "choice",
    instructions: `Choose the single best available Dota 2 hero to ${action} for the local team from the exact candidate set. Use the supplied current draft, patch roles, and matchup traits. Never choose an already picked or banned hero.`,
    criteria: Object.fromEntries(candidates.map((hero, index) => [
      `draft_${index}`,
      `${hero.name}: roles ${hero.roles.join(", ") || "unknown"}; matchup and threat traits ${hero.threatTags.join(", ") || "not supplied"}.`,
    ])),
  };
}

export class JevCoachEngine implements CoachInferenceEngine {
  readonly #knowledge: DotaKnowledgeStore | undefined;
  readonly #model: string;
  readonly #runDecisions: JevDecisionsRunner;
  #activeController: AbortController | undefined;
  #modelLabel: string;

  private constructor(options: JevCoachOptions, runDecisions: JevDecisionsRunner) {
    this.#knowledge = options.knowledge;
    this.#model = normalizedModel(options.model);
    this.#modelLabel = `openrouter/${this.#model}`;
    this.#runDecisions = runDecisions;
  }

  get modelLabel(): string {
    return this.#modelLabel;
  }

  static create(options: JevCoachOptions = {}): JevCoachEngine {
    if (normalizedModel(options.model) !== DEFAULT_MODEL) throw new Error(`JEV coach requires ${DEFAULT_MODEL}, received ${JSON.stringify(options.model)}`);
    if (options.runDecisions) return new JevCoachEngine(options, options.runDecisions);
    const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error("OpenRouter JEV requires OPENROUTER_API_KEY.");
    const client = new OpenRouter({
      apiKey,
      appTitle: "Dota AI Coach",
      httpReferer: "https://github.com/dota-ai-coach",
      timeoutMs: 10_000,
    });
    return new JevCoachEngine(options, (request, signal) => client.alpha.decisions.create(
      { decisionsRequest: request },
      { signal, timeoutMs: 10_000 },
    ));
  }

  async prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<CoachInferenceResult> {
    if (this.#activeController) throw new Error("JEV coach already has an active decision request");
    const controller = new AbortController();
    this.#activeController = controller;
    try {
      return request.state.draft
        ? await this.#promptDraft(request, onTextDelta, controller.signal)
        : await this.#promptLive(request, onTextDelta, controller.signal);
    } finally {
      if (this.#activeController === controller) this.#activeController = undefined;
    }
  }

  async #promptDraft(request: CoachInferenceRequest, onTextDelta: (delta: string) => void, signal: AbortSignal): Promise<CoachInferenceResult> {
    const draft = request.state.draft!;
    const candidates = this.#knowledge?.availableDraftHeroes(request.state) ?? [];
    if (candidates.length < 2) throw new Error("JEV draft coaching requires at least two available hero candidates");
    const action = draft.isPick === false ? "ban" : "pick";
    const response = await this.#runDecisions({
      model: this.#model,
      sessionId: request.requestId,
      state: {
        patch: this.#knowledge?.patch.patch ?? "unknown",
        localTeam: request.state.me.team === 2 ? "radiant" : request.state.me.team === 3 ? "dire" : "unknown",
        action,
        alliedPicks: draft.picks.filter((entry) => entry.team === request.state.me.team).map((entry) => entry.hero),
        enemyPicks: draft.picks.filter((entry) => entry.team !== request.state.me.team).map((entry) => entry.hero),
        bans: draft.bans.map((entry) => entry.hero),
        selectedHero: request.state.me.hero === "unselected" ? "none" : request.state.me.hero,
      },
      questions: { draftHero: draftQuestion(candidates, action) },
    }, signal);
    this.#modelLabel = `openrouter/${response.model}`;
    const selected = questionChoice(response.answers.draftHero, new Set(candidates.map((_, index) => `draft_${index}`)), "draft hero");
    const hero = candidates[Number.parseInt(selected.choice.slice("draft_".length), 10)];
    if (!hero) throw new Error("JEV selected an unavailable draft hero");
    const actionText = `${action === "pick" ? "Pick" : "Ban"} ${hero.name}.`;
    const unchanged = request.currentPlan?.action.toLowerCase() === actionText.toLowerCase();
    const decision = coachDecisionSchema.parse({
      decision: unchanged ? "NO_CHANGE" : "ACT",
      action: actionText,
      speak: unchanged ? "" : actionText,
      reason: `${hero.name} best fits the supplied current draft and patch-role evidence.`,
      cancelWhen: [],
      horizonSeconds: clamp(draft.remainingSeconds ?? 20, 1, 180),
      urgency: draft.remainingSeconds !== undefined && draft.remainingSeconds <= 8 ? "high" : "normal",
      threat: null,
      opportunity: null,
      itemPlan: null,
      macroJob: null,
      lanePlan: null,
    });
    const text = JSON.stringify(decision);
    onTextDelta(text);
    return { text, usage: usageFrom(response) };
  }

  async #promptLive(request: CoachInferenceRequest, onTextDelta: (delta: string) => void, signal: AbortSignal): Promise<CoachInferenceResult> {
    const knowledge = this.#knowledge?.contextFor(request.state);
    const job = inferMacroJob(request.state, knowledge);
    const actions = buildMacroCandidates(request, job);
    const threats = heroCandidates(request.state, knowledge, true);
    const opportunities = opportunityCandidates(request.state, knowledge);
    const items = itemCandidates(request, knowledge);
    const laneContext = lanePlanContext(request.state, knowledge);
    const questions: Record<string, Questions> = {
      fightReadiness: {
        type: "choice",
        instructions: "Judge whether the local player can responsibly accept a suitable fight now from supplied resources, ready abilities, statuses, visible local heroes, missing-enemy uncertainty, and lane risk. This is readiness, not kill certainty.",
        criteria: {
          not_ready: "The player is dead, critically depleted, disabled, badly outnumbered, or lacks the resources to accept a fight.",
          conditional: "A fight is reasonable only if a stated favorable condition holds, such as an ally already present, target isolation, or no enemy reinforcement.",
          ready: "Current resources and visible local conditions support accepting a suitable fight without requiring an unobserved advantage.",
        },
      },
      powerState: {
        type: "choice",
        instructions: "Classify the local hero's immediate combat power from supplied current resources, learned ready abilities, active items, and recent state changes. Do not infer enemy levels or do arithmetic.",
        criteria: {
          trough: "Important current resources or available tools are materially depleted.",
          stable: "No clear temporary power spike or trough is supplied.",
          spike: "A supplied newly available item, level, or set of ready tools creates a clear temporary strength window.",
        },
      },
    };
    if (actions.length > 1) {
      questions.action = {
        type: "choice",
        instructions: "Choose the single highest-win-probability, controllable macro plan for the next 20–90 seconds. Rank only supplied plans using observed lane allocation, regional numbers, wave or structure pressure, confirmed death windows, Roshan state, current-patch role fit, and explicit uncertainty. Cross-map trades and objective conversions beat generic farming. Never invent a hidden position, enemy inventory, cooldown, health, teammate response, or kill certainty. Prefer silence/keep when no candidate would change a competent player's decision.",
        criteria: actionCriteria(actions),
      };
    }
    if (threats.length > 1) {
      questions.threat = {
        type: "choice",
        instructions: "Choose the single living enemy who is the most material lethal threat to the player's selected action. Visibility and known matchup traits are evidence; missing location is uncertainty, not proof. Choose none when no enemy has enough supplied evidence.",
        criteria: choiceCriteria(threats),
      };
    }
    if (opportunities.length > 1) {
      questions.opportunity = {
        type: "choice",
        instructions: "Choose at most one currently visible enemy worth preparing a conditional fight window against. Never assume enemy health, cooldowns, isolation, or kill certainty. Choose none when no responsible target is supplied.",
        criteria: choiceCriteria(opportunities),
      };
    }
    if (items.length > 1) {
      questions.item = {
        type: "choice",
        instructions: "Choose the best next major item for the local hero from the exact supplied candidates. Use the enemy hero threat traits and key ability mechanics in matchupFacts to solve the most important fight constraint. Enemy inventories are not supplied, so never claim an enemy owns or lacks a specific item. Preserve the current item plan unless inventory or a relevant matchup need changed. Never choose none merely because several candidates are reasonable, but choose none when evidence is insufficient.",
        criteria: choiceCriteria(items),
      };
    }
    if (request.currentPlan) {
      questions.changePlan = {
        type: "noul",
        instructions: "Should the coach replace the current plan now because supplied facts show a materially safer or higher-value controllable action?",
        criteria: {
          true: "A material state, threat, opportunity, objective, or safety change makes another plan clearly better.",
          false: "The current plan remains valid, or the difference is only preference without new material evidence.",
        },
      };
    }
    if (laneContext) {
      questions.lane = {
        type: "choice",
        instructions: "Choose the best lane for the local player now from top, mid, or bottom. Use the player's current-patch roles, observed position, game phase, and all observed allied hero lanes and roles. Treat current positions as evidence rather than fixed role assignments. Avoid displacing a better-suited core or stacking a lane without a strategic reason.",
        criteria: choiceCriteria(laneContext.candidates),
      };
    }
    const reviewingDeath = !request.state.me.alive || request.trigger.events.some((event) => event.kind === "PLAYER_DIED");
    if (reviewingDeath) {
      questions.deathCause = {
        type: "choice",
        instructions: "Choose the most supportable broad cause of the player's death from current and previous supplied telemetry. Choose unknown rather than inventing a killer, spell, or hidden event.",
        criteria: {
          low_resources: "The telemetry directly shows critically low health, mana, or unavailable tools around the death.",
          isolated: "The telemetry shows the player separated from visible allied support without proving a local numbers disadvantage.",
          outnumbered: "The telemetry directly shows more nearby visible enemies than nearby visible allies.",
          unknown: "The telemetry does not support a reliable cause.",
        },
      };
    }

    const response = await this.#runDecisions({
      model: this.#model,
      sessionId: request.requestId,
      state: currentState(request, knowledge, job),
      questions,
    }, signal);
    this.#modelLabel = `openrouter/${response.model}`;

    const selectedAction = actions.length === 1
      ? { choice: actions[0]!.id, confidence: 1 }
      : questionChoice(response.answers.action, new Set(actions.map((candidate) => candidate.id)), "action");
    let action = actions.find((candidate) => candidate.id === selectedAction.choice)!;
    const readiness = questionChoice(response.answers.fightReadiness, new Set(["not_ready", "conditional", "ready"]), "fight readiness");
    const power = questionChoice(response.answers.powerState, new Set(["trough", "stable", "spike"]), "power state");
    const selectedThreat = threats.length === 1
      ? { choice: threats[0]!.id, confidence: 1 }
      : questionChoice(response.answers.threat, new Set(threats.map((candidate) => candidate.id)), "threat");
    const threat = threats.find((candidate) => candidate.id === selectedThreat.choice);
    const selectedOpportunity = opportunities.length === 1
      ? { choice: opportunities[0]!.id, confidence: 1 }
      : questionChoice(response.answers.opportunity, new Set(opportunities.map((candidate) => candidate.id)), "opportunity");
    const opportunity = opportunities.find((candidate) => candidate.id === selectedOpportunity.choice);
    const selectedItem = items.length === 1
      ? { choice: items[0]!.id, confidence: 1 }
      : questionChoice(response.answers.item, new Set(items.map((candidate) => candidate.id)), "item");
    const item = items.find((candidate) => candidate.id === selectedItem.choice);
    const deathCause = reviewingDeath
      ? questionChoice(response.answers.deathCause, new Set(["low_resources", "isolated", "outnumbered", "unknown"]), "death cause").choice
      : undefined;
    const combatReadiness = readinessAssessment(request, readiness, power, opportunity, deathCause);
    const selectedLane = laneContext
      ? questionChoice(response.answers.lane, new Set(laneContext.candidates.map((candidate) => candidate.id)), "lane")
      : undefined;
    const lane = laneContext?.candidates.find((candidate) => candidate.id === selectedLane?.choice);
    const trackingAction = actions.find((candidate) => candidate.kind === "track");
    if (
      trackingAction
      && action.kind !== "defend"
      && request.trigger.events.some((event) =>
        event.kind === "ENEMY_DISAPPEARED"
        || (event.kind === "ENEMY_LANE_CHANGED" && event.facts.enteredPlayerLane === true)
      )
    ) {
      action = trackingAction;
    }
    const selectedActionId = action.id;
    if (combatReadiness.fightReadiness === "not_ready" && action.kind === "fight") {
      action = actions.find((candidate) => candidate.kind === "defend")
        ?? actions.find((candidate) => candidate.kind === "trade")
        ?? actions.find((candidate) => candidate.kind === "allocate")
        ?? actions.find((candidate) => candidate.kind === "keep")
        ?? actions.find((candidate) => candidate.kind === "silence")
        ?? action;
    }
    const safetyOverride = action.id !== selectedActionId;
    const changeProbability = request.currentPlan ? questionNoul(response.answers.changePlan, "change-plan") : 1;
    const useful = candidateIsUseful(action, request, safetyOverride ? 1 : selectedAction.confidence);
    const preserveCurrent = Boolean(request.currentPlan) && (
      action.kind === "keep"
      || changeProbability < CHANGE_THRESHOLD
      || (!safetyOverride && selectedAction.confidence < 0.35)
    );
    const noChange = preserveCurrent || !useful;
    const retainedPlan = noChange ? request.currentPlan : undefined;
    const urgency = urgencyFor(request, action);
    const decision = coachDecisionSchema.parse({
      decision: noChange ? "NO_CHANGE" : decisionKind(action, urgency),
      action: retainedPlan?.action ?? action.action,
      speak: noChange ? "" : action.speak,
      reason: retainedPlan?.reason ?? action.reason,
      cancelWhen: retainedPlan?.cancelWhen ?? action.cancelWhen,
      horizonSeconds: retainedPlan ? clamp(retainedPlan.horizonSeconds, 20, 90) : action.horizonSeconds,
      urgency: noChange ? "low" : urgency,
      threat: threat?.value && selectedThreat.confidence >= 0.2
        ? { hero: threat.value, danger: threat.criterion }
        : null,
      opportunity: combatReadiness.fightReadiness !== "not_ready" && opportunity?.value && selectedOpportunity.confidence >= 0.2
        ? { hero: opportunity.value, confidence: "conditional", condition: opportunity.criterion }
        : null,
      itemPlan: item?.value.name ? { nextItem: item.value.name, reason: item.value.reason, timing: item.value.timing } : null,
      macroJob: job,
      lanePlan: laneContext && lane ? {
        currentLane: laneContext.currentLane,
        recommendedLane: lane.value.recommendedLane,
        position: request.state.me.position ?? null,
        reason: lane.value.reason.slice(0, 300),
        team: laneContext.team,
        opponents: laneContext.opponents,
      } : null,
    });
    const text = JSON.stringify(decision);
    onTextDelta(text);
    return { text, usage: usageFrom(response), combatReadiness };
  }

  async abort(): Promise<void> {
    this.#activeController?.abort();
  }

  async dispose(): Promise<void> {
    this.#activeController?.abort();
    this.#activeController = undefined;
  }
}

function usageFrom(response: DecisionsResponse): CoachInferenceUsage {
  return {
    inputTokens: response.usage.inputTokens,
    outputTokens: response.usage.outputTokens,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: response.usage.inputTokens + response.usage.outputTokens,
    costUsd: response.usage.cost ?? 0,
    premiumRequests: 0,
  };
}
