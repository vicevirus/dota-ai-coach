import type { MatchKnowledge } from "../knowledge/store.ts";
import { enrichMacroState } from "../state/macro-state.ts";
import type { SemanticGameState, VisibleMinimapHero } from "../state/normalize.ts";
import type { StrategicRegion } from "../state/spatial.ts";
import type { CoachDecision, CoachInferenceRequest } from "./types.ts";

export type MacroActionKind = "defend" | "track" | "trade" | "rotate" | "fight" | "objective" | "allocate" | "pressure" | "keep" | "silence";
export type ExpectedMacroValue = "low" | "medium" | "high";
export type MacroJob = NonNullable<CoachDecision["macroJob"]>;

export interface MacroActionCandidate {
  id: string;
  kind: MacroActionKind;
  action: string;
  speak: string;
  reason: string;
  evidence: string[];
  risks: string[];
  cancelWhen: string[];
  expectedValue: ExpectedMacroValue;
  criterion: string;
  horizonSeconds: number;
  region: StrategicRegion | "multiple";
}

function cleanName(value: string): string {
  return value.replace(/^item_/, "").replace(/^npc_dota_hero_/, "").replaceAll("_", " ");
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

function distanceFromPlayer(state: SemanticGameState, hero: VisibleMinimapHero): number | undefined {
  if (!state.me.position || hero.x === undefined || hero.y === undefined) return undefined;
  return Math.round(Math.hypot(state.me.position.x - hero.x, state.me.position.y - hero.y));
}

function addCandidate(candidates: MacroActionCandidate[], candidate: Omit<MacroActionCandidate, "id" | "criterion">): void {
  const evidence = candidate.evidence.join("; ");
  const risks = candidate.risks.length ? ` Risks: ${candidate.risks.join("; ")}.` : "";
  const cancel = candidate.cancelWhen.length ? ` Cancel when: ${candidate.cancelWhen.join("; ")}.` : "";
  candidates.push({
    id: `action_${candidates.length}`,
    ...candidate,
    criterion: `${candidate.action} Evidence: ${evidence}. Expected value: ${candidate.expectedValue}.${risks}${cancel}`,
  });
}

function friendlyJungle(team: number | undefined): StrategicRegion {
  return team === 3 ? "dire_jungle" : "radiant_jungle";
}

function labelRegion(region: StrategicRegion): string {
  return region.replaceAll("_", " ");
}

function rolesForSelf(knowledge: MatchKnowledge | undefined): string[] {
  return knowledge?.heroes.find((hero) => hero.relation === "self")?.roles ?? [];
}

export function inferMacroJob(state: SemanticGameState, knowledge: MatchKnowledge | undefined): MacroJob {
  const roles = rolesForSelf(knowledge);
  const roleSet = new Set(roles.map((role) => role.toLowerCase()));
  const phase = state.macro?.phase ?? enrichMacroState(state).macro!.phase;
  const lane = state.me.lane ?? state.laneSafety.lane;
  if ((phase === "opening" || phase === "early") && lane === "mid" && !roleSet.has("support")) {
    return { label: "mid_tempo", farmPriority: "high", rationale: `Observed mid during ${phase}; patch roles: ${roles.join(", ") || "unavailable"}.` };
  }
  if (roleSet.has("support") && !roleSet.has("carry")) {
    return { label: "support", farmPriority: "low", rationale: `Patch role includes Support; prioritize lane coverage and objective setup over isolated farm.` };
  }
  if (roleSet.has("carry")) {
    return { label: "farming_core", farmPriority: "high", rationale: `Patch role includes Carry; preserve scalable farm unless a high-confidence conversion exists.` };
  }
  if (roleSet.has("initiator") || roleSet.has("durable")) {
    return { label: "space_maker", farmPriority: "medium", rationale: `Patch roles favor initiation or durability; occupy pressure lanes without displacing a farming core.` };
  }
  if (roleSet.has("pusher")) {
    return { label: "pressure_core", farmPriority: "medium", rationale: `Patch role includes Pusher; convert visible enemy movement into wave and structure pressure.` };
  }
  return { label: "flexible", farmPriority: "medium", rationale: `No single farm-priority role is established by supplied patch roles: ${roles.join(", ") || "unavailable"}.` };
}

function sameLaneCluster(state: SemanticGameState): { lane: "top" | "mid" | "bottom"; heroes: string[] } | undefined {
  const macro = state.macro!;
  return macro.lanes
    .map((lane) => ({ lane: lane.lane, heroes: lane.visibleEnemies }))
    .filter((lane) => lane.heroes.length >= 2)
    .sort((left, right) => right.heroes.length - left.heroes.length)[0];
}

export function buildMacroCandidates(
  request: CoachInferenceRequest,
  job: MacroJob,
): MacroActionCandidate[] {
  const state = request.state.macro ? request.state : enrichMacroState(request.state);
  const macro = state.macro!;
  const candidates: MacroActionCandidate[] = [];
  const playerLane = state.me.lane ?? state.laneSafety.lane;
  const playerRegion = macro.playerRegion;
  const { allies, enemies } = visibleSides(state);
  const localEnemies = enemies.filter((hero) => (distanceFromPlayer(state, hero) ?? Number.POSITIVE_INFINITY) <= 2_500);
  const localAllies = allies.filter((hero) => (distanceFromPlayer(state, hero) ?? Number.POSITIVE_INFINITY) <= 2_500);

  if (state.me.alive) {
    const structureChange = request.trigger.events.find((event) => event.kind === "STRUCTURE_FELL");
    const structureLane = structureChange && ["top", "mid", "bottom"].includes(String(structureChange.facts.lane))
      ? String(structureChange.facts.lane) as "top" | "mid" | "bottom"
      : undefined;
    if (structureChange && structureLane) {
      const allied = structureChange.facts.relation === "allied";
      addCandidate(candidates, {
        kind: allied ? "allocate" : "pressure",
        action: allied
          ? `Move farm away from the exposed ${structureLane} lane and defend the next structure from allied ground.`
          : `Push ${structureLane} through the fallen tower, then occupy its adjacent enemy jungle only while enemies remain visible.`,
        speak: allied
          ? `${structureLane} tower fell; leave the exposed lane and defend the next structure.`
          : `${structureLane} tower fell; push through, then take adjacent enemy jungle while they show.`,
        reason: `${allied ? "The allied" : "The enemy"} ${structureLane} tower was observed falling, changing safe lane boundaries.`,
        evidence: [`${allied ? "allied" : "enemy"} ${structureLane} tower fell`],
        risks: macro.uncertainty,
        cancelWhen: allied
          ? ["the next tower is already defended", "the exposed lane wave is no longer threatening"]
          : ["an enemy disappears toward the opened lane", "the next wave is lost"],
        expectedValue: "high",
        horizonSeconds: 50,
        region: `${structureLane}_lane`,
      });
    }

    const roshanChange = request.trigger.events.find((event) =>
      event.kind === "ROSHAN_STATE_CHANGED" && event.facts.alive === true
    );
    if (roshanChange) {
      addCandidate(candidates, {
        kind: "objective",
        action: "Push a Roshan-side lane and establish pit-side map control; do not start without enemy accounting.",
        speak: "Roshan is alive; push pit-side, establish control, and account for enemies before starting.",
        reason: "Dota telemetry changed Roshan to alive; this creates a setup target, not a guaranteed start.",
        evidence: ["Roshan changed to alive"],
        risks: macro.uncertainty,
        cancelWhen: ["two living enemies disappear", "allies leave the pit-side map", "Roshan becomes unavailable"],
        expectedValue: "medium",
        horizonSeconds: 60,
        region: "roshan_river",
      });
    }

    const incomingRotation = request.trigger.events.find((event) =>
      event.kind === "ENEMY_LANE_CHANGED" && event.facts.enteredPlayerLane === true && typeof event.facts.hero === "string"
    );
    if (incomingRotation && playerLane) {
      const hero = cleanName(String(incomingRotation.facts.hero));
      const tracked = state.knownEnemies.find((enemy) => cleanName(enemy.name).toLowerCase() === hero.toLowerCase());
      const direction = tracked?.movementDirection && !["unknown", "stationary"].includes(tracked.movementDirection)
        ? ` moving ${tracked.movementDirection}`
        : "";
      addCandidate(candidates, {
        kind: "track",
        action: `Move off ${playerLane} into ${labelRegion(friendlyJungle(state.me.team))} until ${hero}'s rotation is resolved.`,
        speak: `Leave ${playerLane}; ${hero} rotated in${direction}. Farm your jungle until ${hero} shows.`,
        reason: `${hero} was observed entering the player's lane${direction}.`,
        evidence: [`${hero} entered ${playerLane}`, `player is in ${labelRegion(playerRegion)}`],
        risks: ["the enemy's hidden destination remains uncertain"],
        cancelWhen: [`${hero} appears outside ${playerLane}`, "allied numbers arrive"],
        expectedValue: "high",
        horizonSeconds: 35,
        region: playerRegion,
      });
    }

    const disappearance = request.trigger.events.find((event) => event.kind === "ENEMY_DISAPPEARED" && typeof event.facts.hero === "string");
    if (disappearance && playerLane) {
      const hero = cleanName(String(disappearance.facts.hero));
      const tracked = state.knownEnemies.find((enemy) => cleanName(enemy.name).toLowerCase() === hero.toLowerCase());
      const movement = tracked?.movementDirection && !["unknown", "stationary"].includes(tracked.movementDirection)
        ? ` moving ${tracked.movementDirection}`
        : " with no confirmed direction";
      addCandidate(candidates, {
        kind: "track",
        action: `Stop showing on ${playerLane}; shift into ${labelRegion(friendlyJungle(state.me.team))} until ${hero} reappears.`,
        speak: `${hero} left ${playerLane}${movement}; leave the lane until ${hero} reappears.`,
        reason: `${hero} disappeared from ${tracked?.lastRegion ? labelRegion(tracked.lastRegion) : playerLane}${movement}.`,
        evidence: [`${hero} just disappeared`, `last observed lane ${tracked?.lastLane ?? playerLane}`],
        risks: ["last-seen movement is not a live hidden position"],
        cancelWhen: [`${hero} becomes visible`, "the wave reaches allied tower with support present"],
        expectedValue: "high",
        horizonSeconds: 30,
        region: playerRegion,
      });
    }

    if (playerLane && state.laneSafety.enemyCreepsNearby > 0 && state.laneSafety.nearestAlliedTower && state.laneSafety.nearestAlliedTower.distance <= 2_500) {
      addCandidate(candidates, {
        kind: "defend",
        action: `Defend the ${playerLane} tower from its allied side, then leave after the wave is cleared.`,
        speak: `Defend ${playerLane} tower from the allied side, then reset after the wave.`,
        reason: `An enemy wave is within ${state.laneSafety.nearestAlliedTower.distance} units of the allied ${playerLane} tower.`,
        evidence: ["enemy creeps are nearby", `allied ${playerLane} tower is nearby`],
        risks: macro.uncertainty.slice(0, 2),
        cancelWhen: ["the wave is cleared", "visible enemy numbers become unfavorable"],
        expectedValue: "high",
        horizonSeconds: 30,
        region: playerRegion,
      });
    }

    if (localEnemies.length > 0 && localAllies.length + 1 >= localEnemies.length) {
      const targets = localEnemies.slice(0, 2).map((hero) => cleanName(hero.name));
      addCandidate(candidates, {
        kind: "fight",
        action: `Join the local fight in ${labelRegion(playerRegion)} while visible numbers remain favorable.`,
        speak: `Join in ${labelRegion(playerRegion)}; leave if another enemy appears.`,
        reason: `${localAllies.length + 1} allied heroes versus ${localEnemies.length} visible ${localEnemies.length === 1 ? "enemy" : "enemies"} locally.`,
        evidence: [`targets visible: ${targets.join(", ")}`, `local numbers ${localAllies.length + 1} to ${localEnemies.length}`],
        risks: macro.uncertainty.slice(0, 2),
        cancelWhen: ["another enemy appears", "the visible target leaves local range"],
        expectedValue: localAllies.length > 0 ? "high" : "medium",
        horizonSeconds: 20,
        region: playerRegion,
      });
    }

    const enemyCluster = sameLaneCluster(state);
    if (
      playerLane
      && enemyCluster
      && enemyCluster.lane !== playerLane
      && state.laneSafety.enemyCreepsNearby > 0
      && !state.laneSafety.towerDiveRisk
      && !state.laneSafety.unsupportedPush
    ) {
      addCandidate(candidates, {
        kind: "trade",
        action: `Push ${playerLane} into the next structure instead of joining ${enemyCluster.lane}.`,
        speak: `Trade ${playerLane} pressure; ${enemyCluster.heroes.length} enemies are showing ${enemyCluster.lane}.`,
        reason: `${enemyCluster.heroes.join(" and ")} are visible ${enemyCluster.lane}, creating a cross-map window.`,
        evidence: [`${enemyCluster.heroes.length} enemies visible ${enemyCluster.lane}`, `enemy wave available ${playerLane}`],
        risks: ["teleport responses remain possible", ...macro.uncertainty.slice(0, 1)],
        cancelWhen: ["one of those enemies disappears", `an enemy arrives ${playerLane}`, "the next structure becomes unsafe"],
        expectedValue: "high",
        horizonSeconds: 40,
        region: playerRegion,
      });
    }

    const confirmedDeath = state.recentEnemyDeaths.find((death) => death.confirmedDead);
    if (confirmedDeath && state.objectives?.roshan.alive === true && (state.map.clockTime ?? state.map.gameTime ?? 0) >= 600) {
      addCandidate(candidates, {
        kind: "objective",
        action: "Push the nearest pit-side lane, establish Roshan-side vision, then start only with enemies accounted for.",
        speak: "Use the death window: push pit-side, establish vision, then threaten Roshan.",
        reason: `${cleanName(confirmedDeath.hero ?? "an enemy")} is confirmed dead and Roshan is confirmed alive.`,
        evidence: ["confirmed enemy death", "Roshan confirmed alive"],
        risks: macro.uncertainty,
        cancelWhen: ["the dead enemy respawns", "two living enemies disappear", "allies leave the pit-side map"],
        expectedValue: "high",
        horizonSeconds: 60,
        region: "roshan_river",
      });
    } else if (confirmedDeath && state.laneSafety.nearestEnemyTower) {
      const towerLane = state.laneSafety.nearestEnemyTower.lane ?? playerLane;
      if (towerLane) addCandidate(candidates, {
        kind: "objective",
        action: `Use the death window to pressure the ${towerLane} tower, then leave before the respawn.`,
        speak: `Convert the death into ${towerLane} tower pressure, then leave before respawn.`,
        reason: `${cleanName(confirmedDeath.hero ?? "an enemy")} is confirmed dead near a pressureable ${towerLane} structure.`,
        evidence: ["confirmed enemy death", `enemy ${towerLane} tower nearby`],
        risks: macro.uncertainty,
        cancelWhen: ["the enemy respawns", "a second defender appears", "the creep wave is lost"],
        expectedValue: "high",
        horizonSeconds: 45,
        region: playerRegion,
      });
    }

    const currentOccupancy = playerLane ? macro.lanes.find((lane) => lane.lane === playerLane) : undefined;
    const emptyLane = macro.lanes.find((lane) => lane.allies.length === 0 && lane.visibleEnemies.length === 0 && lane.missingEnemies.length === 0);
    if (
      playerLane
      && emptyLane
      && currentOccupancy
      && currentOccupancy.allies.length >= 2
      && enemies.length >= 2
      && job.label !== "support"
    ) {
      addCandidate(candidates, {
        kind: "allocate",
        action: `Move from the crowded ${playerLane} lane to collect and pressure ${emptyLane.lane}.`,
        speak: `Leave crowded ${playerLane}; take the empty ${emptyLane.lane} lane while enemies remain visible.`,
        reason: `${currentOccupancy.allies.length} allied heroes are observed ${playerLane}, while ${emptyLane.lane} has no observed hero.`,
        evidence: [`${playerLane} allied occupancy ${currentOccupancy.allies.length}`, `${emptyLane.lane} empty`, `${enemies.length} enemies visible`],
        risks: macro.uncertainty,
        cancelWhen: [`an enemy disappears toward ${emptyLane.lane}`, `a better-suited allied core enters ${emptyLane.lane}`],
        expectedValue: job.farmPriority === "high" ? "high" : "medium",
        horizonSeconds: 50,
        region: `${emptyLane.lane}_lane`,
      });
    }

    if (playerLane && state.laneSafety.enemyCreepsNearby > 0 && candidates.length === 0) {
      addCandidate(candidates, {
        kind: "pressure",
        action: `Push one ${playerLane} wave only if the current enemy locations remain unchanged.`,
        speak: "",
        reason: `A ${playerLane} wave is available, but no high-confidence conversion is observed.`,
        evidence: [`enemy creeps present ${playerLane}`],
        risks: macro.uncertainty,
        cancelWhen: ["any nearby enemy disappears"],
        expectedValue: "low",
        horizonSeconds: 30,
        region: playerRegion,
      });
    }
  }

  if (request.currentPlan) {
    addCandidate(candidates, {
      kind: "keep",
      action: request.currentPlan.action,
      speak: "",
      reason: request.currentPlan.reason,
      evidence: ["no supplied fact has invalidated the active plan"],
      risks: [],
      cancelWhen: request.currentPlan.cancelWhen,
      expectedValue: "medium",
      horizonSeconds: request.currentPlan.horizonSeconds,
      region: playerRegion,
    });
  }

  if (candidates.length === 0) {
    addCandidate(candidates, {
      kind: "silence",
      action: "Hold the current map assignment until a material macro window appears.",
      speak: "",
      reason: state.me.alive ? "No observed lane, numbers, structure, death, or objective change supports an interruption." : "The player cannot execute a live macro plan while dead.",
      evidence: macro.observedFacts.length ? macro.observedFacts : ["no material macro signal observed"],
      risks: macro.uncertainty,
      cancelWhen: ["a material map event occurs"],
      expectedValue: "low",
      horizonSeconds: 35,
      region: playerRegion,
    });
  }
  return candidates;
}

export function candidateIsUseful(candidate: MacroActionCandidate, request: CoachInferenceRequest, confidence: number): boolean {
  if (candidate.kind === "silence" || candidate.kind === "keep") return false;
  if (candidate.expectedValue === "low" || confidence < 0.35) return false;
  if (candidate.expectedValue === "high") return true;
  return request.trigger.priority !== "P3" || candidate.kind === "objective" || candidate.kind === "trade" || candidate.kind === "defend";
}
