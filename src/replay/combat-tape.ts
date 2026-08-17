import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import {
  InterceptorStage,
  MessagePacketType,
  Parser,
  ParserConfiguration,
  StringTableType,
} from "@deademx/dota2";

export interface CombatTapeEvent {
  sequence: number;
  tick: number;
  timeSeconds: number;
  type: string;
  attacker: string;
  target: string;
  inflictor: string;
  value?: number;
  health?: number;
  stunDuration?: number;
  modifierDuration?: number;
  locationX?: number;
  locationY?: number;
  attackerTeam?: number;
  targetTeam?: number;
  attackerHero: boolean;
  targetHero: boolean;
  visibleRadiant: boolean;
  visibleDire: boolean;
}

export interface CombatTape {
  sourcePath: string;
  parser: "@deademx/dota2";
  parserVersion: "3.4.1";
  events: CombatTapeEvent[];
  typeCounts: Record<string, number>;
}

const alwaysIncludedTypes: Readonly<Record<string, true>> = {
  ABILITY: true,
  ITEM: true,
  GAME_STATE: true,
  PURCHASE: true,
  BUYBACK: true,
  TEAM_BUILDING_KILL: true,
  FIRST_BLOOD: true,
  PICKUP_RUNE: true,
  HERO_SAVED: true,
  HERO_LEVELUP: true,
  INTERRUPT_CHANNEL: true,
  AEGIS_TAKEN: true,
  UNIT_TELEPORTED: true,
  NEUTRAL_ITEM_EARNED: true,
};

function cleanTypeLabel(label: string): string {
  return label.replace("DOTA_COMBATLOG_", "");
}

export async function extractCombatTape(sourcePath: string): Promise<CombatTape> {
  const parser = new Parser(new ParserConfiguration({
    messagePacketTypes: [MessagePacketType.DOTA_UM_COMBAT_LOG_DATA_HLTV],
  }));
  const events: CombatTapeEvent[] = [];
  const typeCounts: Record<string, number> = {};
  let typeLabels: Record<number, string> | undefined;

  parser.registerPostInterceptor(InterceptorStage.MESSAGE_PACKET, (demoPacket, messagePacket) => {
    if (messagePacket.type !== MessagePacketType.DOTA_UM_COMBAT_LOG_DATA_HLTV) return;
    const entry = messagePacket.data;
    typeLabels ??= Object.fromEntries(
      Object.entries(entry.$type.root.lookupEnum("DOTA_COMBATLOG_TYPES").valuesById)
        .map(([id, label]) => [Number(id), cleanTypeLabel(String(label))]),
    );

    const type = typeLabels[entry.type] ?? `TYPE_${entry.type}`;
    typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    const included = type === "DEATH" ? entry.isTargetHero : entry.isAttackerHero || entry.isTargetHero || alwaysIncludedTypes[type];
    if (!included) return;

    const names = parser.getDemo().stringTableContainer.getByType(StringTableType.COMBAT_LOG_NAMES);
    const resolveName = (id: number | undefined): string => names?.getEntryById(id ?? 0)?.key ?? `#${id ?? 0}`;
    events.push({
      sequence: events.length + 1,
      tick: demoPacket.tick,
      timeSeconds: entry.timestamp ?? 0,
      type,
      attacker: resolveName(entry.attackerName),
      target: resolveName(entry.targetName),
      inflictor: resolveName(entry.inflictorName),
      value: entry.value,
      health: entry.health,
      stunDuration: entry.stunDuration,
      modifierDuration: entry.modifierDuration,
      locationX: entry.locationX,
      locationY: entry.locationY,
      attackerTeam: entry.attackerTeam,
      targetTeam: entry.targetTeam,
      attackerHero: entry.isAttackerHero ?? false,
      targetHero: entry.isTargetHero ?? false,
      visibleRadiant: entry.isVisibleRadiant ?? false,
      visibleDire: entry.isVisibleDire ?? false,
    });
  });

  try {
    await parser.parse(createReadStream(sourcePath));
  } finally {
    await parser.dispose();
  }

  return {
    sourcePath,
    parser: "@deademx/dota2",
    parserVersion: "3.4.1",
    events,
    typeCounts,
  };
}

export async function writeCombatTape(path: string, tape: CombatTape): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const stream = createWriteStream(path, { flags: "w", encoding: "utf8" });
  stream.write(`${JSON.stringify({
    kind: "metadata",
    sourcePath: tape.sourcePath,
    parser: tape.parser,
    parserVersion: tape.parserVersion,
    eventCount: tape.events.length,
    typeCounts: tape.typeCounts,
  })}\n`);

  for (const event of tape.events) {
    if (!stream.write(`${JSON.stringify({ kind: "event", ...event })}\n`)) {
      await once(stream, "drain");
    }
  }
  stream.end();
  await finished(stream);
}
