import { z } from "zod";
import type { DetectedGameEvent, EventPriority } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";

export const coachDecisionSchema = z.object({
  decision: z.enum(["NO_CHANGE", "ACT", "WARNING", "FIGHT", "OBJECTIVE"]),
  action: z.string().trim().min(1).max(160),
  speak: z.string().trim().max(120),
  horizonSeconds: z.number().int().min(1).max(180),
  urgency: z.enum(["low", "normal", "high", "critical"]),
});

export type CoachDecision = z.infer<typeof coachDecisionSchema>;
export type CoachPhase = "draft" | "live";


export interface CurrentPlan {
  action: string;
  createdAtMs: number;
  horizonSeconds: number;
}

export interface CoachTrigger {
  priority: EventPriority;
  reason: string;
  stateVersion: number;
  events: readonly DetectedGameEvent[];
}

export interface CoachInferenceRequest {
  requestId: string;
  state: SemanticGameState;
  previousState?: SemanticGameState;
  trigger: CoachTrigger;
  currentPlan?: CurrentPlan;
}

export interface CoachInferenceEngine {
  readonly modelLabel: string;
  prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<string>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

export interface PublishedCoachDecision {
  requestId: string;
  matchId: string;
  stateVersion: number;
  phase: CoachPhase;
  trigger: CoachTrigger;
  decision: CoachDecision;
  model: string;
  startedAtMs: number;
  completedAtMs: number;
  firstTokenLatencyMs?: number;
}

export interface RejectedCoachResponse {
  requestId: string;
  stateVersion: number;
  reason: "aborted" | "stale" | "invalid" | "failed";
  detail: string;
}
