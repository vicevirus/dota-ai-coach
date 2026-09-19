import type {
  MacroHeroPresence,
  MacroLaneOccupancy,
  MacroMatchState,
  SemanticGameState,
  VisibleMinimapHero,
} from "./normalize.ts";
import { locateStrategicRegion, type MapLane, type StrategicRegion } from "./spatial.ts";

function cleanName(value: string): string {
  return value.replace(/^npc_dota_hero_/, "").replaceAll("_", " ");
}

function identity(value: string): string {
  return cleanName(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function matchPhase(state: SemanticGameState): MacroMatchState["phase"] {
  const seconds = state.map.clockTime ?? state.map.gameTime;
  if (seconds === undefined) return "unknown";
  if (seconds <= 180) return "opening";
  if (seconds <= 900) return "early";
  if (seconds <= 1_800) return "mid";
  return "late";
}

function positionOf(hero: VisibleMinimapHero): { x: number; y: number } | undefined {
  return hero.x === undefined || hero.y === undefined ? undefined : { x: hero.x, y: hero.y };
}

function regionShape(presences: readonly MacroHeroPresence[], relation: "ally" | "enemy"): string {
  const regions = new Map<StrategicRegion, string[]>();
  for (const hero of presences) {
    if (hero.relation !== relation || hero.visibility === "dead" || hero.region === "unknown") continue;
    const names = regions.get(hero.region) ?? [];
    names.push(hero.hero);
    regions.set(hero.region, names);
  }
  if (regions.size === 0) return relation === "ally" ? "no allied positions supplied" : "no visible or last-seen enemy regions supplied";
  return [...regions.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([region, heroes]) => `${heroes.length} ${region.replaceAll("_", " ")} (${heroes.join(", ")})`)
    .join("; ");
}

function laneOccupancy(presences: readonly MacroHeroPresence[]): MacroLaneOccupancy[] {
  return (["top", "mid", "bottom"] as const).map((lane) => ({
    lane,
    allies: presences.filter((hero) => hero.relation !== "enemy" && hero.lane === lane && hero.visibility !== "dead").map((hero) => hero.hero),
    visibleEnemies: presences.filter((hero) => hero.relation === "enemy" && hero.lane === lane && hero.visibility === "visible").map((hero) => hero.hero),
    missingEnemies: presences.filter((hero) => hero.relation === "enemy" && hero.lane === lane && hero.visibility === "missing").map((hero) => hero.hero),
  }));
}

function allyPresence(state: SemanticGameState, hero: VisibleMinimapHero): MacroHeroPresence | undefined {
  const name = cleanName(hero.internalName ?? hero.name);
  if (identity(name) === identity(state.me.internalName || state.me.hero)) return undefined;
  const position = positionOf(hero);
  return {
    hero: name,
    relation: "ally",
    region: locateStrategicRegion(position),
    lane: hero.lane ?? "between_lanes",
    visibility: "visible",
  };
}

export function enrichMacroState(state: SemanticGameState): SemanticGameState {
  const presences: MacroHeroPresence[] = [{
    hero: cleanName(state.me.hero),
    relation: "self",
    region: locateStrategicRegion(state.me.position),
    lane: state.me.lane ?? state.laneSafety.lane ?? "between_lanes",
    visibility: state.me.alive ? "visible" : "dead",
  }];

  for (const hero of state.visibleMinimapHeroes) {
    if (state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team) continue;
    const presence = allyPresence(state, hero);
    if (presence) presences.push(presence);
  }

  const knownEnemyIds = new Set<string>();
  for (const enemy of state.knownEnemies) {
    const key = identity(enemy.internalName || enemy.name);
    knownEnemyIds.add(key);
    presences.push({
      hero: cleanName(enemy.name),
      relation: "enemy",
      region: enemy.lastRegion ?? locateStrategicRegion(enemy.lastPosition),
      lane: enemy.lastLane ?? "unknown",
      visibility: enemy.lifeState === "dead" ? "dead" : enemy.visible ? "visible" : "missing",
      missingSeconds: enemy.missingSeconds,
      movementDirection: enemy.movementDirection,
    });
  }
  for (const hero of state.visibleMinimapHeroes) {
    if (state.me.team === undefined || hero.team === undefined || hero.team === state.me.team) continue;
    const key = identity(hero.internalName ?? hero.name);
    if (knownEnemyIds.has(key)) continue;
    presences.push({
      hero: cleanName(hero.internalName ?? hero.name),
      relation: "enemy",
      region: locateStrategicRegion(positionOf(hero)),
      lane: hero.lane ?? "unknown",
      visibility: "visible",
    });
  }

  const lanes = laneOccupancy(presences);
  const uncertainty = presences
    .filter((hero) => hero.relation === "enemy" && hero.visibility === "missing")
    .map((hero) => `${hero.hero} missing${hero.missingSeconds === undefined ? "" : ` ${Math.round(hero.missingSeconds)}s`} from ${hero.region.replaceAll("_", " ")}${hero.movementDirection && hero.movementDirection !== "unknown" ? ` moving ${hero.movementDirection}` : ""}`);
  const observedFacts: string[] = [];
  for (const lane of lanes) {
    if (lane.allies.length === 0) observedFacts.push(`${lane.lane} has no observed allied hero`);
    if (lane.visibleEnemies.length >= 2) observedFacts.push(`${lane.visibleEnemies.length} enemies visible ${lane.lane}`);
  }
  const confirmedDeaths = state.recentEnemyDeaths.filter((death) => death.confirmedDead);
  if (confirmedDeaths.length) observedFacts.push(`${confirmedDeaths.length} confirmed enemy death${confirmedDeaths.length === 1 ? "" : "s"}`);
  if (state.objectives?.roshan.alive === true) observedFacts.push("Roshan confirmed alive");

  const macro: MacroMatchState = {
    phase: matchPhase(state),
    playerRegion: locateStrategicRegion(state.me.position),
    presences,
    lanes,
    alliedShape: regionShape(presences, "ally"),
    enemyShape: regionShape(presences, "enemy"),
    uncertainty,
    observedFacts,
  };
  return { ...state, macro };
}

export function laneForRegion(region: StrategicRegion): MapLane | undefined {
  if (region === "top_lane") return "top";
  if (region === "mid_lane") return "mid";
  if (region === "bottom_lane") return "bottom";
  return undefined;
}
