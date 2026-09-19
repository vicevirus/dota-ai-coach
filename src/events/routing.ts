import type { DetectedGameEvent } from "./types.ts";


export interface EventRoute {
  requestStrategic: boolean;
  restartQuietWindow: boolean;
}

function materialEnemyMovement(event: DetectedGameEvent): boolean {
  if (event.kind !== "ENEMY_LANE_CHANGED") return false;
  const distance = event.facts.distance;
  const nearby = typeof distance === "number" && Number.isFinite(distance) && distance <= 1_500;
  return nearby || event.facts.enteredPlayerLane === true;
}

function materialEnemyDisappearance(event: DetectedGameEvent): boolean {
  if (event.kind !== "ENEMY_DISAPPEARED") return false;
  const distance = event.facts.distance;
  const wasClose = typeof distance === "number" && Number.isFinite(distance) && distance <= 4_000;
  return wasClose || event.facts.sameLane === true;
}


export function routeEvent(event: DetectedGameEvent): EventRoute {
  const requestStrategic = materialEnemyMovement(event) || materialEnemyDisappearance(event)
    || event.kind === "ENEMY_DIED"
    || event.kind === "PLAYER_DIED"
    || event.kind === "PLAYER_RESPAWNED"
    || event.kind === "STRUCTURE_FELL"
    || event.kind === "ROSHAN_STATE_CHANGED";
  const restartQuietWindow = event.priority === "P0";
  return { requestStrategic, restartQuietWindow };
}
