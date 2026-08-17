import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { extractCombatTape, writeCombatTape } from "./replay/combat-tape.ts";
import { defaultReplayFixture, ensureReplayFixture } from "./replay/fixture.ts";
import { playCombatTape, type ReplayPerspective } from "./replay/playback.ts";

function argument(name: string): string | undefined {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

const suppliedDemo = argument("demo");
const speed = Number(argument("speed") ?? "0");
const perspective = (argument("perspective") ?? "omniscient") as ReplayPerspective;
if (!(["radiant", "dire", "omniscient"] as string[]).includes(perspective)) {
  throw new Error(`Invalid perspective: ${perspective}`);
}

const sourcePath = suppliedDemo ? resolve(suppliedDemo) : await ensureReplayFixture();
const matchId = suppliedDemo ? sourcePath.split(/[\\/]/).at(-1)?.replace(/\.dem$/, "") ?? "custom" : defaultReplayFixture.matchId;
const outputPath = resolve(`data/replay-tapes/${matchId}.combat.ndjson`);

const parseStartedAt = performance.now();
const tape = await extractCombatTape(sourcePath);
const parseDurationMs = performance.now() - parseStartedAt;
await writeCombatTape(outputPath, tape);

const playedTypeCounts: Record<string, number> = {};
const samples: string[] = [];
const playback = await playCombatTape(tape, (event) => {
  playedTypeCounts[event.type] = (playedTypeCounts[event.type] ?? 0) + 1;
  if ((event.type === "DEATH" || event.type === "PURCHASE" || event.type === "HERO_LEVELUP") && samples.length < 20) {
    samples.push(`${event.timeSeconds.toFixed(1)}s ${event.type} ${event.attacker} -> ${event.target} ${event.inflictor}`);
  }
}, { speed, perspective });

console.log(JSON.stringify({
  sourcePath,
  outputPath,
  fixture: suppliedDemo ? null : {
    matchId: defaultReplayFixture.matchId,
    patch: defaultReplayFixture.patch,
    date: defaultReplayFixture.date,
    mode: defaultReplayFixture.mode,
  },
  parseDurationMs: Math.round(parseDurationMs),
  extractedEvents: tape.events.length,
  allCombatTypeCounts: tape.typeCounts,
  playback: {
    speed,
    perspective,
    ...playback,
    playedTypeCounts,
    samples,
  },
}, null, 2));
