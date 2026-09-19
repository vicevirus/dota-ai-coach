import type { DecisionsResponse } from "@openrouter/sdk/models";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { JevCoachEngine } from "../src/coach/jev-coach.ts";
import { coachDecisionSchema } from "../src/coach/types.ts";
import { EventDetector } from "../src/events/detector.ts";
import type { GameEventKind } from "../src/events/types.ts";
import { normalizeGameState } from "../src/state/normalize.ts";
import { RawStateStore } from "../src/state/raw-store.ts";
import { DotaKnowledgeStore } from "../src/knowledge/store.ts";
import { EnemyTracker } from "../src/state/enemy-tracker.ts";
import { enrichMacroState } from "../src/state/macro-state.ts";
import type { SemanticGameState } from "../src/state/normalize.ts";

const projectRoot = resolve(import.meta.dirname, "..");
const capturePort = 3457;
const netconPort = 2121;
const defaultDotaExe = "C:/Program Files (x86)/Steam/steamapps/common/dota 2 beta/game/bin/win64/dota2.exe";

function argument(name: string): string | undefined {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

const hero = argument("hero") ?? "slark";
const liveSeconds = Number.parseInt(argument("live-seconds") ?? "8", 10);
const keepGame = process.argv.includes("--keep-game");
const benchmarkMacro = process.argv.includes("--benchmark-macro");
const dotaExe = resolve(process.env.DOTA2_EXE ?? defaultDotaExe);
if (!/^[a-z0-9_]+$/.test(hero)) throw new Error(`Invalid hero name: ${hero}`);
if (!Number.isInteger(liveSeconds) || liveSeconds < 2 || liveSeconds > 300) throw new Error(`Invalid --live-seconds: ${liveSeconds}`);
await stat(dotaExe);

function delay(milliseconds: number): Promise<void> {
  const { promise, resolve: resolveDelay } = Promise.withResolvers<void>();
  setTimeout(resolveDelay, milliseconds);
  return promise;
}

async function waitUntil<T>(label: string, operation: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  while (performance.now() < deadline) {
    try {
      const value = await operation();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`${label} timed out${lastError instanceof Error ? `: ${lastError.message}` : ""}`);
}

async function sendNetcon(commands: readonly string[], responseWaitMs = 500): Promise<string> {
  const { promise, resolve: resolveResponse, reject } = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  let settled = false;
  const socket = createConnection({ host: "127.0.0.1", port: netconPort });
  const finish = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolveResponse(Buffer.concat(chunks).toString("utf8"));
  };
  const timer = setTimeout(finish, responseWaitMs);
  socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  socket.once("connect", () => socket.write(commands.map((command) => `${command}\r\n`).join("")));
  socket.once("close", finish);
  socket.once("error", (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(error);
  });
  return await promise;
}

async function captureStatus(): Promise<{
  acceptedPosts: number;
  invalidPosts: number;
  capturePath: string;
}> {
  const response = await fetch(`http://127.0.0.1:${capturePort}/status`, { signal: AbortSignal.timeout(1_000) });
  if (!response.ok) throw new Error(`capture status returned ${response.status}`);
  return await response.json() as { acceptedPosts: number; invalidPosts: number; capturePath: string };
}

interface CaptureRecord {
  receivedAfterMs?: number;
  payload?: unknown;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function latestGsiPayload(captureDirectory: string): Promise<Record<string, unknown> | undefined> {
  const record = object(JSON.parse(await readFile(resolve(captureDirectory, "latest.json"), "utf8")));
  return record ? object(record.payload) : undefined;
}


async function validateCoachDecision(state: SemanticGameState): Promise<{
  action: string;
  model: string;
  latencyMs: number;
  mode: "openrouter" | "deterministic";
}> {
  const knowledge = DotaKnowledgeStore.open();
  const liveOpenRouter = Boolean(process.env.OPENROUTER_API_KEY?.trim());
  const engine = JevCoachEngine.create({
    knowledge,
    ...liveOpenRouter ? {} : {
      runDecisions: async (request) => {
        const answers: DecisionsResponse["answers"] = {};
        for (const [name, question] of Object.entries(request.questions)) {
          if (question.type === "noul") {
            answers[name] = { type: "noul", noul: 0.8 };
            continue;
          }
          if (question.type !== "choice") continue;
          const entries = Object.entries(question.criteria);
          const preferred = name === "action"
            ? entries.find(([, criterion]) => String(criterion).includes("inside allied vision"))
            : name === "fightReadiness"
              ? entries.find(([id]) => id === "conditional")
              : name === "powerState"
                ? entries.find(([id]) => id === "stable")
                : name === "opportunity" || name === "deathCause"
                  ? entries.find(([id]) => id === (name === "opportunity" ? "none" : "unknown"))
                  : entries.find(([id]) => id !== "none");
          const choice = (preferred ?? entries[0])?.[0];
          if (!choice) throw new Error(`JEV smoke question ${name} had no candidate`);
          answers[name] = { type: "choice", choice, confidence: 0.8 };
        }
        return {
          model: "typesafe/jev-1.13-20260917",
          answers,
          usage: { inputTokens: 1_000, outputTokens: 80 },
        };
      },
    },
  });
  try {
    const startedAt = performance.now();
    const inference = await engine.prompt({
      requestId: "automated-gsi:coach",
      state,
      trigger: { priority: "P1", reason: "Automated real-GSI decision check", stateVersion: state.version, events: [] },
    }, () => undefined);
    return {
      action: coachDecisionSchema.parse(JSON.parse(inference.text)).action,
      model: engine.modelLabel,
      latencyMs: Math.round(performance.now() - startedAt),
      mode: liveOpenRouter ? "openrouter" : "deterministic",
    };
  } finally {
    await engine.dispose();
    knowledge.close();
  }
}

interface AutomationChecks {
  records: number;
  semanticFrames: number;
  draftFrames: number;
  liveFrames: number;
  selectedHeroFrames: number;
  blinkFrames: number;
  deathFrames: number;
  respawnFramesAfterDeath: number;
  maximumMinimapObjects: number;
  detectedEventKinds: GameEventKind[];
  coachAction: string;
  coachModel: string;
  coachLatencyMs: number;
  coachMode: "openrouter" | "deterministic";
}

async function validateCapture(path: string): Promise<AutomationChecks> {
  const records = (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CaptureRecord);
  const store = new RawStateStore();
  const detector = new EventDetector();
  const enemyTracker = new EnemyTracker();
  const detectedEventKinds = new Set<GameEventKind>();
  let semanticFrames = 0;
  let draftFrames = 0;
  let liveFrames = 0;
  let selectedHeroFrames = 0;
  let blinkFrames = 0;
  let deathFrames = 0;
  let respawnFramesAfterDeath = 0;
  let maximumMinimapObjects = 0;
  let sawDeath = false;
  let finalState: SemanticGameState | undefined;

  for (const record of records) {
    const payload = object(record.payload);
    if (!payload) continue;
    if (Object.hasOwn(payload, "draft")) draftFrames++;
    const transition = store.ingest(payload);
    const normalized = normalizeGameState(transition.state, transition.version);
    if (!normalized) continue;
    const state = enrichMacroState(enemyTracker.enrich(normalized, record.receivedAfterMs ?? transition.version * 100));
    for (const event of detector.ingest(state, record.receivedAfterMs ?? transition.version * 100)) detectedEventKinds.add(event.kind);
    semanticFrames++;
    finalState = state;
    if (state.map.state === "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS") liveFrames++;
    if (state.me.internalName === `npc_dota_hero_${hero}`) selectedHeroFrames++;
    if (state.me.items.some((item) => item.name === "item_blink")) blinkFrames++;
    if (!state.me.alive) {
      sawDeath = true;
      deathFrames++;
    } else if (sawDeath) {
      respawnFramesAfterDeath++;
    }
    maximumMinimapObjects = Math.max(maximumMinimapObjects, state.minimapObjectCount);
  }

  const numericChecks = {
    records: records.length,
    semanticFrames,
    draftFrames,
    liveFrames,
    selectedHeroFrames,
    blinkFrames,
    deathFrames,
    respawnFramesAfterDeath,
    maximumMinimapObjects,
  };
  for (const [name, value] of Object.entries(numericChecks)) {
    if (value <= 0) throw new Error(`Automated GSI check failed: ${name}=${value}`);
  }
  const requiredEvents = ["ITEM_ADDED", "PLAYER_DIED", "PLAYER_RESPAWNED"] as const satisfies readonly GameEventKind[];
  for (const kind of requiredEvents) {
    if (!detectedEventKinds.has(kind)) throw new Error(`Automated GSI check failed: missing ${kind}`);
  }
  if (!finalState) throw new Error("Automated GSI check failed: no final semantic state");
  const coach = await validateCoachDecision(finalState);
  return {
    ...numericChecks,
    detectedEventKinds: [...detectedEventKinds].sort(),
    coachAction: coach.action,
    coachModel: coach.model,
    coachLatencyMs: coach.latencyMs,
    coachMode: coach.mode,
  };
}

const gsiSource = resolve(projectRoot, "dota/gamestate_integration_ai_coach_capture.cfg");
const gsiTarget = resolve(dirname(dotaExe), "../../dota/cfg/gamestate_integration/gamestate_integration_ai_coach_capture.cfg");
await mkdir(dirname(gsiTarget), { recursive: true });
await copyFile(gsiSource, gsiTarget);

const captureDirectory = resolve(projectRoot, "data/automated-gsi");
await mkdir(captureDirectory, { recursive: true });
const capture = Bun.spawn([process.execPath, "run", "src/capture-server.ts"], {
  cwd: projectRoot,
  env: { ...process.env, GSI_PORT: String(capturePort), GSI_CAPTURE_DIR: captureDirectory },
  stdout: "inherit",
  stderr: "inherit",
});
let dota: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
let ownsDota = false;

try {
  await waitUntil("GSI capture server", async () => {
    const status = await captureStatus();
    return status.capturePath ? status : undefined;
  }, 15_000);

  const existingDota = await sendNetcon(["echo AI_COACH_EXISTING_NETCON"], 300).catch(() => "");
  if (!existingDota.includes("AI_COACH_EXISTING_NETCON")) {
    dota = Bun.spawn([
      dotaExe,
      "-novid",
      "-console",
      "-insecure",
      "-netconport", String(netconPort),
      "-windowed",
      "-w", "1280",
      "-h", "720",
      "-nojoy",
    ], { cwd: dirname(dotaExe), stdout: "ignore", stderr: "ignore" });
    ownsDota = true;
  }

  await waitUntil("Dota netconsole", async () => {
    const marker = `AI_COACH_READY_${Date.now()}`;
    const output = await sendNetcon([`echo ${marker}`], 400);
    return output.includes(marker) ? true : undefined;
  }, 120_000);

  await sendNetcon(["disconnect"], 500);
  await delay(1_000);
  await sendNetcon(["dota_force_gamemode 1", "map dota"], 1_000);
  await waitUntil("Dota hero selection", async () => {
    const output = await sendNetcon(["status"], 500);
    return output.includes("DOTA_GAMERULES_STATE_HERO_SELECTION") ? true : undefined;
  }, 120_000);

  const populateOutput = await sendNetcon(["sv_cheats 1", "jointeam good", "dota_bot_set_difficulty 2", "dota_bot_populate"], 1_500);
  const enemyHero = /PR:SetSelectedHero [5-9]:.*npc_dota_hero_([a-z0-9_]+)/.exec(populateOutput)?.[1];
  if (!enemyHero) throw new Error("Dota bot population did not report a Dire hero");
  await waitUntil("draft GSI", async () => {
    const status = await captureStatus();
    return status.acceptedPosts > 0 ? status : undefined;
  }, 15_000);
  await delay(1_000);
  await sendNetcon([`dota_pick_hero 0 npc_dota_hero_${hero}`], 800);
  await waitUntil("selected hero assets", async () => {
    const output = await sendNetcon(["status"], 500);
    const selectionReady = /DOTA_GAMERULES_STATE_(PRE_GAME|TEAM_SHOWCASE)/.test(output);
    return selectionReady && !output.includes("loading spawngroup") ? true : undefined;
  }, 90_000);

  await sendNetcon(["sv_cheats 1", "dota_dev forcegamestart"], 800);
  await waitUntil("live match", async () => {
    const output = await sendNetcon(["status"], 500);
    return output.includes("DOTA_GAMERULES_STATE_GAME_IN_PROGRESS") ? true : undefined;
  }, 30_000);
  await waitUntil("live GSI hero", async () => {
    const payload = await latestGsiPayload(captureDirectory);
    const map = object(payload?.map);
    const currentHero = object(payload?.hero);
    return map?.game_state === "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"
      && currentHero?.name === `npc_dota_hero_${hero}`
      && typeof currentHero.alive === "boolean"
      && typeof currentHero.max_health === "number"
      ? true
      : undefined;
  }, 60_000);
  await sendNetcon(["dota_dev hero_level 10", "dota_create_item item_blink", "dota_dev hero_refresh", "+forward"], 600);
  await delay(6_000);
  await sendNetcon(["-forward", "+moveright"], 400);
  await delay(6_000);
  await sendNetcon(["-moveright", "+back"], 400);
  await delay(6_000);
  await sendNetcon(["-back"], 400);
  await delay(liveSeconds * 1_000);
  await sendNetcon([`dota_kill_unit_by_name npc_dota_hero_${enemyHero}`], 500);
  await delay(2_000);

  await sendNetcon([`dota_kill_unit_by_name npc_dota_hero_${hero}`], 500);
  await delay(2_000);
  await sendNetcon(["dota_dev hero_respawn"], 500);
  await delay(2_000);

  const status = await captureStatus();
  if (status.invalidPosts !== 0) throw new Error(`Capture server rejected ${status.invalidPosts} GSI payloads`);
  capture.kill("SIGTERM");
  await Promise.race([capture.exited, delay(5_000)]);
  const checks = await validateCapture(status.capturePath);
  console.log("AUTOMATED_GSI_VALID", JSON.stringify({ hero, capturePath: status.capturePath, ...checks }));
  if (benchmarkMacro) {
    if (!process.env.OPENROUTER_API_KEY?.trim()) throw new Error("--benchmark-macro requires OPENROUTER_API_KEY");
    const benchmark = Bun.spawn([
      process.execPath,
      "run",
      "scripts/benchmark-jev-scenarios.ts",
      `--capture=${status.capturePath}`,
    ], {
      cwd: projectRoot,
      env: process.env,
      stdout: "inherit",
      stderr: "inherit",
    });
    const benchmarkExit = await benchmark.exited;
    if (benchmarkExit !== 0) throw new Error(`Automated 40-scenario JEV benchmark failed with exit ${benchmarkExit}`);
  }
} finally {
  if (capture.exitCode === null) capture.kill("SIGTERM");
  if (ownsDota && !keepGame) {
    await sendNetcon(["quit"], 200).catch(() => undefined);
    if (dota) await Promise.race([dota.exited, delay(10_000)]);
    if (dota?.exitCode === null) dota.kill("SIGKILL");
  }
}
