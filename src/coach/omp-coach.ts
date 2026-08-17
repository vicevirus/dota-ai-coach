import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/thinking";
import type { DotaKnowledgeStore } from "../knowledge/store.ts";
import { buildCoachPrompt, liveCoachSystemPrompt } from "./context.ts";
import type { CoachInferenceEngine, CoachInferenceRequest } from "./types.ts";
import { createRestrictedOmpSession } from "./omp-session.ts";


export interface OmpCoachOptions {
  model?: string;
  thinkingLevel?: ConfiguredThinkingLevel;
  knowledge?: DotaKnowledgeStore;
}

export class OmpCoachEngine implements CoachInferenceEngine {
  readonly #session: AgentSession;
  readonly #unsubscribe: () => void;
  readonly #knowledge: DotaKnowledgeStore | undefined;
  #onTextDelta: ((delta: string) => void) | undefined;
  #buffer = "";
  #prompting = false;

  readonly modelLabel: string;

  private constructor(session: AgentSession, modelLabel: string, knowledge?: DotaKnowledgeStore) {
    this.#session = session;
    this.#knowledge = knowledge;
    this.modelLabel = modelLabel;
    this.#unsubscribe = session.subscribe((event) => {
      if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
      const delta = event.assistantMessageEvent.delta;
      this.#buffer += delta;
      this.#onTextDelta?.(delta);
    });
  }

  static async create(options: OmpCoachOptions = {}): Promise<OmpCoachEngine> {
    const { session, modelLabel } = await createRestrictedOmpSession({
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      systemPrompt: liveCoachSystemPrompt,
    });
    return new OmpCoachEngine(session, modelLabel, options.knowledge);
  }

  async prompt(request: CoachInferenceRequest, onTextDelta: (delta: string) => void): Promise<string> {
    if (this.#prompting) throw new Error("OMP coach session already has an active prompt");
    this.#prompting = true;
    this.#buffer = "";
    this.#onTextDelta = onTextDelta;
    try {
      await this.#session.prompt(buildCoachPrompt(request, this.#knowledge?.contextFor(request.state)), { expandPromptTemplates: false });
      return this.#buffer;
    } finally {
      this.#onTextDelta = undefined;
      this.#prompting = false;
    }
  }

  async abort(): Promise<void> {
    await this.#session.abort();
  }

  async dispose(): Promise<void> {
    this.#unsubscribe();
    await this.#session.dispose();
  }
}
