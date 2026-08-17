import { z } from "zod";
import type { DetectedGameEvent, EventPriority } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";

export const coachDecisionSchema = z.object({
  decision: z.enum(["NO_CHANGE", "ACT", "WARNING", "FIGHT", "OBJECTIVE"]),
  action: z.string().trim().min(1).max(300),
  speak: z.string().trim().max(120),
  horizonSeconds: z.number().int().min(1).max(180),
  urgency: z.enum(["low", "normal", "high", "critical"]),
  threat: z.object({
    hero: z.string().trim().min(1).max(40),
    danger: z.string().trim().min(1).max(240),
  }).nullable(),
  opportunity: z.object({
    hero: z.string().trim().min(1).max(40),
    confidence: z.enum(["conditional", "strong"]),
    condition: z.string().trim().min(1).max(240),
  }).nullable(),
  itemPlan: z.object({
    nextItem: z.string().trim().min(1).max(60),
    reason: z.string().trim().min(1).max(240),
  }).nullable(),
});
export const combatReadinessSchema = z.object({
  powerState: z.enum(["trough", "stable", "spike"]),
  fightReadiness: z.enum(["not_ready", "conditional", "ready"]),
  confidence: z.enum(["low", "medium", "high"]),
  reasons: z.array(z.string().trim().min(1).max(300)).min(1).max(8),
  risks: z.array(z.string().trim().min(1).max(300)).max(8),
  engageOnlyIf: z.string().trim().min(1).max(300).nullable(),
  targetPriority: z.object({
    hero: z.string().trim().min(1).max(40),
    why: z.string().trim().min(1).max(300),
    engageOnlyIf: z.string().trim().min(1).max(300),
  }).nullable(),
  deathReview: z.object({
    confidence: z.enum(["possible", "likely"]),
    cause: z.string().trim().min(1).max(300),
    evidence: z.array(z.string().trim().min(1).max(300)).min(1).max(6),
    adjustment: z.string().trim().min(1).max(300),
  }).nullable(),
});

export type CombatReadinessAssessment = z.infer<typeof combatReadinessSchema>;


export type CoachDecision = z.infer<typeof coachDecisionSchema>;
export type CoachPhase = "draft" | "live";


export interface CurrentPlan {
  action: string;
  createdAtMs: number;
  horizonSeconds: number;
  threat: CoachDecision["threat"];
  opportunity: CoachDecision["opportunity"];
  itemPlan: CoachDecision["itemPlan"];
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
  combatReadiness?: CombatReadinessAssessment;
}

export interface CoachInferenceUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  premiumRequests: number;
}

export interface CoachInferenceResult {
  text: string;
  usage: CoachInferenceUsage;
  combatReadiness?: CombatReadinessAssessment;
}

export interface CoachInferenceEngine {
  readonly modelLabel: string;
  prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<CoachInferenceResult>;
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
  combatReadiness?: CombatReadinessAssessment;
}

export interface RejectedCoachResponse {
  requestId: string;
  stateVersion: number;
  reason: "aborted" | "stale" | "invalid" | "failed";
  detail: string;
}
