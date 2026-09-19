import {
  abilitySchema,
  heroSchema,
  itemSchema,
  playerSchema,
  roshanSchema,
  type GsiAbility,
  type GsiEvent,
  type GsiDraft,
  type GsiDraftTeam,
  type GsiItem,
  type GsiMinimapObject,
} from "../gsi/schemas.ts";
import type { RawGameState } from "./raw-store.ts";
import { locateMapLane, summarizeLaneSafety, type LaneSafetyState, type MapLane, type StrategicRegion } from "./spatial.ts";


export interface SemanticAbilityState {
  slot: string;
  name: string;
  level: number;
  canCast: boolean;
  passive: boolean;
  cooldownSeconds: number;
  maxCooldownSeconds?: number;
  charges?: number;
  maxCharges?: number;
  ultimate: boolean;
}
export interface SemanticPermanentBuff {
  name: string;
  stacks?: number;
}


export interface SemanticItemState {
  ownerPath: string;
  slot: string;
  name: string;
  canCast?: boolean;
  cooldownSeconds?: number;
  charges?: number;
  maxCooldownSeconds?: number;
  passive?: boolean;
}

export interface VisibleMinimapHero {
  name: string;
  team?: number;
  x?: number;
  y?: number;
  internalName?: string;
  lane?: MapLane;
}

export interface KnownEnemyHero {
  name: string;
  internalName: string;
  team?: number;
  visible: boolean;
  lifeState: "alive" | "dead" | "unknown";
  lifeStateConfidence?: "confirmed" | "inferred";
  playerId?: number;
  deathClockTime?: number;
  deathSecondsAgo?: number;
  confirmedDeadUntilClockTime?: number;
  lastSeenClockTime?: number;
  missingSeconds?: number;
  lastPosition?: { x: number; y: number };
  previousPosition?: { x: number; y: number };
  movementDirection?: "north" | "south" | "east" | "west" | "stationary" | "unknown";
  lastRegion?: StrategicRegion;
  lastLane?: MapLane;
}

export interface MacroHeroPresence {
  hero: string;
  relation: "self" | "ally" | "enemy";
  region: StrategicRegion;
  lane: MapLane | "between_lanes" | "unknown";
  visibility: "visible" | "missing" | "dead";
  missingSeconds?: number;
  movementDirection?: KnownEnemyHero["movementDirection"];
}

export interface MacroLaneOccupancy {
  lane: MapLane;
  allies: string[];
  visibleEnemies: string[];
  missingEnemies: string[];
}

export interface MacroMatchState {
  phase: "opening" | "early" | "mid" | "late" | "unknown";
  playerRegion: StrategicRegion;
  presences: MacroHeroPresence[];
  lanes: MacroLaneOccupancy[];
  alliedShape: string;
  enemyShape: string;
  uncertainty: string[];
  observedFacts: string[];
}

export interface SemanticStructureState {
  name: string;
  team: number;
  lane?: MapLane;
  position: { x: number; y: number };
}

export interface RecentEnemyDeath {
  id: string;
  playerId: number;
  hero?: string;
  deathClockTime?: number;
  secondsAgo: number;
  confirmedDead: boolean;
  association: "identified" | "unknown";
}

export interface SemanticDraftEntry {
  type: "pick" | "ban";
  team: 2 | 3;
  order: number;
  hero: string;
  internalName?: string;
  heroId?: number;
}

export interface SemanticDraftState {
  activeTeam?: number;
  isPick?: boolean;
  remainingSeconds?: number;
  radiantBonusSeconds?: number;
  direBonusSeconds?: number;
  homeTeam?: 2 | 3;
  picks: SemanticDraftEntry[];
  bans: SemanticDraftEntry[];
}

export interface SemanticGameState {
  version: number;
  map: {
    name?: string;
    matchId?: string;
    gameTime?: number;
    clockTime?: number;
    state?: string;
    paused: boolean;
    isDaytime?: boolean;
    radiantScore?: number;
    direScore?: number;
  };
  me: {
    hero: string;
    internalName: string;
    team?: number;
    teamSlot?: number;
    facet?: number;
    level: number;
    alive: boolean;
    respawnSeconds: number;
    hp: number;
    maxHp: number;
    hpPct: number;
    mana: number;
    maxMana: number;
    manaPct: number;
    position?: { x: number; y: number };
    lane?: MapLane;
    statuses: string[];
    xp?: number;
    buybackCost?: number;
    buybackCooldownSeconds?: number;
    hasAghanimScepter?: boolean;
    hasAghanimShard?: boolean;
    permanentBuffs: SemanticPermanentBuff[];
    gold?: number;
    netWorth?: number;
    kills?: number;
    deaths?: number;
    assists?: number;
    lastHits?: number;
    denies?: number;
    killStreak?: number;
    gpm?: number;
    xpm?: number;
    heroDamage?: number;
    abilities: SemanticAbilityState[];
    items: SemanticItemState[];
  };
  objectives?: {
    roshan: {
      position?: { x: number; y: number };
      alive?: boolean;
      healthPct?: number;
      spawnPhase?: number;
      phaseTimeRemaining?: number;
      state?: string;
      stateEndSeconds?: number;
    };
  };
  structures?: {
    alliedTowers: SemanticStructureState[];
    enemyTowers: SemanticStructureState[];
  };
  visibleMinimapHeroes: VisibleMinimapHero[];
  knownEnemies: KnownEnemyHero[];
  recentEnemyDeaths: RecentEnemyDeath[];
  laneSafety: LaneSafetyState;
  macro?: MacroMatchState;
  minimapObjectCount: number;
  sourceEvents: GsiEvent[];
  draft?: SemanticDraftState;
}

const statusFields = [
  "silenced",
  "stunned",
  "disarmed",
  "magicimmune",
  "hexed",
  "muted",
  "break",
  "smoked",
  "has_debuff",
] as const;

function percentage(current: number | undefined, maximum: number | undefined, supplied: number | undefined): number {
  if (supplied !== undefined) return Math.min(100, Math.max(0, supplied));
  if (current === undefined || maximum === undefined || maximum <= 0) return 0;
  return Math.min(100, Math.max(0, current / maximum * 100));
}

function displayName(internalName: string): string {
  return internalName.replace(/^npc_dota_hero_/, "").replaceAll("_", " ");
}

function teamNumber(teamName: string | undefined): number | undefined {
  if (teamName === "radiant") return 2;
  if (teamName === "dire") return 3;
  return undefined;
}

function normalizeAbilities(input: Record<string, unknown> | undefined): SemanticAbilityState[] {
  if (!input) return [];

  const result: SemanticAbilityState[] = [];
  for (const [slot, value] of Object.entries(input)) {
    const parsed = abilitySchema.safeParse(value);
    if (!parsed.success) continue;
    const ability: GsiAbility = parsed.data;
    result.push({
      slot,
      name: ability.name,
      level: ability.level ?? 0,
      canCast: ability.can_cast ?? false,
      passive: ability.passive ?? false,
      cooldownSeconds: ability.cooldown ?? 0,
      maxCooldownSeconds: ability.max_cooldown,
      charges: ability.charges,
      maxCharges: ability.max_charges,
      ultimate: ability.ultimate ?? false,
    });
  }
  return result;
}

function normalizeItems(input: Record<string, unknown> | undefined): SemanticItemState[] {
  if (!input) return [];
  const result: SemanticItemState[] = [];

  function visit(record: Record<string, unknown>, ownerPath: string): void {
    for (const [slot, value] of Object.entries(record)) {
      const parsed = itemSchema.safeParse(value);
      if (parsed.success) {
        const item: GsiItem = parsed.data;
        if (item.name !== "empty") {
          result.push({
            ownerPath,
            slot,
            name: item.name,
            canCast: item.can_cast,
            cooldownSeconds: item.cooldown,
            maxCooldownSeconds: item.max_cooldown,
            passive: item.passive,
            charges: item.charges ?? item.item_charges ?? item.ability_charges,
          });
        }
        continue;
      }

      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        visit(value as Record<string, unknown>, ownerPath === "local" ? slot : `${ownerPath}.${slot}`);
      }
    }
  }

  visit(input, "local");
  return result;
}

function normalizePermanentBuffs(input: Record<string, unknown> | undefined): SemanticPermanentBuff[] {
  if (!input) return [];
  return Object.entries(input).map(([name, value]) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { name };
    const stacks = (value as Record<string, unknown>).stack_count;
    return { name, ...(typeof stacks === "number" && Number.isFinite(stacks) ? { stacks } : {}) };
  });
}

function normalizeVisibleHeroes(input: Record<string, GsiMinimapObject> | undefined): VisibleMinimapHero[] {
  if (!input) return [];
  const heroes: VisibleMinimapHero[] = [];
  for (const value of Object.values(input)) {
    if (!value.name?.startsWith("npc_dota_hero_")) continue;
    if (value.name === "npc_dota_hero_target_dummy") continue;
    const position = value.xpos !== undefined && value.ypos !== undefined
      ? { x: value.xpos, y: value.ypos }
      : undefined;
    heroes.push({
      name: displayName(value.name),
      internalName: value.name,
      team: value.team,
      x: position?.x,
      y: position?.y,
      lane: position ? locateMapLane(position).lane : undefined,
    });
  }
  return heroes;
}

function normalizeTowers(
  input: Record<string, GsiMinimapObject> | undefined,
  localTeam: number | undefined,
): NonNullable<SemanticGameState["structures"]> {
  const alliedTowers: SemanticStructureState[] = [];
  const enemyTowers: SemanticStructureState[] = [];
  if (!input || localTeam === undefined) return { alliedTowers, enemyTowers };
  for (const [key, value] of Object.entries(input)) {
    if (!value.image?.startsWith("minimap_tower") || value.team === undefined || value.xpos === undefined || value.ypos === undefined) continue;
    const position = { x: value.xpos, y: value.ypos };
    const tower: SemanticStructureState = {
      name: value.unitname ?? key,
      team: value.team,
      lane: locateMapLane(position).lane,
      position,
    };
    (value.team === localTeam ? alliedTowers : enemyTowers).push(tower);
  }
  return { alliedTowers, enemyTowers };
}

function draftEntries(team: 2 | 3, input: GsiDraftTeam | undefined): SemanticDraftEntry[] {
  if (!input) return [];
  const partial = new Map<string, { type: "pick" | "ban"; order: number; internalName?: string; heroId?: number }>();
  for (const [key, value] of Object.entries(input)) {
    const match = /^(pick|ban)(\d+)_(class|id)$/.exec(key);
    if (!match) continue;
    const type = match[1] as "pick" | "ban";
    const order = Number.parseInt(match[2]!, 10);
    const field = match[3]!;
    const entryKey = `${type}:${order}`;
    const entry = partial.get(entryKey) ?? { type, order };
    if (field === "class" && typeof value === "string" && value.length > 0) entry.internalName = value;
    if (field === "id" && typeof value === "number") entry.heroId = value;
    partial.set(entryKey, entry);
  }

  return [...partial.values()]
    .filter((entry) => entry.internalName || entry.heroId !== undefined)
    .map((entry) => ({
      ...entry,
      team,
      hero: entry.internalName ? displayName(entry.internalName) : `hero ${entry.heroId}`,
    }))
    .sort((left, right) => left.order - right.order);
}

function normalizeDraft(input: GsiDraft | undefined): SemanticDraftState | undefined {
  if (!input || Object.keys(input).length === 0) return undefined;
  const entries = [...draftEntries(2, input.team2), ...draftEntries(3, input.team3)];
  const hasDraftSignal = entries.length > 0 || input.activeteam !== undefined || input.pick !== undefined;
  if (!hasDraftSignal) return undefined;
  return {
    activeTeam: input.activeteam,
    isPick: input.pick,
    remainingSeconds: input.activeteam_time_remaining,
    radiantBonusSeconds: input.radiant_bonus_time,
    direBonusSeconds: input.dire_bonus_time,
    homeTeam: input.team2?.home_team ? 2 : input.team3?.home_team ? 3 : undefined,
    picks: entries.filter((entry) => entry.type === "pick"),
    bans: entries.filter((entry) => entry.type === "ban"),
  };
}

export function normalizeGameState(
  raw: Readonly<RawGameState>,
  version: number,
  draftOverride?: SemanticDraftState,
): SemanticGameState | undefined {
  const playerResult = playerSchema.safeParse(raw.player);
  const player = playerResult.success ? playerResult.data : undefined;
  const nativeDraft = normalizeDraft(raw.draft);
  const draft = nativeDraft ?? draftOverride;
  const inHeroSelection = raw.map?.game_state === "DOTA_GAMERULES_STATE_HERO_SELECTION";
  const parsedHero = heroSchema.safeParse(raw.hero);
  const hero = parsedHero.success ? parsedHero.data : undefined;
  const internalName = hero?.name;
  if ((!internalName || hero.alive === undefined) && (!inHeroSelection || !draft)) return undefined;
  const minimap = raw.minimap;
  const heroPosition = hero?.xpos !== undefined && hero.ypos !== undefined ? { x: hero.xpos, y: hero.ypos } : undefined;
  const localTeam = teamNumber(player?.team_name);
  const roshanResult = roshanSchema.safeParse(raw.roshan);
  const roshan = roshanResult.success ? roshanResult.data : undefined;

  return {
    version,
    map: {
      name: raw.map?.name,
      matchId: raw.map?.matchid,
      gameTime: raw.map?.game_time,
      clockTime: raw.map?.clock_time,
      state: raw.map?.game_state,
      paused: raw.map?.paused ?? false,
      isDaytime: raw.map?.daytime,
      radiantScore: raw.map?.radiant_score,
      direScore: raw.map?.dire_score,
    },
    me: {
      hero: internalName ? displayName(internalName) : "unselected",
      internalName: internalName ?? "",
      team: localTeam,
      teamSlot: player?.team_slot,
      facet: hero?.facet,
      xp: hero?.xp,
      level: hero?.level ?? 0,
      alive: hero?.alive ?? false,
      respawnSeconds: hero?.respawn_seconds ?? 0,
      hp: hero?.health ?? 0,
      maxHp: hero?.max_health ?? 0,
      hpPct: percentage(hero?.health, hero?.max_health, hero?.health_percent),
      mana: hero?.mana ?? 0,
      maxMana: hero?.max_mana ?? 0,
      manaPct: percentage(hero?.mana, hero?.max_mana, hero?.mana_percent),
      position: heroPosition,
      lane: heroPosition ? locateMapLane(heroPosition).lane : undefined,
      statuses: hero ? statusFields.filter((field) => hero[field] === true) : [],
      buybackCost: hero?.buyback_cost,
      buybackCooldownSeconds: hero?.buyback_cooldown,
      hasAghanimScepter: hero?.aghanims_scepter,
      hasAghanimShard: hero?.aghanims_shard,
      permanentBuffs: normalizePermanentBuffs(hero?.permanent_buffs),
      gold: player?.gold,
      netWorth: player?.net_worth,
      kills: player?.kills,
      deaths: player?.deaths,
      assists: player?.assists,
      lastHits: player?.last_hits,
      denies: player?.denies,
      killStreak: player?.kill_streak,
      gpm: player?.gpm,
      xpm: player?.xpm,
      heroDamage: player?.hero_damage,
      abilities: normalizeAbilities(raw.abilities),
      items: normalizeItems(raw.items),
    },
    objectives: {
      roshan: {
        position: roshan?.xpos !== undefined && roshan.ypos !== undefined ? { x: roshan.xpos, y: roshan.ypos } : undefined,
        alive: roshan?.alive,
        healthPct: roshan?.health !== undefined && roshan.max_health !== undefined
          ? percentage(roshan.health, roshan.max_health, undefined)
          : undefined,
        spawnPhase: roshan?.spawn_phase,
        phaseTimeRemaining: roshan?.phase_time_remaining,
        state: raw.map?.roshan_state,
        stateEndSeconds: raw.map?.roshan_state_end_seconds,
      },
    },
    structures: normalizeTowers(minimap, localTeam),
    visibleMinimapHeroes: normalizeVisibleHeroes(minimap),
    knownEnemies: [],
    recentEnemyDeaths: [],
    laneSafety: summarizeLaneSafety(Object.values(minimap ?? {}), heroPosition, localTeam),
    minimapObjectCount: minimap ? Object.keys(minimap).length : 0,
    sourceEvents: raw.events ?? [],
    draft: inHeroSelection ? draft : undefined,
  };
}
