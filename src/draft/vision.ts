import type { ImageContent } from "@oh-my-pi/pi-ai";
import { parseConfiguredThinkingLevel, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/thinking";
import { z } from "zod";
import { createRestrictedOmpSession, sessionInferenceUsage } from "../coach/omp-session.ts";
import type { CoachInferenceUsage } from "../coach/types.ts";

const heroNamesSchema = z.array(z.string().min(1).max(40)).max(20);
const draftVisionResultSchema = z.object({
  isDraftScreen: z.boolean(),
  radiantPicks: heroNamesSchema,
  direPicks: heroNamesSchema,
  bans: heroNamesSchema,
  confidence: z.number().min(0).max(1),
});

export type DraftVisionResult = z.infer<typeof draftVisionResultSchema>;

export interface DraftVisionInferenceResult {
  result: DraftVisionResult;
  usage: CoachInferenceUsage;
}

export interface DraftVisionInferenceEngine {
  readonly modelLabel: string;
  extract(imageBase64: string, mimeType: "image/jpeg" | "image/png", localTeam: 2 | 3 | undefined): Promise<DraftVisionInferenceResult>;
  dispose(): Promise<void>;
}

export interface DraftVisionOptions {
  model?: string;
  thinkingLevel?: ConfiguredThinkingLevel;
}

const systemPrompt = `You extract only visible Dota 2 hero-selection facts from a screenshot.
Return exactly one JSON object and no markdown:
{"isDraftScreen":true|false,"radiantPicks":["hero name"],"direPicks":["hero name"],"bans":["hero name"],"confidence":0.0-1.0}
List only confirmed locked-in picks and clearly marked bans. Do not treat a hovered, highlighted, suggested, or preselected hero as picked. Use canonical English Dota hero names. Never infer heroes that are not visibly identifiable. Use empty arrays when uncertain. If this is not the hero-selection screen, set isDraftScreen false and return empty arrays.`;

function cleanHeroName(value: string): string {
  return value.trim().toLowerCase().replaceAll("_", " ").replace(/\s+/g, " ");
}

function uniqueHeroNames(values: readonly string[]): string[] {
  return [...new Set(values.map(cleanHeroName).filter(Boolean))];
}

function parseResult(raw: string): DraftVisionResult {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace < firstBrace) throw new Error("Draft vision response did not contain JSON");
  const parsed = draftVisionResultSchema.parse(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
  return {
    ...parsed,
    radiantPicks: uniqueHeroNames(parsed.radiantPicks).slice(0, 5),
    direPicks: uniqueHeroNames(parsed.direPicks).slice(0, 5),
    bans: uniqueHeroNames(parsed.bans),
  };
}

export class DraftVisionEngine implements DraftVisionInferenceEngine {
  readonly #session;
  #running = false;
  #requiresReset = false;

  readonly modelLabel: string;

  private constructor(session: Awaited<ReturnType<typeof createRestrictedOmpSession>>["session"], modelLabel: string) {
    this.#session = session;
    this.modelLabel = modelLabel;
  }

  static async create(options: DraftVisionOptions = {}): Promise<DraftVisionEngine> {
    const { session, modelLabel } = await createRestrictedOmpSession({
      model: options.model,
      systemPrompt,
      thinkingLevel: options.thinkingLevel ?? parseConfiguredThinkingLevel("off"),
    });
    return new DraftVisionEngine(session, modelLabel);
  }

  async extract(imageBase64: string, mimeType: "image/jpeg" | "image/png", localTeam: 2 | 3 | undefined): Promise<DraftVisionInferenceResult> {
    if (this.#running) throw new Error("Draft vision extraction is already running");
    if (imageBase64.length === 0) throw new Error("Draft screenshot is empty");
    if (this.#requiresReset) {
      const recovered = await this.#resetContext();
      if (recovered) this.#requiresReset = false;
      throw new Error(recovered ? "Draft vision context reset recovered; retry capture" : "Draft vision context requires reset");
    }
    this.#running = true;
    let buffer = "";
    const unsubscribe = this.#session.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") buffer += event.assistantMessageEvent.delta;
    });
    const image: ImageContent = { type: "image", data: imageBase64, mimeType };
    let inference: DraftVisionInferenceResult | undefined;
    let failure: unknown;
    let failed = false;
    try {
      const team = localTeam === 2 ? "Radiant" : localTeam === 3 ? "Dire" : "unknown";
      await this.#session.prompt(`The local player is on ${team}. Extract the currently visible locked picks and bans.`, {
        images: [image],
        expandPromptTemplates: false,
      });
      inference = { result: parseResult(buffer), usage: sessionInferenceUsage(this.#session) };
    } catch (error) {
      failed = true;
      failure = error;
    }
    unsubscribe();
    this.#running = false;
    const reset = await this.#resetContext();
    if (!reset) this.#requiresReset = true;
    if (failed) throw failure;
    return inference!;
  }

  async #resetContext(): Promise<boolean> {
    try {
      return await this.#session.resetSessionContext() !== undefined;
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    await this.#session.dispose();
  }
}
