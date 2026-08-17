import { performance } from "node:perf_hooks";
import { priorityRank, type DetectedGameEvent, type EventPriority } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";
import {
  coachDecisionSchema,
  type CoachDecision,
  type CoachInferenceEngine,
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
}

function parseDecision(raw: string, urgent: boolean): CoachDecision {
  const trimmed = raw.trim();
  const withoutFence = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const firstBrace = withoutFence.indexOf("{");
  const lastBrace = withoutFence.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace < firstBrace) throw new Error("Model response did not contain a JSON object");
  const parsed = coachDecisionSchema.parse(JSON.parse(withoutFence.slice(firstBrace, lastBrace + 1)));
  const wordLimit = urgent ? 8 : 16;
  const words = parsed.speak.trim() ? parsed.speak.trim().split(/\s+/) : [];
  if (words.length > wordLimit) throw new Error(`Spoken response exceeded ${wordLimit} words`);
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

export class CoachScheduler {
  readonly #engine: CoachInferenceEngine;
  readonly #options: CoachSchedulerOptions;
  #state: SemanticGameState | undefined;
  #previousState: SemanticGameState | undefined;
  #active: ActiveRequest | undefined;
  #activeRun: Promise<void> | undefined;
  #pending: CoachTrigger | undefined;
  #currentPlan: CurrentPlan | undefined;
  #latestCriticalVersion = 0;
  #requestSequence = 0;
  #disposed = false;

  constructor(engine: CoachInferenceEngine, options: CoachSchedulerOptions) {
    this.#engine = engine;
    this.#options = options;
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
    };
  }

  observe(state: SemanticGameState, events: readonly DetectedGameEvent[]): void {
    if (this.#disposed) return;
    if (this.#state && state.version <= this.#state.version) throw new RangeError(`State version must increase: ${state.version} <= ${this.#state.version}`);
    if (this.#state && phaseFor(this.#state) !== phaseFor(state)) this.#currentPlan = undefined;
    this.#previousState = this.#state;
    this.#state = state;

    const priority = highestPriority(events);
    if (!priority || priority === "P3") return;
    if (priority === "P0" || state.draft) this.#latestCriticalVersion = state.version;
    const relevantEvents = events.filter((event) => event.priority === priority);
    this.request({
      priority,
      reason: relevantEvents.map((event) => event.summary).join("; "),
      stateVersion: state.version,
      events: relevantEvents,
    });
  }

  request(trigger: CoachTrigger): void {
    if (this.#disposed || !this.#state) return;
    if (trigger.priority === "P3" && (this.#active || this.#pending)) return;

    if (this.#active) {
      this.#queue(trigger);
      if (priorityRank[trigger.priority] < priorityRank[this.#active.priority]) {
        this.#active.aborted = true;
        void this.#engine.abort().catch((error) => {
          this.#reject(this.#active?.requestId ?? "unknown", this.#active?.stateVersion ?? trigger.stateVersion, "failed", `Abort failed: ${String(error)}`);
        });
      }
      return;
    }

    this.#start(trigger);
  }

  requestPeriodic(): void {
    if (!this.#state) return;
    if (!this.#state.draft && this.#currentPlan) {
      const ageMs = performance.now() - this.#currentPlan.createdAtMs;
      const reconsiderAfterMs = Math.min(45_000, Math.max(15_000, this.#currentPlan.horizonSeconds * 1_000));
      if (ageMs < reconsiderAfterMs) return;
    }
    const reason = this.#state.draft ? "Draft recommendation" : "Periodic macro reconsideration";
    this.request({ priority: "P3", reason, stateVersion: this.#state.version, events: [] });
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

  #queue(trigger: CoachTrigger): void {
    if (!this.#pending || priorityRank[trigger.priority] <= priorityRank[this.#pending.priority]) this.#pending = trigger;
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
    const startedAtMs = performance.now();
    let firstTokenAtMs: number | undefined;
    const request: CoachInferenceRequest = {
      requestId,
      state,
      previousState: this.#previousState,
      trigger,
      currentPlan: this.#currentPlan,
    };

    try {
      const raw = await this.#engine.prompt(request, (delta) => {
        if (firstTokenAtMs === undefined) firstTokenAtMs = performance.now();
        this.#options.onTextDelta?.(requestId, delta);
      });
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
        decision = parseDecision(raw, trigger.priority === "P0" || trigger.priority === "P1");
      } catch (error) {
        this.#reject(requestId, state.version, "invalid", error instanceof Error ? error.message : String(error));
        return;
      }
      if (decision.decision === "NO_CHANGE") return;

      const completedAtMs = performance.now();
      this.#currentPlan = { action: decision.action, createdAtMs: completedAtMs, horizonSeconds: decision.horizonSeconds };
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
