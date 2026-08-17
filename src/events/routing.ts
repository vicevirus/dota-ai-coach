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


export function routeEvent(event: DetectedGameEvent): EventRoute {
  const requestStrategic = materialEnemyMovement(event)
    || event.kind === "ENEMY_DIED"
    || event.kind === "PLAYER_DIED"
    || event.kind === "PLAYER_RESPAWNED";
  const restartQuietWindow = event.priority === "P0"
    || event.kind === "STATUS_CLEARED"
    || event.kind === "IMPORTANT_ITEM_USED"
    || event.kind === "ULTIMATE_USED";
  return { requestStrategic, restartQuietWindow };
}
