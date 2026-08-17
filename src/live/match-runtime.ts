import { performance } from "node:perf_hooks";
import type {
  CoachInferenceEngine,
  PublishedCoachDecision,
  RejectedCoachResponse,
} from "../coach/types.ts";
import { EventDetector } from "../events/detector.ts";
import { routeEvent } from "../events/routing.ts";
import type { DetectedGameEvent } from "../events/types.ts";
import { CoachScheduler, type CoachSchedulerStatus } from "../scheduler/coach-scheduler.ts";
import { EnemyTracker } from "../state/enemy-tracker.ts";
import { normalizeGameState, type SemanticDraftState, type SemanticGameState } from "../state/normalize.ts";
import { RawStateStore } from "../state/raw-store.ts";

const coachableStates = new Set([
  "DOTA_GAMERULES_STATE_HERO_SELECTION",
  "DOTA_GAMERULES_STATE_STRATEGY_TIME",
  "DOTA_GAMERULES_STATE_TEAM_SHOWCASE",
  "DOTA_GAMERULES_STATE_PRE_GAME",
  "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS",
]);

export interface MatchRuntimeOptions {
  macroIntervalMs?: number;
  dangerQuietWindowMs?: number;
  engineFactory: () => Promise<CoachInferenceEngine>;
  onDecision?: (decision: PublishedCoachDecision) => void;
  onRejected?: (response: RejectedCoachResponse) => void;
  onPlanInvalidated?: (reason: string) => void;
  onTextDelta?: (requestId: string, delta: string) => void;
}

export interface MatchRuntimeStatus {
  ready: boolean;
  matchActive: boolean;
  gsiConnected: boolean;
  matchId?: string;
  stateVersion: number;
  gameState?: string;
  hero?: string;
  localTeam?: number;
  draftAvailable: boolean;
  draft?: SemanticDraftState;
  draftSource?: "gsi" | "vision";
  model?: string;
  scheduler?: CoachSchedulerStatus;
  latestDecision?: PublishedCoachDecision;
  reassessmentReason?: string;
  lastError?: string;
  rejectedResponses: number;
}

export interface GsiIngestResult {
  stateVersion: number;
  semantic: boolean;
  matchActive: boolean;
  detectedEvents: readonly DetectedGameEvent[];
}

function realMatchId(state: SemanticGameState): string | undefined {
  const id = state.map.matchId;
  return id && id !== "0" ? id : undefined;
}

function isCoachable(state: SemanticGameState): boolean {
  return state.map.state !== undefined && coachableStates.has(state.map.state);
}

export class LiveMatchRuntime {
  readonly #rawStore = new RawStateStore();
  readonly #detector = new EventDetector();
  readonly #enemyTracker = new EnemyTracker();
  readonly #options: Required<Pick<MatchRuntimeOptions, "macroIntervalMs" | "dangerQuietWindowMs">> & MatchRuntimeOptions;
  readonly #engineFactory: () => Promise<CoachInferenceEngine>;
  #scheduler: CoachScheduler | undefined;
  #latestState: SemanticGameState | undefined;
  #latestObservedAtMs = 0;
  #hasObservedGsi = false;
  #draftVision: SemanticDraftState | undefined;
  #bufferedEvents: DetectedGameEvent[] = [];
  #matchId: string | undefined;
  #knownRealMatchId: string | undefined;
  #startPromise: Promise<void> | undefined;
  #cleanupPromise: Promise<void> = Promise.resolve();
  #macroTimer: ReturnType<typeof setInterval> | undefined;
  #dangerQuietTimer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;
  #latestDecision: PublishedCoachDecision | undefined;
  #reassessmentReason: string | undefined;
  #lastError: string | undefined;
  #nextStartAttemptAtMs = 0;
  #rejectedResponses = 0;
  #disposed = false;

  constructor(options: MatchRuntimeOptions) {
    this.#options = {
      macroIntervalMs: options.macroIntervalMs ?? 15_000,
      dangerQuietWindowMs: options.dangerQuietWindowMs ?? 5_000,
      ...options,
    };
    this.#engineFactory = options.engineFactory;
  }

  get status(): MatchRuntimeStatus {
    return {
      ready: !this.#disposed,
      gsiConnected: this.#hasObservedGsi,
      matchActive: this.#scheduler !== undefined,
      matchId: this.#matchId,
      stateVersion: this.#rawStore.version,
      gameState: this.#rawStore.current.map?.game_state ?? this.#latestState?.map.state,
      hero: this.#latestState?.me.hero,
      localTeam: this.#latestState?.me.team,
      draftAvailable: this.#latestState?.draft !== undefined,
      draft: this.#latestState?.draft,
      draftSource: this.#latestState?.draft
        ? Object.keys(this.#rawStore.current.draft ?? {}).length > 0 ? "gsi" : "vision"
        : undefined,
      model: this.#scheduler?.status.model,
      scheduler: this.#scheduler?.status,
      latestDecision: this.#latestDecision,
      reassessmentReason: this.#reassessmentReason,
      lastError: this.#lastError,
      rejectedResponses: this.#rejectedResponses,
    };
  }

  ingest(payload: unknown, observedAtMs = performance.now()): GsiIngestResult {
    if (this.#disposed) throw new Error("Live match runtime is disposed");
    const transition = this.#rawStore.ingest(payload);
    this.#hasObservedGsi = true;
    this.#latestObservedAtMs = observedAtMs;
    if (transition.state.map?.game_state !== "DOTA_GAMERULES_STATE_HERO_SELECTION") this.#draftVision = undefined;
    return this.#processCurrentState(transition.version, observedAtMs);
  }

  ingestDraftVision(draft: SemanticDraftState, observedAtMs = performance.now()): GsiIngestResult | undefined {
    if (this.#disposed) throw new Error("Live match runtime is disposed");
    if (!this.#hasObservedGsi || this.#rawStore.current.map?.game_state !== "DOTA_GAMERULES_STATE_HERO_SELECTION") return undefined;
    this.#draftVision = draft;
    const transition = this.#rawStore.ingest({});
    return this.#processCurrentState(transition.version, observedAtMs);
  }

  requestManual(reason?: string): boolean {
    if (!this.#scheduler) return false;
    this.#scheduler.requestManual(reason);
    return true;
  }

  expireIfInactive(nowMs: number, timeoutMs: number): boolean {
    if (!Number.isFinite(nowMs)) throw new RangeError("nowMs must be finite");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be positive");
    if (!this.#hasObservedGsi || nowMs - this.#latestObservedAtMs < timeoutMs) return false;

    this.#hasObservedGsi = false;
    this.#stopMatch();
    this.#detector.reset();
    this.#enemyTracker.reset();
    this.#bufferedEvents = [];
    this.#latestState = undefined;
    this.#knownRealMatchId = undefined;
    this.#draftVision = undefined;
    this.#nextStartAttemptAtMs = 0;
    this.#rawStore.clear();
    return true;
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopMatch();
    this.#enemyTracker.reset();
    await this.#startPromise?.catch(() => undefined);
    await this.#cleanupPromise;
  }

  #processCurrentState(version: number, observedAtMs: number): GsiIngestResult {
    const normalized = normalizeGameState(this.#rawStore.current, version, this.#draftVision);
    if (!normalized) return { stateVersion: version, semantic: false, matchActive: this.#scheduler !== undefined, detectedEvents: [] };

    const incomingRealMatchId = realMatchId(normalized);
    if (incomingRealMatchId && this.#knownRealMatchId && incomingRealMatchId !== this.#knownRealMatchId) {
      this.#stopMatch();
      this.#detector.reset();
      this.#enemyTracker.reset();
      this.#bufferedEvents = [];
      this.#draftVision = undefined;
    }
    if (incomingRealMatchId) this.#knownRealMatchId = incomingRealMatchId;

    const state = this.#enemyTracker.enrich(normalized, observedAtMs);
    this.#latestState = state;
    const events = this.#detector.ingest(state, observedAtMs);
    let restartQuietWindow = false;
    for (const event of events) restartQuietWindow ||= routeEvent(event).restartQuietWindow;
    if (!isCoachable(state)) {
      this.#stopMatch();
      this.#detector.reset();
      this.#enemyTracker.reset();
      this.#bufferedEvents = [];
      return { stateVersion: state.version, semantic: true, matchActive: false, detectedEvents: events };
    }
    if (restartQuietWindow) this.#restartDangerQuietWindow();

    if (this.#scheduler) {
      this.#scheduler.observe(state, events);
    } else {
      this.#bufferedEvents.push(...events);
      if (this.#bufferedEvents.length > 32) this.#bufferedEvents.splice(0, this.#bufferedEvents.length - 32);
      this.#ensureMatchStarted();
    }
    return { stateVersion: state.version, semantic: true, matchActive: this.#scheduler !== undefined, detectedEvents: events };
  }

  #restartDangerQuietWindow(): void {
    clearTimeout(this.#dangerQuietTimer);
    const generation = this.#generation;
    this.#dangerQuietTimer = setTimeout(() => {
      this.#dangerQuietTimer = undefined;
      if (this.#disposed || generation !== this.#generation || !this.#latestState || !isCoachable(this.#latestState)) return;
      this.#scheduler?.requestManual("Post-danger strategic reassessment");
    }, this.#options.dangerQuietWindowMs);
    this.#dangerQuietTimer.unref?.();
  }

  #ensureMatchStarted(): void {
    if (this.#scheduler || this.#startPromise || this.#disposed || performance.now() < this.#nextStartAttemptAtMs) return;
    const generation = this.#generation;
    const start = this.#startMatch(generation);
    this.#startPromise = start;
    void start.finally(() => {
      if (this.#startPromise === start) this.#startPromise = undefined;
    });
  }

  async #startMatch(generation: number): Promise<void> {
    try {
      await this.#cleanupPromise;
      const engine = await this.#engineFactory();
      if (this.#disposed || generation !== this.#generation || !this.#latestState || !isCoachable(this.#latestState)) {
        await engine.dispose();
        return;
      }

      this.#matchId = realMatchId(this.#latestState) ?? `local-${Date.now()}`;
      const scheduler = new CoachScheduler(engine, {
        matchId: this.#matchId,
        onDecision: (decision) => {
          this.#latestDecision = decision;
          this.#reassessmentReason = undefined;
          this.#options.onDecision?.(decision);
        },
        onPlanInvalidated: (reason) => {
          this.#latestDecision = undefined;
          this.#reassessmentReason = reason;
          this.#options.onPlanInvalidated?.(reason);
        },
        onRejected: (response) => {
          this.#rejectedResponses++;
          this.#options.onRejected?.(response);
        },
        onTextDelta: this.#options.onTextDelta,
      });
      this.#scheduler = scheduler;
      this.#lastError = undefined;
      const oldestRelevantEventAtMs = this.#latestObservedAtMs - 1_000;
      const buffered = this.#bufferedEvents.filter((event) => event.observedAtMs >= oldestRelevantEventAtMs);
      this.#bufferedEvents = [];
      scheduler.observe(this.#latestState, buffered);
      scheduler.requestPeriodic();
      this.#macroTimer = setInterval(() => scheduler.requestPeriodic(), this.#options.macroIntervalMs);
      this.#macroTimer.unref?.();
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#nextStartAttemptAtMs = performance.now() + 10_000;
      console.error("COACH_SESSION_START_FAILED", this.#lastError);
    }
  }

  #stopMatch(): void {
    this.#generation++;
    clearInterval(this.#macroTimer);
    clearTimeout(this.#dangerQuietTimer);
    this.#latestDecision = undefined;
    this.#reassessmentReason = undefined;
    this.#macroTimer = undefined;
    this.#dangerQuietTimer = undefined;
    this.#matchId = undefined;
    const scheduler = this.#scheduler;
    this.#scheduler = undefined;
    if (scheduler) this.#cleanupPromise = this.#cleanupPromise.then(() => scheduler.dispose());
  }
}
