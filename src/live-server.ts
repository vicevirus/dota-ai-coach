import type { ServerResponse } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { JevCoachEngine } from "./coach/jev-coach.ts";
import type { CoachInferenceEngine, PublishedCoachDecision, RejectedCoachResponse } from "./coach/types.ts";
import { DotaKnowledgeStore } from "./knowledge/store.ts";
import { LiveMatchRuntime } from "./live/match-runtime.ts";


export interface LiveServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  macroIntervalMs?: number;
  gsiInactivityTimeoutMs?: number;
  knowledge?: DotaKnowledgeStore;
  coachEngineFactory?: () => Promise<CoachInferenceEngine>;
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
    engineFactory: options.coachEngineFactory ?? (async () => JevCoachEngine.create({ knowledge })),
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
      if (ownsKnowledge) knowledge.close();
      await app.close();
    },
  };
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
    gsiInactivityTimeoutMs,
  });
  const address = await server.listen();
  console.log("DOTA_COACH_READY", { address, status: `${address}/status`, events: `${address}/events`, model: "openrouter/typesafe/jev-1.13" });

  const shutdown = async (signal: string): Promise<void> => {
    console.log("DOTA_COACH_STOPPING", { signal });
    await server.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}
