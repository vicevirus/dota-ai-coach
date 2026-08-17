export type EventPriority = "P0" | "P1" | "P2" | "P3";

export const priorityRank: Readonly<Record<EventPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export type GameEventKind =
  | "DRAFT_PICKED"
  | "DRAFT_BANNED"
  | "DRAFT_TURN_STARTED"
  | "PLAYER_DIED"
  | "PLAYER_RESPAWNED"
  | "STATUS_APPLIED"
  | "STATUS_CLEARED"
  | "PLAYER_HP_SPIKE_DOWN"
  | "PLAYER_LOW_HEALTH"
  | "ENEMY_BECAME_VISIBLE"
  | "ENEMY_DISAPPEARED"
  | "ENEMY_DIED"
  | "ENEMY_LANE_CHANGED"
  | "ITEM_ADDED"
  | "IMPORTANT_ITEM_USED"
  | "ULTIMATE_USED"
  | "GAME_STATE_CHANGED"
  | "SOURCE_GAME_EVENT";

export type EventFact = string | number | boolean | null;

export interface DetectedGameEvent {
  id: string;
  kind: GameEventKind;
  priority: EventPriority;
  stateVersion: number;
  observedAtMs: number;
  summary: string;
  facts: Readonly<Record<string, EventFact>>;
}

export function compareEventPriority(left: DetectedGameEvent, right: DetectedGameEvent): number {
  return priorityRank[left.priority] - priorityRank[right.priority];
}
