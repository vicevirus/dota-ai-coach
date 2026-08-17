import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { EventDetector } from "./events/detector.ts";
import { normalizeGameState, type SemanticGameState } from "./state/normalize.ts";
import { RawStateStore } from "./state/raw-store.ts";

const inputPath = process.argv[2];
if (!inputPath) {
  console.error("Usage: node src/replay-capture.ts <capture.ndjson>");
  process.exit(1);
}

const resolvedPath = resolve(inputPath);
const lines = createInterface({
  input: createReadStream(resolvedPath, { encoding: "utf8" }),
  crlfDelay: Infinity,
});
const store = new RawStateStore();
const eventDetector = new EventDetector();

let records = 0;
let semanticRecords = 0;
let firstReceivedAt: string | undefined;
let lastReceivedAt: string | undefined;
let lastSemantic: SemanticGameState | undefined;
let aliveTransitions = 0;
let priorAlive: boolean | undefined;
let maximumMinimapObjects = 0;
const heroes = new Set<string>();
const eventCounts = new Map<string, number>();
const priorityCounts = new Map<string, number>();
const criticalEventSamples: string[] = [];
let detectedEventCount = 0;

for await (const line of lines) {
  if (!line.trim()) continue;
  const record = JSON.parse(line) as { receivedAt?: string; receivedAfterMs?: number; payload?: unknown };
  if (!("payload" in record)) throw new Error(`Record ${records + 1} has no payload`);

  records++;
  firstReceivedAt ??= record.receivedAt;
  lastReceivedAt = record.receivedAt;

  const transition = store.ingest(record.payload);
  const semantic = normalizeGameState(transition.state, transition.version);
  if (!semantic) continue;

  semanticRecords++;
  lastSemantic = semantic;
  heroes.add(semantic.me.hero);
  const events = eventDetector.ingest(semantic, record.receivedAfterMs ?? Date.parse(record.receivedAt ?? ""));
  detectedEventCount += events.length;
  for (const event of events) {
    eventCounts.set(event.kind, (eventCounts.get(event.kind) ?? 0) + 1);
    priorityCounts.set(event.priority, (priorityCounts.get(event.priority) ?? 0) + 1);
    if (event.priority === "P0" && criticalEventSamples.length < 20) {
      criticalEventSamples.push(`${event.stateVersion}: ${event.summary}`);
    }
  }
  maximumMinimapObjects = Math.max(maximumMinimapObjects, semantic.minimapObjectCount);
  if (priorAlive !== undefined && priorAlive !== semantic.me.alive) aliveTransitions++;
  priorAlive = semantic.me.alive;
}

console.log(JSON.stringify({
  capturePath: resolvedPath,
  records,
  validatedVersions: store.version,
  semanticRecords,
  firstReceivedAt,
  lastReceivedAt,
  heroes: [...heroes],
  aliveTransitions,
  maximumMinimapObjects,
  detectedEventCount,
  eventCounts: Object.fromEntries(eventCounts),
  priorityCounts: Object.fromEntries(priorityCounts),
  criticalEventSamples,
  finalState: lastSemantic,
}, null, 2));
