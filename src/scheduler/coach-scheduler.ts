import { performance } from "node:perf_hooks";
import { routeEvent } from "../events/routing.ts";
import { priorityRank, type DetectedGameEvent, type EventPriority } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";
import {
  coachDecisionSchema,
  type CoachDecision,
  type CoachInferenceEngine,
  type CoachInferenceResult,
  type CoachInferenceUsage,
  type CoachPhase,
  type CoachInferenceRequest,
  type CoachTrigger,
  type CurrentPlan,
  type PublishedCoachDecision,
  type RejectedCoachResponse,
} from "../coach/types.ts";

export interface CoachSchedulerOptions {
  matchId: string;
  onDecision: (decision: PublishedCoachDecision) => void;
  onRejected?: (response: RejectedCoachResponse) => void;
  onPlanInvalidated?: (reason: string) => void;
  now?: () => number;
  onTextDelta?: (requestId: string, delta: string) => void;
}

interface ActiveRequest {
  requestId: string;
  stateVersion: number;
  priority: EventPriority;
  aborted: boolean;
}

export interface CoachSchedulerStatus {
  model: string;
  activeRequest?: { requestId: string; priority: EventPriority; stateVersion: number };
  pendingRequest?: { priority: EventPriority; stateVersion: number; reason: string };
  currentPlan?: CurrentPlan;
  usage: CoachInferenceUsage & { requestCount: number };
}

function parseDecision(raw: string, state: SemanticGameState, combatReadiness?: CoachInferenceResult["combatReadiness"]): CoachDecision {
  const trimmed = raw.trim();
  const withoutFence = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const firstBrace = withoutFence.indexOf("{");
  const lastBrace = withoutFence.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace < firstBrace) throw new Error("Model response did not contain a JSON object");
  const parsed = coachDecisionSchema.parse(JSON.parse(withoutFence.slice(firstBrace, lastBrace + 1)));
  const words = parsed.speak.trim() ? parsed.speak.trim().split(/\s+/) : [];
  if (words.length > 16) throw new Error("Spoken response exceeded 16 words");
  if (parsed.decision === "NO_CHANGE" && parsed.speak !== "") throw new Error("NO_CHANGE must have an empty spoken response");
  if (state.draft) {
    if (parsed.threat || parsed.opportunity || parsed.itemPlan || parsed.macroJob) throw new Error("Draft responses must set live-only fields to null");
  } else {
    if (parsed.decision !== "NO_CHANGE" && (parsed.horizonSeconds < 20 || parsed.horizonSeconds > 90)) {
      throw new Error("Live macro horizon must be between 20 and 90 seconds");
    }
    if (parsed.opportunity?.confidence === "strong") {
      throw new Error("Strong opportunity requires current target survivability and nearby-support facts");
    }
    if (parsed.decision === "FIGHT" && combatReadiness?.fightReadiness === "not_ready") {
      throw new Error("Fight decision conflicts with combat-readiness assessment");
    }
  }
  return parsed;
}

function highestPriority(events: readonly DetectedGameEvent[]): EventPriority | undefined {
  let highest: EventPriority | undefined;
  for (const event of events) {
    if (!highest || priorityRank[event.priority] < priorityRank[highest]) highest = event.priority;
  }
  return highest;
}

function phaseFor(state: SemanticGameState): CoachPhase {
  return state.draft ? "draft" : "live";
}

function draftSignature(state: SemanticGameState): string | undefined {
  if (!state.draft) return undefined;
  const entries = [...state.draft.picks, ...state.draft.bans]
    .sort((left, right) => left.type.localeCompare(right.type) || left.team - right.team || left.order - right.order)
    .map((entry) => [entry.type, entry.team, entry.order, entry.internalName ?? entry.hero, entry.heroId ?? null]);
  return JSON.stringify([state.draft.activeTeam ?? null, state.draft.isPick ?? null, entries]);
}

function canonicalName(value: string): string {
  return value.toLowerCase().replace(/^item_/, "").replace(/[^a-z0-9]+/g, "");
}

function ownsItem(state: SemanticGameState, itemName: string | undefined): boolean {
  if (!itemName) return false;
  const expected = canonicalName(itemName);
  return state.me.items.some((item) => item.ownerPath === "local" && canonicalName(item.name) === expected);
}

function sameHero(left: string | null | undefined, right: unknown): boolean {
  return typeof right === "string" && left !== null && left !== undefined && canonicalName(left) === canonicalName(right);
}

function eventCancellation(plan: CurrentPlan, event: DetectedGameEvent): string | undefined {
  if (event.kind === "PLAYER_DIED") return "Player died; the active map plan is no longer executable.";
  if (event.kind === "PLAYER_RESPAWNED") return "Player respawned; lane allocation and objective timing need a new plan.";
  const hero = typeof event.facts.hero === "string" ? canonicalName(event.facts.hero) : undefined;
  const matchingClause = plan.cancelWhen.find((clause) => {
    const normalized = canonicalName(clause);
    if (hero && !normalized.includes(hero)) return false;
    if (event.kind === "ENEMY_BECAME_VISIBLE") return /appear|show|arriv|visible/.test(normalized);
    if (event.kind === "ENEMY_DISAPPEARED") return /disappear|missing|leave/.test(normalized);
    if (event.kind === "ENEMY_LANE_CHANGED") return /arriv|enter|rotate|disappear/.test(normalized);
    if (event.kind === "ENEMY_DIED") return /dead|death|respawn/.test(normalized);
    return false;
  });
  return matchingClause ? `Cancel condition observed: ${matchingClause}` : undefined;
}

export class CoachScheduler {
  readonly #engine: CoachInferenceEngine;
  readonly #now: () => number;
  readonly #options: CoachSchedulerOptions;
  #state: SemanticGameState | undefined;
  #previousState: SemanticGameState | undefined;
  #active: ActiveRequest | undefined;
  #activeRun: Promise<void> | undefined;
  #pending: CoachTrigger | undefined;
  #currentPlan: CurrentPlan | undefined;
  #latestCriticalVersion = 0;
  #lastP3Evaluation: { completedAtMs: number; horizonSeconds: number } | undefined;
  #lastEvaluatedDraftSignature: string | undefined;
  #lastDraftAttempt: { signature: string; attemptedAtMs: number } | undefined;
  #requestSequence = 0;
  #disposed = false;
  readonly #usage: CoachInferenceUsage & { requestCount: number } = {
    requestCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    premiumRequests: 0,
  };

  constructor(engine: CoachInferenceEngine, options: CoachSchedulerOptions) {
    this.#engine = engine;
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
  }

  get status(): CoachSchedulerStatus {
    return {
      model: this.#engine.modelLabel,
      activeRequest: this.#active ? {
        requestId: this.#active.requestId,
        priority: this.#active.priority,
        stateVersion: this.#active.stateVersion,
      } : undefined,
      pendingRequest: this.#pending ? {
        priority: this.#pending.priority,
        stateVersion: this.#pending.stateVersion,
        reason: this.#pending.reason,
      } : undefined,
      currentPlan: this.#currentPlan,
      usage: { ...this.#usage },
    };
  }

  observe(state: SemanticGameState, events: readonly DetectedGameEvent[]): void {
    if (this.#disposed) return;
    if (this.#state && state.version <= this.#state.version) throw new RangeError(`State version must increase: ${state.version} <= ${this.#state.version}`);
    const previousPhase = this.#state ? phaseFor(this.#state) : undefined;
    const previousDraftSignature = this.#state ? draftSignature(this.#state) : undefined;
    if (previousPhase && previousPhase !== phaseFor(state)) this.#currentPlan = undefined;
    this.#previousState = this.#state;
    this.#state = state;

    let plannedItemEvent: DetectedGameEvent | undefined;
    if (this.#currentPlan?.itemPlan) {
      plannedItemEvent = events.find((event) =>
        event.kind === "ITEM_ADDED"
        && typeof event.facts.item === "string"
        && canonicalName(event.facts.item) === canonicalName(this.#currentPlan!.itemPlan!.nextItem)
      );
      if (plannedItemEvent || ownsItem(state, this.#currentPlan.itemPlan.nextItem)) {
        const item = this.#currentPlan.itemPlan.nextItem;
        this.#currentPlan = undefined;
        this.#options.onPlanInvalidated?.(`${item} acquired; reassessing the next item and route.`);
      }
    }

    const deadThreat = events.find((event) =>
      event.kind === "ENEMY_DIED"
      && (
        sameHero(this.#currentPlan?.threat?.hero, event.facts.hero)
        || sameHero(this.#currentPlan?.opportunity?.hero, event.facts.hero)
      )
    );
    if (deadThreat) {
      const hero = typeof deadThreat.facts.hero === "string" ? deadThreat.facts.hero : "Threat";
      this.#currentPlan = undefined;
      this.#options.onPlanInvalidated?.(`${hero} died; reassessing the fight and rotation.`);
    }

    if (this.#currentPlan) {
      const cancellation = events.map((event) => eventCancellation(this.#currentPlan!, event)).find(Boolean);
      if (cancellation) {
        this.#currentPlan = undefined;
        this.#options.onPlanInvalidated?.(cancellation);
      }
    }

    if (state.draft) {
      const signature = draftSignature(state);
      if (signature !== previousDraftSignature) this.#latestCriticalVersion = state.version;
      this.#requestDraftEvaluation(events);
      return;
    }

    const p0Events = events.filter((event) => event.priority === "P0");
    if (p0Events.length > 0) {
      this.#latestCriticalVersion = state.version;
      this.#abortActiveMacro(state.version);
    }
    const strategicEvents = events.filter((event) => routeEvent(event).requestStrategic || event === plannedItemEvent);
    const priority = highestPriority(strategicEvents);
    if (!priority) return;
    const relevantEvents = strategicEvents.filter((event) => event.priority === priority);
    this.request({
      priority,
      reason: relevantEvents.map((event) => event.summary).join("; "),
      stateVersion: state.version,
      events: relevantEvents,
    });
  }

  request(trigger: CoachTrigger): boolean {
    if (this.#disposed || !this.#state) return false;
    if (trigger.priority === "P3" && (this.#active || this.#pending)) return false;

    if (this.#active) {
      this.#queue(trigger);
      if (priorityRank[trigger.priority] < priorityRank[this.#active.priority]) {
        this.#active.aborted = true;
        void this.#engine.abort().catch((error) => {
          this.#reject(this.#active?.requestId ?? "unknown", this.#active?.stateVersion ?? trigger.stateVersion, "failed", `Abort failed: ${String(error)}`);
        });
      }
      return true;
    }

    this.#start(trigger);
    return true;
  }

  requestPeriodic(): void {
    if (!this.#state) return;
    if (this.#state.draft) {
      this.#requestDraftEvaluation([]);
      return;
    }
    if (this.#lastP3Evaluation) {
      const ageMs = this.#now() - this.#lastP3Evaluation.completedAtMs;
      const reconsiderAfterMs = Math.min(40_000, Math.max(25_000, this.#lastP3Evaluation.horizonSeconds * 1_000));
      if (ageMs < reconsiderAfterMs) return;
    }
    this.request({ priority: "P3", reason: "Periodic macro reconsideration", stateVersion: this.#state.version, events: [] });
  }

  requestManual(reason = "Player requested advice"): void {
    if (!this.#state) return;
    this.request({ priority: "P2", reason, stateVersion: this.#state.version, events: [] });
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#pending = undefined;
    if (this.#active) {
      this.#active.aborted = true;
      await this.#engine.abort().catch(() => undefined);
    }
    await this.#activeRun?.catch(() => undefined);
    await this.#engine.dispose();
  }

  #requestDraftEvaluation(events: readonly DetectedGameEvent[]): void {
    const state = this.#state;
    const signature = state ? draftSignature(state) : undefined;
    if (!state?.draft || !signature || signature === this.#lastEvaluatedDraftSignature) return;
    const now = this.#now();
    if (this.#lastDraftAttempt?.signature === signature && now - this.#lastDraftAttempt.attemptedAtMs < 15_000) return;
    const referenceSignature = this.#lastEvaluatedDraftSignature ?? this.#lastDraftAttempt?.signature;
    const semanticChange = referenceSignature !== undefined && referenceSignature !== signature;
    const accepted = this.request({
      priority: semanticChange ? "P1" : "P3",
      reason: semanticChange ? "Draft state changed" : this.#lastDraftAttempt ? "Draft recommendation retry" : "Draft recommendation",
      stateVersion: state.version,
      events,
    });
    if (accepted) this.#lastDraftAttempt = { signature, attemptedAtMs: now };
  }

  #abortActiveMacro(stateVersion: number): void {
    if (!this.#active || this.#active.aborted || priorityRank[this.#active.priority] < priorityRank.P2) return;
    const active = this.#active;
    active.aborted = true;
    if (this.#pending?.priority === "P3") this.#pending = undefined;
    void this.#engine.abort().catch((error) => {
      this.#reject(active.requestId, stateVersion, "failed", `Abort failed: ${String(error)}`);
    });
  }

  #queue(trigger: CoachTrigger): void {
    if (!this.#pending || priorityRank[trigger.priority] <= priorityRank[this.#pending.priority]) this.#pending = trigger;
  }

  #recordUsage(usage: CoachInferenceUsage): void {
    this.#usage.requestCount++;
    this.#usage.inputTokens += usage.inputTokens;
    this.#usage.outputTokens += usage.outputTokens;
    this.#usage.reasoningTokens += usage.reasoningTokens;
    this.#usage.cacheReadTokens += usage.cacheReadTokens;
    this.#usage.cacheWriteTokens += usage.cacheWriteTokens;
    this.#usage.totalTokens += usage.totalTokens;
    this.#usage.costUsd += usage.costUsd;
    this.#usage.premiumRequests += usage.premiumRequests;
  }

  #start(trigger: CoachTrigger): void {
    const run = this.#run(trigger);
    this.#activeRun = run;
    void run.finally(() => {
      if (this.#activeRun === run) this.#activeRun = undefined;
    });
  }

  async #run(trigger: CoachTrigger): Promise<void> {
    const state = this.#state;
    if (!state || this.#disposed) return;
    const requestId = `${this.#options.matchId}:${++this.#requestSequence}`;
    const active: ActiveRequest = { requestId, stateVersion: state.version, priority: trigger.priority, aborted: false };
    this.#active = active;
    const startedAtMs = this.#now();
    let firstTokenAtMs: number | undefined;
    const request: CoachInferenceRequest = {
      requestId,
      state,
      previousState: this.#previousState,
      trigger,
      currentPlan: this.#currentPlan,
    };

    try {
      const inference = await this.#engine.prompt(request, (delta) => {
        if (firstTokenAtMs === undefined) firstTokenAtMs = this.#now();
        this.#options.onTextDelta?.(requestId, delta);
      });
      this.#recordUsage(inference.usage);
      const raw = inference.text;
      if (active.aborted) {
        this.#reject(requestId, state.version, "aborted", "Superseded by a higher-priority request");
        return;
      }
      if (this.#latestCriticalVersion > state.version) {
        this.#reject(requestId, state.version, "stale", `Critical state advanced to version ${this.#latestCriticalVersion}`);
        return;
      }

      let decision: CoachDecision;
      try {
        decision = parseDecision(raw, state, inference.combatReadiness);
      } catch (error) {
        this.#reject(requestId, state.version, "invalid", error instanceof Error ? error.message : String(error));
        return;
      }
      const latestState = this.#state;
      if (!state.draft && latestState && ownsItem(latestState, decision.itemPlan?.nextItem)) {
        const item = decision.itemPlan!.nextItem;
        this.#options.onPlanInvalidated?.(`${item} was acquired while coaching; reassessing current inventory.`);
        this.#pending = {
          priority: "P1",
          reason: `${item} acquired during inference`,
          stateVersion: latestState.version,
          events: [],
        };
        this.#reject(requestId, state.version, "stale", `${item} is already owned in state ${latestState.version}`);
        return;
      }
      const completedAtMs = this.#now();
      if (state.draft) this.#lastEvaluatedDraftSignature = draftSignature(state);
      else if (trigger.priority === "P3") {
        this.#lastP3Evaluation = { completedAtMs, horizonSeconds: decision.horizonSeconds };
      }
      if (decision.decision === "NO_CHANGE") return;
      this.#currentPlan = {
        action: decision.action,
        reason: decision.reason,
        cancelWhen: decision.cancelWhen,
        createdAtMs: completedAtMs,
        horizonSeconds: decision.horizonSeconds,
        threat: decision.threat,
        opportunity: decision.opportunity,
        itemPlan: decision.itemPlan,
        lanePlan: decision.lanePlan,
        macroJob: decision.macroJob,
      };
      this.#options.onDecision({
        requestId,
        matchId: this.#options.matchId,
        stateVersion: state.version,
        phase: phaseFor(state),
        trigger,
        decision,
        model: this.#engine.modelLabel,
        startedAtMs,
        completedAtMs,
        firstTokenLatencyMs: firstTokenAtMs === undefined ? undefined : firstTokenAtMs - startedAtMs,
        combatReadiness: inference.combatReadiness,
      });
    } catch (error) {
      this.#reject(requestId, state.version, active.aborted ? "aborted" : "failed", error instanceof Error ? error.message : String(error));
    } finally {
      if (this.#active === active) this.#active = undefined;
      if (!this.#disposed && !this.#active && this.#pending) {
        const pending = this.#pending;
        this.#pending = undefined;
        this.#start(pending);
      }
    }
  }

  #reject(requestId: string, stateVersion: number, reason: RejectedCoachResponse["reason"], detail: string): void {
    this.#options.onRejected?.({ requestId, stateVersion, reason, detail });
  }
}
