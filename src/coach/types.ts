import { z } from "zod";
import type { DetectedGameEvent, EventPriority } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";

export const coachDecisionSchema = z.object({
  decision: z.enum(["NO_CHANGE", "ACT", "WARNING", "FIGHT", "OBJECTIVE"]),
  action: z.string().trim().min(1).max(300),
  speak: z.string().trim().max(120),
  reason: z.string().trim().min(1).max(300).default("No additional macro evidence supplied."),
  cancelWhen: z.array(z.string().trim().min(1).max(180)).max(4).default([]),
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
    timing: z.string().trim().min(1).max(180).default("Complete before the next committed macro move."),
  }).nullable(),
  macroJob: z.object({
    label: z.enum(["farming_core", "mid_tempo", "space_maker", "support", "pressure_core", "flexible"]),
    rationale: z.string().trim().min(1).max(240),
    farmPriority: z.enum(["high", "medium", "low"]),
  }).nullable().default(null),
  lanePlan: z.object({
    currentLane: z.enum(["top", "mid", "bottom", "between_lanes"]),
    recommendedLane: z.enum(["top", "mid", "bottom"]),
    position: z.object({ x: z.number(), y: z.number() }).nullable(),
    reason: z.string().trim().min(1).max(300),
    team: z.array(z.object({
      hero: z.string().trim().min(1).max(40),
      lane: z.enum(["top", "mid", "bottom", "between_lanes"]),
      position: z.object({ x: z.number(), y: z.number() }).nullable(),
    })).max(5),
    opponents: z.array(z.object({
      hero: z.string().trim().min(1).max(40),
      lane: z.enum(["top", "mid", "bottom", "between_lanes", "unknown"]),
      visibility: z.enum(["visible", "missing", "dead"]),
      position: z.object({ x: z.number(), y: z.number() }).nullable(),
    })).max(5),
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
  reason: string;
  cancelWhen: string[];
  createdAtMs: number;
  horizonSeconds: number;
  threat: CoachDecision["threat"];
  opportunity: CoachDecision["opportunity"];
  itemPlan: CoachDecision["itemPlan"];
  lanePlan: CoachDecision["lanePlan"];
  macroJob: CoachDecision["macroJob"];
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
