import assert from "node:assert/strict";
import test from "node:test";
import type { CombatTape, CombatTapeEvent } from "../src/replay/combat-tape.ts";
import { playCombatTape } from "../src/replay/playback.ts";

function event(sequence: number, timeSeconds: number, visibleRadiant: boolean): CombatTapeEvent {
  return {
    sequence,
    tick: sequence * 30,
    timeSeconds,
    type: "DAMAGE",
    attacker: "npc_dota_hero_axe",
    target: "npc_dota_hero_meepo",
    inflictor: "axe_counter_helix",
    attackerHero: true,
    targetHero: true,
    visibleRadiant,
    visibleDire: true,
  };
}

const tape: CombatTape = {
  sourcePath: "fixture.dem",
  parser: "@deademx/dota2",
  parserVersion: "3.4.1",
  events: [event(1, 10, true), event(2, 11, false), event(3, 12, true)],
  typeCounts: { DAMAGE: 3 },
};

test("replay playback preserves order and enforces team visibility", async () => {
  const seen: number[] = [];
  const result = await playCombatTape(tape, (combatEvent) => {
    seen.push(combatEvent.sequence);
  }, { speed: 0, perspective: "radiant" });

  assert.deepEqual(seen, [1, 3]);
  assert.deepEqual(result, { played: 2, hidden: 1, durationSeconds: 2 });
});

test("replay playback rejects invalid speed", async () => {
  await assert.rejects(playCombatTape(tape, () => {}, { speed: -1 }), /Replay speed/);
});
