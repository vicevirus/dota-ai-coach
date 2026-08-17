import type { ServerResponse } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { OmpCoachEngine, type OmpCoachOptions } from "./coach/omp-coach.ts";
import type { CoachInferenceEngine, PublishedCoachDecision, RejectedCoachResponse } from "./coach/types.ts";
import { DraftVisionEngine, type DraftVisionInferenceEngine, type DraftVisionResult } from "./draft/vision.ts";
import { DotaKnowledgeStore } from "./knowledge/store.ts";
import { LiveMatchRuntime } from "./live/match-runtime.ts";
import type { SemanticDraftEntry, SemanticDraftState } from "./state/normalize.ts";

const validThinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const draftVisionBodySchema = z.object({
  imageBase64: z.string().min(1).max(9_000_000),
  mimeType: z.enum(["image/jpeg", "image/png"]),
});


function mergeHeroNames(previous: readonly string[], current: readonly string[]): string[] {
  return [...new Set([...previous, ...current])];
}

function mergeDraftVision(previous: DraftVisionResult | undefined, current: DraftVisionResult): DraftVisionResult {
  if (!previous) return current;
  return {
    isDraftScreen: current.isDraftScreen,
    radiantPicks: mergeHeroNames(previous.radiantPicks, current.radiantPicks),
    direPicks: mergeHeroNames(previous.direPicks, current.direPicks),
    bans: mergeHeroNames(previous.bans, current.bans),
    confidence: current.confidence,
  };
}

function semanticDraftFromVision(result: DraftVisionResult): SemanticDraftState {
  const entries = (team: 2 | 3, heroes: readonly string[], type: "pick" | "ban"): SemanticDraftEntry[] =>
    heroes.map((hero, order) => ({ type, team, order, hero }));
  return {
    picks: [...entries(2, result.radiantPicks, "pick"), ...entries(3, result.direPicks, "pick")],
    bans: entries(2, result.bans, "ban"),
  };
}

export interface LiveServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  macroIntervalMs?: number;
  gsiInactivityTimeoutMs?: number;
  model?: string;
  thinkingLevel?: OmpCoachOptions["thinkingLevel"];
  knowledge?: DotaKnowledgeStore;
  coachEngineFactory?: () => Promise<CoachInferenceEngine>;
  draftVisionEngineFactory?: () => Promise<DraftVisionInferenceEngine>;
}

export interface LiveServer {
  app: FastifyInstance;
  runtime: LiveMatchRuntime;
  listen(): Promise<string>;
  close(): Promise<void>;
}

function broadcast(clients: Set<ServerResponse>, type: string, value: unknown): void {
  const frame = `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
  for (const client of clients) {
    if (client.destroyed || client.writableEnded) {
      clients.delete(client);
      continue;
    }
    client.write(frame);
  }
}

function payloadToken(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const auth = Reflect.get(payload, "auth");
  if (!auth || typeof auth !== "object") return undefined;
  const token = Reflect.get(auth, "token");
  return typeof token === "string" ? token : undefined;
}

export function createLiveServer(options: LiveServerOptions = {}): LiveServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3456;
  const authToken = options.authToken ?? "dota-ai-coach-local";
  const gsiInactivityTimeoutMs = options.gsiInactivityTimeoutMs ?? 45_000;
  if (!Number.isFinite(gsiInactivityTimeoutMs) || gsiInactivityTimeoutMs <= 0) throw new RangeError("gsiInactivityTimeoutMs must be positive");
  const knowledge = options.knowledge ?? DotaKnowledgeStore.open();
  const ownsKnowledge = options.knowledge === undefined;
  const app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
  const clients = new Set<ServerResponse>();
  let draftVisionEngine: DraftVisionInferenceEngine | undefined;
  let draftVisionEnginePromise: Promise<DraftVisionInferenceEngine> | undefined;
  let draftVisionBusy = false;
  let draftVisionMatchId: string | undefined;
  let cachedDraftVision: DraftVisionResult | undefined;

  const getDraftVisionEngine = async (): Promise<DraftVisionInferenceEngine> => {
    if (draftVisionEngine) return draftVisionEngine;
    draftVisionEnginePromise ??= options.draftVisionEngineFactory?.() ?? DraftVisionEngine.create({ model: options.model });
    try {
      draftVisionEngine = await draftVisionEnginePromise;
      return draftVisionEngine;
    } catch (error) {
      draftVisionEnginePromise = undefined;
      throw error;
    }
  };

  app.addHook("onSend", async (_request, reply) => {
    reply.header("access-control-allow-origin", "*");
  });

  const onDecision = (decision: PublishedCoachDecision): void => {
    console.log("COACH_DECISION", JSON.stringify({
      ...decision,
      latencyMs: Math.round(decision.completedAtMs - decision.startedAtMs),
      firstTokenLatencyMs: decision.firstTokenLatencyMs === undefined ? undefined : Math.round(decision.firstTokenLatencyMs),
    }));
    broadcast(clients, "decision", decision);
  };
  const onRejected = (response: RejectedCoachResponse): void => {
    console.warn("COACH_RESPONSE_REJECTED", JSON.stringify(response));
    broadcast(clients, "rejected", response);
  };

  const runtime = new LiveMatchRuntime({
    engineFactory: options.coachEngineFactory ?? (() => OmpCoachEngine.create({ model: options.model, thinkingLevel: options.thinkingLevel, knowledge })),
    macroIntervalMs: options.macroIntervalMs,
    onDecision,
    onRejected,
    onPlanInvalidated: (reason) => {
      console.log("COACH_PLAN_INVALIDATED", JSON.stringify({ reason }));
      broadcast(clients, "plan_invalidated", { reason });
    },
    onTextDelta: (requestId, delta) => broadcast(clients, "text_delta", { requestId, delta }),
  });
  const inactivityTimer = setInterval(() => {
    if (!runtime.expireIfInactive(performance.now(), gsiInactivityTimeoutMs)) return;
    console.log("GSI_DISCONNECTED", { timeoutMs: gsiInactivityTimeoutMs });
    broadcast(clients, "status", runtime.status);
  }, Math.min(5_000, gsiInactivityTimeoutMs));
  inactivityTimer.unref?.();

  app.get("/health", async () => ({ ready: true }));
  app.get("/status", async () => runtime.status);
  app.get("/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    reply.raw.write(`event: status\ndata: ${JSON.stringify(runtime.status)}\n\n`);
    clients.add(reply.raw);
    request.raw.once("close", () => clients.delete(reply.raw));
  });


  app.post("/draft/vision", async (request, reply) => {
    const status = runtime.status;
    if (status.draftSource === "gsi") return { ok: true, accepted: false, reason: "gsi_draft_available" };
    if (draftVisionBusy) return reply.code(429).send({ ok: false, error: "Draft vision is busy" });
    if (!status.gsiConnected || status.gameState !== "DOTA_GAMERULES_STATE_HERO_SELECTION") {
      return reply.code(409).send({ ok: false, error: "Hero selection is not active" });
    }
    const parsed = draftVisionBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "Invalid draft screenshot" });

    draftVisionBusy = true;
    try {
      const selectionId = status.matchId ?? "local-selection";
      if (selectionId !== draftVisionMatchId) {
        draftVisionMatchId = selectionId;
        cachedDraftVision = undefined;
      }
      const engine = await getDraftVisionEngine();
      const localTeam = status.localTeam === 2 || status.localTeam === 3 ? status.localTeam : undefined;
      const inference = await engine.extract(parsed.data.imageBase64, parsed.data.mimeType, localTeam);
      const extracted = inference.result;
      if (!extracted.isDraftScreen || extracted.confidence < 0.8) {
        console.log("DRAFT_VISION", JSON.stringify({ model: engine.modelLabel, changed: false, usage: inference.usage, ...extracted }));
        return { ok: true, accepted: false, confidence: extracted.confidence };
      }
      const merged = mergeDraftVision(cachedDraftVision, extracted);
      const priorFacts = cachedDraftVision ? [cachedDraftVision.radiantPicks, cachedDraftVision.direPicks, cachedDraftVision.bans] : [];
      const mergedFacts = [merged.radiantPicks, merged.direPicks, merged.bans];
      const changed = JSON.stringify(mergedFacts) !== JSON.stringify(priorFacts);
      const hasFacts = mergedFacts.some((heroes) => heroes.length > 0);
      cachedDraftVision = merged;
      if (changed && hasFacts) {
        runtime.ingestDraftVision(semanticDraftFromVision(merged));
        broadcast(clients, "status", runtime.status);
      }
      console.log("DRAFT_VISION", JSON.stringify({ model: engine.modelLabel, changed, usage: inference.usage, ...merged }));
      return { ok: true, accepted: hasFacts, changed, draft: merged };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn("DRAFT_VISION_FAILED", detail);
      return reply.code(500).send({ ok: false, error: detail });
    } finally {
      draftVisionBusy = false;
    }
  });

  app.post("/coach/request", async (request, reply) => {
    const body = request.body;
    const reason = body && typeof body === "object" && typeof Reflect.get(body, "reason") === "string"
      ? String(Reflect.get(body, "reason"))
      : undefined;
    if (!runtime.requestManual(reason)) return reply.code(409).send({ ok: false, error: "No active match session" });
    return { ok: true };
  });

  app.post("/gsi", async (request, reply) => {
    if (payloadToken(request.body) !== authToken) return reply.code(403).send({ ok: false, error: "Invalid GSI auth token" });
    try {
      const result = runtime.ingest(request.body);
      if (runtime.status.gameState !== "DOTA_GAMERULES_STATE_HERO_SELECTION") {
        draftVisionMatchId = undefined;
        cachedDraftVision = undefined;
      }
      return {
        ok: true,
        stateVersion: result.stateVersion,
        semantic: result.semantic,
        matchActive: result.matchActive,
        events: result.detectedEvents.map((event) => ({ kind: event.kind, priority: event.priority })),
      };
    } catch (error) {
      request.log.warn(error);
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  return {
    app,
    runtime,
    listen: () => app.listen({ host, port }),
    close: async () => {
      for (const client of clients) client.end();
      clients.clear();
      clearInterval(inactivityTimer);
      await runtime.dispose();
      const engine = draftVisionEngine ?? await draftVisionEnginePromise?.catch(() => undefined);
      await engine?.dispose();
      if (ownsKnowledge) knowledge.close();
      await app.close();
    },
  };
}

function configuredThinkingLevel(): OmpCoachOptions["thinkingLevel"] {
  const value = process.env.COACH_THINKING ?? "low";
  if (!validThinkingLevels.has(value)) throw new Error(`Invalid COACH_THINKING: ${value}`);
  return value as OmpCoachOptions["thinkingLevel"];
}

if (import.meta.main) {
  const host = process.env.GSI_HOST ?? "127.0.0.1";
  const port = Number.parseInt(process.env.GSI_PORT ?? "3456", 10);
  const macroIntervalMs = Number.parseInt(process.env.COACH_MACRO_INTERVAL_MS ?? "15000", 10);
  const gsiInactivityTimeoutMs = Number.parseInt(process.env.GSI_INACTIVITY_TIMEOUT_MS ?? "45000", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid GSI_PORT: ${process.env.GSI_PORT}`);
  if (!Number.isInteger(macroIntervalMs) || macroIntervalMs < 250) throw new Error(`Invalid COACH_MACRO_INTERVAL_MS: ${process.env.COACH_MACRO_INTERVAL_MS}`);
  if (!Number.isInteger(gsiInactivityTimeoutMs) || gsiInactivityTimeoutMs < 1_000) throw new Error(`Invalid GSI_INACTIVITY_TIMEOUT_MS: ${process.env.GSI_INACTIVITY_TIMEOUT_MS}`);

  const server = createLiveServer({
    host,
    port,
    authToken: process.env.GSI_AUTH_TOKEN,
    macroIntervalMs,
    model: process.env.COACH_MODEL,
    thinkingLevel: configuredThinkingLevel(),
    gsiInactivityTimeoutMs,
  });
  const address = await server.listen();
  console.log("DOTA_COACH_READY", { address, status: `${address}/status`, events: `${address}/events`, model: process.env.COACH_MODEL ?? "OMP default authenticated model" });

  const shutdown = async (signal: string): Promise<void> => {
    console.log("DOTA_COACH_STOPPING", { signal });
    await server.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}
