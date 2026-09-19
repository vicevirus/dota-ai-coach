import type {
  KnownEnemyHero,
  RecentEnemyDeath,
  SemanticGameState,
  VisibleMinimapHero,
} from "./normalize.ts";
import { locateStrategicRegion } from "./spatial.ts";

interface EnemyRecord extends KnownEnemyHero {
  lastSeenObservedAtMs?: number;
  deathObservedAtMs?: number;
}

interface MutableEnemyDeath extends RecentEnemyDeath {
  observedAtMs: number;
}

interface GenericCombatEvent {
  type?: string;
  playerid1?: number;
  playerid2?: number;
  value2?: number;
  time?: number;
}

function identityKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/^npc_dota_hero_/, "")
    .replace(/[^a-z0-9]+/g, "");
}

function internalNameFor(name: string): string {
  if (name.startsWith("npc_dota_hero_")) return name;
  return `npc_dota_hero_${name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
}

function displayName(name: string): string {
  return name.replace(/^npc_dota_hero_/, "").replaceAll("_", " ");
}

function isEnemy(state: SemanticGameState, hero: VisibleMinimapHero): boolean {
  return state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team;
}

const confirmedDeadSeconds = 10;
const retainedDeathSeconds = 60;

function parseGenericCombatEvent(event: SemanticGameState["sourceEvents"][number]): GenericCombatEvent | undefined {
  if (event.event_type !== "generic_event" || typeof event.data !== "string") return undefined;
  try {
    const parsed = JSON.parse(event.data) as unknown;
    return parsed && typeof parsed === "object" ? parsed as GenericCombatEvent : undefined;
  } catch {
    return undefined;
  }
}

function combatEventKey(event: GenericCombatEvent): string {
  return `${event.type ?? "unknown"}:${event.time ?? "?"}:${event.playerid1 ?? "?"}:${event.playerid2 ?? "?"}`;
}

function isEnemyPlayerId(team: number | undefined, playerId: number): boolean {
  if (team === 2) return playerId >= 5 && playerId <= 9;
  if (team === 3) return playerId >= 0 && playerId <= 4;
  return false;
}

function localEventPlayerId(state: SemanticGameState): number | undefined {
  const slot = state.me.teamSlot;
  if (slot === undefined) return undefined;
  if (state.me.team === 2) return slot;
  if (state.me.team === 3) return slot + 5;
  return undefined;
}

function elapsedSeconds(
  state: SemanticGameState,
  clockTime: number | undefined,
  observedAtMs: number,
  priorObservedAtMs: number,
): number {
  if (state.map.clockTime !== undefined && clockTime !== undefined && state.map.clockTime >= clockTime) {
    return state.map.clockTime - clockTime;
  }
  return Math.max(0, (observedAtMs - priorObservedAtMs) / 1_000);
}

function distance(left: { x: number; y: number }, right: { x: number; y: number }): number {
  return Math.hypot(left.x - right.x, left.y - right.y);
}

function movementDirection(
  previous: { x: number; y: number } | undefined,
  current: { x: number; y: number } | undefined,
): KnownEnemyHero["movementDirection"] {
  if (!previous || !current) return "unknown";
  const deltaX = current.x - previous.x;
  const deltaY = current.y - previous.y;
  if (Math.hypot(deltaX, deltaY) < 250) return "stationary";
  if (Math.abs(deltaX) >= Math.abs(deltaY)) return deltaX > 0 ? "east" : "west";
  return deltaY > 0 ? "north" : "south";
}

export class EnemyTracker {
  readonly #records = new Map<string, EnemyRecord>();
  readonly #seenCombatEvents = new Set<string>();
  readonly #recentDeaths = new Map<string, MutableEnemyDeath>();

  enrich(state: SemanticGameState, observedAtMs: number): SemanticGameState {
    if (!Number.isFinite(observedAtMs)) throw new RangeError("observedAtMs must be finite");

    if (state.me.team !== undefined) {
      for (const pick of state.draft?.picks ?? []) {
        if (pick.team === state.me.team) continue;
        const identity = pick.internalName ?? pick.hero;
        const key = identityKey(identity);
        if (!key || this.#records.has(key)) continue;
        this.#records.set(key, {
          name: pick.hero,
          internalName: pick.internalName ?? internalNameFor(pick.hero),
          team: pick.team,
          visible: false,
          lifeState: "unknown",
        });
      }
    }

    const rawVisibleEnemies = state.visibleMinimapHeroes.filter((hero) => isEnemy(state, hero));
    const visibleKeys = new Set<string>();
    for (const hero of rawVisibleEnemies) {
      const identity = hero.internalName ?? hero.name;
      const key = identityKey(identity);
      if (!key) continue;
      const existing = this.#records.get(key);
      const priorPosition = existing?.lastPosition;
      const position = hero.x !== undefined && hero.y !== undefined ? { x: hero.x, y: hero.y } : priorPosition;
      const isNewFrame = existing?.lastSeenObservedAtMs !== observedAtMs;
      const remainsDead = existing?.lifeState === "dead"
        && existing.confirmedDeadUntilClockTime !== undefined
        && state.map.clockTime !== undefined
        && state.map.clockTime < existing.confirmedDeadUntilClockTime
        && position !== undefined
        && existing.lastPosition !== undefined
        && distance(position, existing.lastPosition) <= 150;
      if (!remainsDead) visibleKeys.add(key);
      const lane = hero.lane ?? existing?.lastLane;
      const nextRecord: EnemyRecord = {
        ...existing,
        name: existing?.name ?? displayName(identity),
        internalName: hero.internalName ?? existing?.internalName ?? internalNameFor(hero.name),
        team: hero.team ?? existing?.team,
        visible: !remainsDead,
        lifeState: remainsDead ? "dead" : "alive",
        lifeStateConfidence: remainsDead ? existing?.lifeStateConfidence : "confirmed",
        lastSeenClockTime: remainsDead ? existing?.lastSeenClockTime : state.map.clockTime ?? existing?.lastSeenClockTime,
        lastSeenObservedAtMs: remainsDead ? existing?.lastSeenObservedAtMs : observedAtMs,
        lastPosition: position,
        previousPosition: isNewFrame ? priorPosition : existing?.previousPosition,
        movementDirection: isNewFrame ? movementDirection(priorPosition, position) : existing?.movementDirection,
        lastRegion: locateStrategicRegion(position),
        ...(lane ? { lastLane: lane } : {}),
      };
      if (!remainsDead) delete nextRecord.confirmedDeadUntilClockTime;
      this.#records.set(key, nextRecord);
    }

    for (const [key, record] of this.#records) {
      if (visibleKeys.has(key)) continue;
      if (record.lastSeenObservedAtMs === undefined) {
        record.visible = false;
        if (record.lifeState !== "dead") record.lifeState = "unknown";
        continue;
      }
      const clockTime = state.map.clockTime;
      const fromClock = clockTime !== undefined
        && record.lastSeenClockTime !== undefined
        && clockTime >= record.lastSeenClockTime
        ? clockTime - record.lastSeenClockTime
        : undefined;
      record.visible = false;
      record.missingSeconds = Math.max(0, fromClock ?? (observedAtMs - record.lastSeenObservedAtMs) / 1_000);
      if (
        record.lifeState === "dead"
        && record.confirmedDeadUntilClockTime !== undefined
        && clockTime !== undefined
        && clockTime >= record.confirmedDeadUntilClockTime
      ) {
        record.lifeState = "unknown";
        delete record.lifeStateConfidence;
        delete record.confirmedDeadUntilClockTime;
      } else if (record.lifeState !== "dead") {
        record.lifeState = "unknown";
        delete record.lifeStateConfidence;
      }
    }

    this.#processCombatEvents(state, observedAtMs);
    for (const record of this.#records.values()) {
      if (record.deathClockTime === undefined || record.deathObservedAtMs === undefined) continue;
      record.deathSecondsAgo = elapsedSeconds(state, record.deathClockTime, observedAtMs, record.deathObservedAtMs);
    }

    const knownEnemies = [...this.#records.values()]
      .map(({ lastSeenObservedAtMs: _lastSeenObservedAtMs, deathObservedAtMs: _deathObservedAtMs, lastPosition, previousPosition, ...record }) => ({
        ...record,
        ...(lastPosition ? { lastPosition: { ...lastPosition } } : {}),
        ...(previousPosition ? { previousPosition: { ...previousPosition } } : {}),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    const deadKeys = new Set(knownEnemies.filter((enemy) => enemy.lifeState === "dead").map((enemy) => identityKey(enemy.internalName)));
    const visibleByHero = new Map<string, VisibleMinimapHero>();
    for (const hero of state.visibleMinimapHeroes) {
      if (isEnemy(state, hero) && deadKeys.has(identityKey(hero.internalName ?? hero.name))) continue;
      const key = `${hero.team ?? "unknown"}:${identityKey(hero.internalName ?? hero.name)}`;
      const existing = visibleByHero.get(key);
      if (!existing || (
        state.me.position
        && hero.x !== undefined
        && hero.y !== undefined
        && (
          existing.x === undefined
          || existing.y === undefined
          || distance(state.me.position, { x: hero.x, y: hero.y })
            < distance(state.me.position, { x: existing.x, y: existing.y })
        )
      )) {
        visibleByHero.set(key, hero);
      }
    }
    const visibleMinimapHeroes = [...visibleByHero.values()];
    const recentEnemyDeaths = [...this.#recentDeaths.values()]
      .map(({ observedAtMs: _observedAtMs, ...death }) => ({ ...death }))
      .sort((left, right) => left.secondsAgo - right.secondsAgo);
    return { ...state, visibleMinimapHeroes, knownEnemies, recentEnemyDeaths };
  }

  reset(): void {
    this.#records.clear();
    this.#seenCombatEvents.clear();
    this.#recentDeaths.clear();
  }

  #processCombatEvents(state: SemanticGameState, observedAtMs: number): void {
    for (const sourceEvent of state.sourceEvents) {
      const event = parseGenericCombatEvent(sourceEvent);
      if (!event) continue;
      const key = combatEventKey(event);
      if (this.#seenCombatEvents.has(key)) continue;
      this.#seenCombatEvents.add(key);
      const eventAge = event.time === undefined || state.map.clockTime === undefined
        ? 0
        : Math.abs(state.map.clockTime - event.time);
      if (eventAge > 2.5) continue;

      if (
        event.type === "CHAT_MESSAGE_HERO_KILL"
        && event.playerid1 !== undefined
        && isEnemyPlayerId(state.me.team, event.playerid1)
        && (event.value2 ?? 0) > 0
      ) {
        this.#rememberEnemyDeath(state, observedAtMs, event);
      } else if (
        event.type === "CHAT_MESSAGE_BUYBACK"
        && event.playerid1 !== undefined
        && isEnemyPlayerId(state.me.team, event.playerid1)
      ) {
        this.#rememberEnemyBuyback(event.playerid1);
      }
    }

    for (const [id, death] of this.#recentDeaths) {
      death.secondsAgo = elapsedSeconds(state, death.deathClockTime, observedAtMs, death.observedAtMs);
      death.confirmedDead = death.secondsAgo < confirmedDeadSeconds;
      if (death.secondsAgo > retainedDeathSeconds) this.#recentDeaths.delete(id);
    }
  }

  #rememberEnemyDeath(state: SemanticGameState, observedAtMs: number, event: GenericCombatEvent): void {
    const victimPlayerId = event.playerid1!;
    let record = [...this.#records.values()].find((candidate) => candidate.playerId === victimPlayerId);
    let confidence: KnownEnemyHero["lifeStateConfidence"] = record ? "confirmed" : undefined;
    if (!record) {
      const candidates = [...this.#records.values()].filter((candidate) =>
        candidate.visible && candidate.lastPosition && candidate.playerId === undefined
      );
      if (candidates.length === 1) {
        record = candidates[0];
        confidence = "inferred";
      } else if (event.playerid2 === localEventPlayerId(state) && state.me.position) {
        const nearby = candidates
          .map((candidate) => ({ candidate, distance: distance(state.me.position!, candidate.lastPosition!) }))
          .filter((candidate) => candidate.distance <= 3_000)
          .sort((left, right) => left.distance - right.distance);
        if (nearby[0] && (!nearby[1] || nearby[1].distance - nearby[0].distance >= 500)) {
          record = nearby[0].candidate;
          confidence = "inferred";
        }
      }
    }

    const deathClockTime = event.time ?? state.map.clockTime;
    const id = `enemy-death:${deathClockTime ?? observedAtMs}:${victimPlayerId}`;
    if (record) {
      record.playerId = victimPlayerId;
      record.visible = false;
      record.lifeState = "dead";
      record.lifeStateConfidence = confidence;
      record.deathClockTime = deathClockTime;
      record.deathObservedAtMs = observedAtMs;
      record.deathSecondsAgo = 0;
      record.confirmedDeadUntilClockTime = deathClockTime === undefined ? undefined : deathClockTime + confirmedDeadSeconds;
      this.#recentDeaths.set(id, {
        id,
        playerId: victimPlayerId,
        hero: record.name,
        deathClockTime,
        secondsAgo: 0,
        confirmedDead: true,
        association: "identified",
        observedAtMs,
      });
      return;
    }

    this.#recentDeaths.set(id, {
      id,
      playerId: victimPlayerId,
      deathClockTime,
      secondsAgo: 0,
      confirmedDead: true,
      association: "unknown",
      observedAtMs,
    });
  }

  #rememberEnemyBuyback(playerId: number): void {
    const record = [...this.#records.values()].find((candidate) => candidate.playerId === playerId);
    if (record) {
      record.lifeState = "alive";
      record.lifeStateConfidence = "confirmed";
      record.confirmedDeadUntilClockTime = undefined;
      record.deathSecondsAgo = undefined;
    }
    for (const [id, death] of this.#recentDeaths) {
      if (death.playerId === playerId) this.#recentDeaths.delete(id);
    }
  }
}
