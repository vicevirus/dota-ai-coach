import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/thinking";
import { z } from "zod";
import type { DotaKnowledgeStore } from "../knowledge/store.ts";
import {
  buildCoachPrompt,
  buildCombatReadinessPrompt,
  combatReadinessSystemPrompt,
  liveCoachSystemPrompt,
} from "./context.ts";
import {
  coachDecisionSchema,
  combatReadinessSchema,
  type CoachInferenceEngine,
  type CoachInferenceRequest,
  type CoachInferenceResult,
  type CoachInferenceUsage,
  type CombatReadinessAssessment,
} from "./types.ts";
import { createRestrictedOmpSession, sessionInferenceUsage } from "./omp-session.ts";

export interface OmpCoachOptions {
  model?: string;
  thinkingLevel?: ConfiguredThinkingLevel;
  knowledge?: DotaKnowledgeStore;
}

function addUsage(left: CoachInferenceUsage, right: CoachInferenceUsage): CoachInferenceUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    costUsd: left.costUsd + right.costUsd,
    premiumRequests: left.premiumRequests + right.premiumRequests,
  };
}

function emptyUsage(): CoachInferenceUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    premiumRequests: 0,
  };
}

function parseCombatReadiness(raw: string): CombatReadinessAssessment {
  const withoutFence = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const firstBrace = withoutFence.indexOf("{");
  const lastBrace = withoutFence.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace < firstBrace) throw new Error("Combat-readiness analyst did not return a JSON object");
  return combatReadinessSchema.parse(JSON.parse(withoutFence.slice(firstBrace, lastBrace + 1)));
}
function combatStateSignature(request: CoachInferenceRequest): string {
  const state = request.state;
  const position = state.me.position;
  const nearbyHeroes = state.visibleMinimapHeroes
    .filter((hero) => {
      if (!position || hero.x === undefined || hero.y === undefined) return false;
      return Math.hypot(position.x - hero.x, position.y - hero.y) <= 2_500;
    })
    .map((hero) => [hero.internalName ?? hero.name, hero.team, hero.lane ?? null])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  return JSON.stringify({
    alive: state.me.alive,
    level: state.me.level,
    hpBand: Math.floor(state.me.hpPct / 10),
    manaBand: Math.floor(state.me.manaPct / 10),
    statuses: [...state.me.statuses].sort(),
    goldBand: state.me.gold === undefined ? null : Math.floor(state.me.gold / 500),
    netWorthBand: state.me.netWorth === undefined ? null : Math.floor(state.me.netWorth / 1_000),
    upgrades: [state.me.hasAghanimScepter, state.me.hasAghanimShard],
    permanentBuffs: state.me.permanentBuffs.map((buff) => [buff.name, buff.stacks === undefined ? null : Math.floor(buff.stacks / 5)]),
    items: state.me.items.map((item) => [item.ownerPath, item.slot, item.name, item.canCast, (item.cooldownSeconds ?? 0) > 0, item.charges]),
    abilities: state.me.abilities.map((ability) => [ability.slot, ability.name, ability.level, ability.canCast, ability.cooldownSeconds > 0, ability.charges]),
    nearbyHeroes,
    missingEnemies: state.knownEnemies
      .filter((enemy) => !enemy.visible && enemy.lifeState !== "dead")
      .map((enemy) => enemy.internalName)
      .sort(),
    enemyLife: state.knownEnemies.map((enemy) => [enemy.internalName, enemy.lifeState]).sort(),
    confirmedEnemyDeaths: state.recentEnemyDeaths.filter((death) => death.confirmedDead).map((death) => death.id).sort(),
    laneSafety: [
      state.laneSafety.lane,
      state.laneSafety.alliedCreepsNearby > 0,
      state.laneSafety.enemyCreepsNearby > 0,
      state.laneSafety.enemyTeleportThreat,
      state.laneSafety.towerDiveRisk,
      state.laneSafety.unsupportedPush,
    ],
    deathContext: !state.me.alive || request.trigger.events.some((event) => event.kind === "PLAYER_DIED"),
  });
}


export class OmpCoachEngine implements CoachInferenceEngine {
  readonly #coachSession: AgentSession;
  readonly #analystSession: AgentSession;
  readonly #coachUnsubscribe: () => void;
  readonly #analystUnsubscribe: () => void;
  readonly #knowledge: DotaKnowledgeStore | undefined;
  #onTextDelta: ((delta: string) => void) | undefined;
  #coachBuffer = "";
  #analystBuffer = "";
  #coachStructuredOutput: unknown;
  #analystStructuredOutput: unknown;
  #prompting = false;
  #requiresReset = false;
  #combatCache: { signature: string; assessment: CombatReadinessAssessment } | undefined;

  readonly modelLabel: string;

  private constructor(
    coachSession: AgentSession,
    analystSession: AgentSession,
    modelLabel: string,
    knowledge?: DotaKnowledgeStore,
  ) {
    this.#coachSession = coachSession;
    this.#analystSession = analystSession;
    this.#knowledge = knowledge;
    this.modelLabel = modelLabel;
    this.#coachUnsubscribe = coachSession.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolName === "yield") {
        const details = event.result?.details;
        if (details && typeof details === "object" && Reflect.get(details, "status") === "success") {
          this.#coachStructuredOutput = Reflect.get(details, "data");
        }
        return;
      }
      if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      const delta = event.assistantMessageEvent.delta;
      this.#coachBuffer += delta;
      this.#onTextDelta?.(delta);
    });
    this.#analystUnsubscribe = analystSession.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolName === "yield") {
        const details = event.result?.details;
        if (details && typeof details === "object" && Reflect.get(details, "status") === "success") {
          this.#analystStructuredOutput = Reflect.get(details, "data");
        }
        return;
      }
      if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      this.#analystBuffer += event.assistantMessageEvent.delta;
    });
  }

  static async create(options: OmpCoachOptions = {}): Promise<OmpCoachEngine> {
    const coach = await createRestrictedOmpSession({
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      systemPrompt: liveCoachSystemPrompt,
      outputSchema: z.toJSONSchema(coachDecisionSchema),
      outputSchemaMode: "strict",
    });
    try {
      const analyst = await createRestrictedOmpSession({
        model: options.model,
        thinkingLevel: options.thinkingLevel,
        systemPrompt: combatReadinessSystemPrompt,
        outputSchema: z.toJSONSchema(combatReadinessSchema),
        outputSchemaMode: "strict",
        taskDepth: 1,
        parentTaskPrefix: "CombatReadiness",
        parentAgentId: "Main",
        agentId: "CombatReadiness",
        agentDisplayName: "combat-readiness",
      });
      return new OmpCoachEngine(coach.session, analyst.session, coach.modelLabel, options.knowledge);
    } catch (error) {
      await coach.session.dispose();
      throw error;
    }
  }

  async prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<CoachInferenceResult> {
    if (this.#prompting) throw new Error("OMP coach pipeline already has an active prompt");
    if (this.#requiresReset) {
      const recovered = await this.#resetAllContexts();
      if (recovered) this.#requiresReset = false;
      throw new Error(recovered
        ? "OMP coach pipeline context reset recovered; retry the request"
        : "OMP coach pipeline context requires reset before another request");
    }

    this.#prompting = true;
    this.#coachBuffer = "";
    this.#analystBuffer = "";
    this.#coachStructuredOutput = undefined;
    this.#analystStructuredOutput = undefined;
    this.#onTextDelta = onTextDelta;
    try {
      const knowledge = this.#knowledge?.contextFor(request.state);
      let usage = emptyUsage();
      let combatReadiness: CombatReadinessAssessment | undefined;
      const awaitingFirstDecision = request.currentPlan === undefined;
      if (!request.state.draft && !awaitingFirstDecision) {
        const signature = combatStateSignature(request);
        if (this.#combatCache?.signature === signature) {
          combatReadiness = this.#combatCache.assessment;
        } else {
          const analystUsage = await this.#runSession(
            this.#analystSession,
            buildCombatReadinessPrompt(request, knowledge),
          );
          usage = addUsage(usage, analystUsage);
          combatReadiness = this.#analystStructuredOutput === undefined
            ? parseCombatReadiness(this.#analystBuffer)
            : combatReadinessSchema.parse(this.#analystStructuredOutput);
          this.#combatCache = { signature, assessment: combatReadiness };
        }
      }

      const coachRequest = combatReadiness ? { ...request, combatReadiness } : request;
      const coachUsage = await this.#runSession(this.#coachSession, buildCoachPrompt(coachRequest, knowledge));
      usage = addUsage(usage, coachUsage);
      const coachText = this.#coachStructuredOutput === undefined
        ? this.#coachBuffer
        : JSON.stringify(coachDecisionSchema.parse(this.#coachStructuredOutput));
      return { text: coachText, usage, combatReadiness };
    } finally {
      this.#onTextDelta = undefined;
      this.#prompting = false;
    }
  }

  async #runSession(session: AgentSession, prompt: string): Promise<CoachInferenceUsage> {
    let usage: CoachInferenceUsage | undefined;
    let failure: unknown;
    try {
      await session.prompt(prompt, { expandPromptTemplates: false });
      usage = sessionInferenceUsage(session);
    } catch (error) {
      failure = error;
    }
    const reset = await this.#resetContext(session);
    if (!reset) this.#requiresReset = true;
    if (failure) throw failure;
    if (!reset) throw new Error("OMP pipeline session context did not reset");
    return usage!;
  }

  async #resetContext(session: AgentSession): Promise<boolean> {
    try {
      return await session.resetSessionContext() !== undefined;
    } catch {
      return false;
    }
  }

  async #resetAllContexts(): Promise<boolean> {
    const [coach, analyst] = await Promise.all([
      this.#resetContext(this.#coachSession),
      this.#resetContext(this.#analystSession),
    ]);
    return coach && analyst;
  }

  async abort(): Promise<void> {
    await Promise.all([
      this.#coachSession.abort(),
      this.#analystSession.abort(),
    ]);
  }

  async dispose(): Promise<void> {
    this.#coachUnsubscribe();
    this.#analystUnsubscribe();
    await Promise.all([
      this.#coachSession.dispose(),
      this.#analystSession.dispose(),
    ]);
  }
}
