import type { SemanticAbilityState, SemanticDraftEntry, SemanticGameState, SemanticItemState, VisibleMinimapHero } from "../state/normalize.ts";
import type { MapLane } from "../state/spatial.ts";
import { compareEventPriority, type DetectedGameEvent, type EventFact, type EventPriority, type GameEventKind } from "./types.ts";

export interface EventDetectorOptions {
  hpSpikeThresholdPct: number;
  hpSpikeWindowMs: number;
  hpSpikeCooldownMs: number;
  lowHealthThresholdPct: number;
  nearbyEnemyDistance: number;
  visibilityCooldownMs: number;
  disappearanceGraceMs: number;
  laneChangeGraceMs: number;
}

const defaultOptions: EventDetectorOptions = {
  hpSpikeThresholdPct: 18,
  hpSpikeWindowMs: 1_250,
  hpSpikeCooldownMs: 1_000,
  lowHealthThresholdPct: 25,
  nearbyEnemyDistance: 1_200,
  visibilityCooldownMs: 5_000,
  disappearanceGraceMs: 4_000,
  laneChangeGraceMs: 4_000,
};

const importantItems: Readonly<Record<string, string>> = {
  item_black_king_bar: "Black King Bar",
};

interface TimedState {
  state: SemanticGameState;
  observedAtMs: number;
}

interface HealthSample {
  observedAtMs: number;
  hpPct: number;
}
interface PendingDisappearance {
  hero: VisibleMinimapHero;
  startedAtMs: number;
  distance: number;
  sameLane: boolean;
}

interface EnemyLaneRecord {
  stableLane: MapLane;
  candidateLane?: MapLane;
  candidateSinceMs?: number;
}


interface EventInput {
  kind: GameEventKind;
  priority: EventPriority;
  summary: string;
  facts?: Record<string, EventFact>;
  cooldownKey?: string;
  cooldownMs?: number;
}

function itemCounts(items: SemanticItemState[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.ownerPath !== "local") continue;
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  return counts;
}

function maximumItemCooldown(items: SemanticItemState[]): Map<string, number> {
  const cooldowns = new Map<string, number>();
  for (const item of items) {
    if (item.ownerPath !== "local") continue;
    cooldowns.set(item.name, Math.max(cooldowns.get(item.name) ?? 0, item.cooldownSeconds ?? 0));
  }
  return cooldowns;
}

function abilityByName(abilities: SemanticAbilityState[]): Map<string, SemanticAbilityState> {
  return new Map(abilities.map((ability) => [ability.name, ability]));
}

function distanceToPlayer(state: SemanticGameState, hero: VisibleMinimapHero): number {
  if (!state.me.position || hero.x === undefined || hero.y === undefined) return Number.POSITIVE_INFINITY;
  return Math.hypot(state.me.position.x - hero.x, state.me.position.y - hero.y);
}

function enemyHeroes(state: SemanticGameState): Map<string, VisibleMinimapHero> {
  const enemies = new Map<string, VisibleMinimapHero>();
  if (state.me.team === undefined) return enemies;

  for (const hero of state.visibleMinimapHeroes) {
    if (hero.name === state.me.hero || hero.team === undefined || hero.team === state.me.team) continue;
    const key = `${hero.team}:${hero.name}`;
    const existing = enemies.get(key);
    if (!existing || distanceToPlayer(state, hero) < distanceToPlayer(state, existing)) {
      enemies.set(key, hero);
    }
  }
  return enemies;
}

function sourceEventKey(event: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(event);
}

export class EventDetector {
  readonly #options: EventDetectorOptions;
  readonly #lastEmittedAt = new Map<string, number>();
  readonly #seenSourceEvents = new Map<string, number>();
  readonly #pendingDisappearances = new Map<string, PendingDisappearance>();
  readonly #enemyLanes = new Map<string, EnemyLaneRecord>();
  #healthSamples: HealthSample[] = [];
  #previous: TimedState | undefined;

  constructor(options: Partial<EventDetectorOptions> = {}) {
    this.#options = { ...defaultOptions, ...options };
  }

  ingest(state: SemanticGameState, observedAtMs: number): DetectedGameEvent[] {
    const previous = this.#previous;
    if (previous && state.version <= previous.state.version) {
      throw new RangeError(`State version must increase: ${state.version} <= ${previous.state.version}`);
    }

    if (!state.draft) this.#rememberHealth(state, observedAtMs);
    if (!previous) {
      this.#rememberSourceEvents(state);
      if (!state.draft) this.#rememberEnemyLanes(state);
      this.#previous = { state, observedAtMs };
      return [];
    }

    const events: DetectedGameEvent[] = [];
    const emit = (input: EventInput): void => {
      if (input.cooldownKey) {
        const lastEmittedAt = this.#lastEmittedAt.get(input.cooldownKey);
        if (lastEmittedAt !== undefined && observedAtMs - lastEmittedAt < (input.cooldownMs ?? 0)) return;
        this.#lastEmittedAt.set(input.cooldownKey, observedAtMs);
      }

      events.push({
        id: `${state.version}:${input.kind}:${events.length}`,
        kind: input.kind,
        priority: input.priority,
        stateVersion: state.version,
        observedAtMs,
        summary: input.summary,
        facts: input.facts ?? {},
      });
    };

    this.#detectDraftTransitions(previous.state, state, emit);
    if (!previous.state.draft && !state.draft) {
      this.#detectLifeTransitions(previous.state, state, emit);
      this.#detectEnemyDeaths(previous.state, state, emit);
      this.#detectStatusTransitions(previous.state, state, emit);
      this.#detectHealthTransitions(previous.state, state, emit);
      this.#detectVisibilityTransitions(previous.state, state, observedAtMs, emit);
      this.#detectEnemyLaneChanges(state, observedAtMs, emit);
      this.#detectItemTransitions(previous.state, state, emit);
      this.#detectAbilityTransitions(previous.state, state, emit);
    }
    this.#detectGameStateTransition(previous.state, state, emit);
    this.#detectSourceEvents(state, emit);

    this.#previous = { state, observedAtMs };
    return events.sort(compareEventPriority);
  }

  reset(): void {
    this.#previous = undefined;
    this.#healthSamples = [];
    this.#lastEmittedAt.clear();
    this.#seenSourceEvents.clear();
    this.#pendingDisappearances.clear();
    this.#enemyLanes.clear();
  }

  #rememberHealth(state: SemanticGameState, observedAtMs: number): void {
    this.#healthSamples.push({ observedAtMs, hpPct: state.me.hpPct });
    const oldestAllowed = observedAtMs - this.#options.hpSpikeWindowMs;
    this.#healthSamples = this.#healthSamples.filter((sample) => sample.observedAtMs >= oldestAllowed);
  }

  #rememberSourceEvents(state: SemanticGameState): void {
    for (const event of state.sourceEvents) {
      this.#seenSourceEvents.set(sourceEventKey(event), state.version);
    }
  }
  #rememberEnemyLanes(state: SemanticGameState): void {
    for (const [key, hero] of enemyHeroes(state)) {
      if (hero.lane) this.#enemyLanes.set(key, { stableLane: hero.lane });
    }
  }


  #detectLifeTransitions(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    if (previous.me.alive && !current.me.alive) {
      emit({ kind: "PLAYER_DIED", priority: "P1", summary: "Player died", facts: { respawnSeconds: current.me.respawnSeconds } });
    } else if (!previous.me.alive && current.me.alive) {
      emit({ kind: "PLAYER_RESPAWNED", priority: "P1", summary: "Player respawned" });
    }
  }


  #detectEnemyDeaths(
    previous: SemanticGameState,
    current: SemanticGameState,
    emit: (input: EventInput) => void,
  ): void {
    const previousIds = new Set(previous.recentEnemyDeaths.map((death) => death.id));
    for (const death of current.recentEnemyDeaths) {
      if (previousIds.has(death.id) || !death.confirmedDead) continue;
      emit({
        kind: "ENEMY_DIED",
        priority: "P1",
        summary: death.hero ? `${death.hero} died` : "Enemy hero died",
        facts: {
          hero: death.hero ?? null,
          playerId: death.playerId,
          association: death.association,
          confirmedDeadSeconds: Math.max(0, Math.round(10 - death.secondsAgo)),
        },
      });
    }
  }
  #detectStatusTransitions(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    if (!previous.me.alive || !current.me.alive) return;
    const previousStatuses = new Set(previous.me.statuses);
    const currentStatuses = new Set(current.me.statuses);
    for (const status of currentStatuses) {
      if (!previousStatuses.has(status)) {
        emit({ kind: "STATUS_APPLIED", priority: "P0", summary: `Player became ${status}`, facts: { status } });
      }
    }
    for (const status of previousStatuses) {
      if (!currentStatuses.has(status)) {
        emit({ kind: "STATUS_CLEARED", priority: "P1", summary: `Player is no longer ${status}`, facts: { status } });
      }
    }
  }

  #detectHealthTransitions(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    if (current.me.alive) {
      const recentMaximum = Math.max(...this.#healthSamples.map((sample) => sample.hpPct));
      const dropPct = recentMaximum - current.me.hpPct;
      if (dropPct >= this.#options.hpSpikeThresholdPct) {
        emit({
          kind: "PLAYER_HP_SPIKE_DOWN",
          priority: "P0",
          summary: `Player lost ${Math.round(dropPct)}% health rapidly`,
          facts: { fromHpPct: Math.round(recentMaximum), toHpPct: Math.round(current.me.hpPct), windowMs: this.#options.hpSpikeWindowMs },
          cooldownKey: "player-hp-spike",
          cooldownMs: this.#options.hpSpikeCooldownMs,
        });
      }
    }

    if (previous.me.hpPct > this.#options.lowHealthThresholdPct && current.me.hpPct <= this.#options.lowHealthThresholdPct && current.me.alive) {
      emit({
        kind: "PLAYER_LOW_HEALTH",
        priority: "P0",
        summary: `Player health fell to ${Math.round(current.me.hpPct)}%`,
        facts: { hpPct: Math.round(current.me.hpPct) },
      });
    }
  }

  #detectVisibilityTransitions(
    previous: SemanticGameState,
    current: SemanticGameState,
    observedAtMs: number,
    emit: (input: EventInput) => void,
  ): void {
    const priorEnemies = enemyHeroes(previous);
    const currentEnemies = enemyHeroes(current);

    for (const [key, hero] of currentEnemies) {
      if (priorEnemies.has(key)) continue;
      if (this.#pendingDisappearances.delete(key)) continue;
      const distance = distanceToPlayer(current, hero);
      const nearby = Number.isFinite(distance) && distance <= this.#options.nearbyEnemyDistance;
      emit({
        kind: "ENEMY_BECAME_VISIBLE",
        priority: nearby ? "P0" : "P1",
        summary: `${hero.name} became visible${nearby ? " nearby" : ""}`,
        facts: {
          hero: hero.name,
          team: hero.team ?? null,
          distance: Number.isFinite(distance) ? Math.round(distance) : null,
          lane: hero.lane ?? null,
          sameLane: hero.lane !== undefined && hero.lane === current.me.lane,
        },
        cooldownKey: `enemy-visible:${key}`,
        cooldownMs: this.#options.visibilityCooldownMs,
      });
    }

    for (const [key, hero] of priorEnemies) {
      if (currentEnemies.has(key) || this.#pendingDisappearances.has(key)) continue;
      this.#pendingDisappearances.set(key, {
        hero,
        startedAtMs: observedAtMs,
        distance: distanceToPlayer(previous, hero),
        sameLane: hero.lane !== undefined && hero.lane === previous.me.lane,
      });
    }

    for (const [key, pending] of this.#pendingDisappearances) {
      if (currentEnemies.has(key)) {
        this.#pendingDisappearances.delete(key);
        continue;
      }
      const missingMs = observedAtMs - pending.startedAtMs;
      if (missingMs < this.#options.disappearanceGraceMs) continue;
      const distance = pending.distance;
      emit({
        kind: "ENEMY_DISAPPEARED",
        priority: "P1",
        summary: `${pending.hero.name} stayed missing from ${pending.hero.lane ?? "last known area"}`,
        facts: {
          hero: pending.hero.name,
          team: pending.hero.team ?? null,
          distance: Number.isFinite(distance) ? Math.round(distance) : null,
          lane: pending.hero.lane ?? null,
          sameLane: pending.sameLane,
          missingSeconds: Math.round(missingMs / 100) / 10,
        },
        cooldownKey: `enemy-missing:${key}`,
        cooldownMs: this.#options.visibilityCooldownMs,
      });
      this.#pendingDisappearances.delete(key);
    }
  }

  #detectEnemyLaneChanges(
    current: SemanticGameState,
    observedAtMs: number,
    emit: (input: EventInput) => void,
  ): void {
    for (const [key, hero] of enemyHeroes(current)) {
      if (!hero.lane) continue;
      const record = this.#enemyLanes.get(key);
      if (!record) {
        this.#enemyLanes.set(key, { stableLane: hero.lane });
        continue;
      }
      if (record.stableLane === hero.lane) {
        record.candidateLane = undefined;
        record.candidateSinceMs = undefined;
        continue;
      }
      if (record.candidateLane !== hero.lane) {
        record.candidateLane = hero.lane;
        record.candidateSinceMs = observedAtMs;
        continue;
      }
      if (record.candidateSinceMs === undefined || observedAtMs - record.candidateSinceMs < this.#options.laneChangeGraceMs) continue;

      const fromLane = record.stableLane;
      const toLane = hero.lane;
      const distance = distanceToPlayer(current, hero);
      emit({
        kind: "ENEMY_LANE_CHANGED",
        priority: "P1",
        summary: `${hero.name} moved from ${fromLane} to ${toLane} lane`,
        facts: {
          hero: hero.name,
          fromLane,
          toLane,
          distance: Number.isFinite(distance) ? Math.round(distance) : null,
          enteredPlayerLane: current.me.lane === toLane,
          leftPlayerLane: current.me.lane === fromLane,
        },
        cooldownKey: `enemy-lane:${key}:${toLane}`,
        cooldownMs: this.#options.laneChangeGraceMs,
      });
      record.stableLane = toLane;
      record.candidateLane = undefined;
      record.candidateSinceMs = undefined;
    }
  }

  #detectItemTransitions(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    const previousCounts = itemCounts(previous.me.items);
    const currentCounts = itemCounts(current.me.items);
    for (const [name, count] of currentCounts) {
      const addedCount = count - (previousCounts.get(name) ?? 0);
      if (addedCount > 0) {
        emit({ kind: "ITEM_ADDED", priority: "P1", summary: `${name} added to inventory`, facts: { item: name, count: addedCount } });
      }
    }

    const previousCooldowns = maximumItemCooldown(previous.me.items);
    const currentCooldowns = maximumItemCooldown(current.me.items);
    for (const [name, label] of Object.entries(importantItems)) {
      const priorCooldown = previousCooldowns.get(name) ?? 0;
      const currentCooldown = currentCooldowns.get(name) ?? 0;
      if (priorCooldown <= 0 && currentCooldown > 0) {
        emit({ kind: "IMPORTANT_ITEM_USED", priority: "P1", summary: `${label} was used`, facts: { item: name, cooldownSeconds: currentCooldown } });
      }
    }
  }

  #detectAbilityTransitions(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    const priorAbilities = abilityByName(previous.me.abilities);
    for (const ability of current.me.abilities) {
      if (!ability.ultimate || ability.passive || ability.cooldownSeconds <= 0) continue;
      const priorCooldown = priorAbilities.get(ability.name)?.cooldownSeconds ?? 0;
      if (priorCooldown <= 0) {
        emit({ kind: "ULTIMATE_USED", priority: "P1", summary: `${ability.name} was used`, facts: { ability: ability.name, cooldownSeconds: ability.cooldownSeconds } });
      }
    }
  }

  #detectDraftTransitions(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    if (!current.draft) return;
    const entryKey = (entry: SemanticDraftEntry): string => `${entry.type}:${entry.team}:${entry.order}:${entry.internalName ?? entry.heroId}`;
    const previousEntries = new Set([
      ...(previous.draft?.picks ?? []),
      ...(previous.draft?.bans ?? []),
    ].map(entryKey));
    for (const entry of [...current.draft.picks, ...current.draft.bans]) {
      if (previousEntries.has(entryKey(entry))) continue;
      const team = entry.team === 2 ? "Radiant" : "Dire";
      emit({
        kind: entry.type === "pick" ? "DRAFT_PICKED" : "DRAFT_BANNED",
        priority: "P1",
        summary: `${team} ${entry.type === "pick" ? "picked" : "banned"} ${entry.hero}`,
        facts: { team: entry.team, hero: entry.hero, heroId: entry.heroId ?? null, order: entry.order },
      });
    }

    const localDraftTurn = current.draft.activeTeam === current.me.team;
    const previousLocalDraftTurn = previous.draft?.activeTeam === previous.me.team;
    const draftActionChanged = previous.draft?.isPick !== current.draft.isPick;
    if (localDraftTurn && (!previousLocalDraftTurn || draftActionChanged)) {
      const action = current.draft.isPick === false ? "ban" : "pick";
      emit({
        kind: "DRAFT_TURN_STARTED",
        priority: "P1",
        summary: `Your team is on the clock to ${action}`,
        facts: { action, remainingSeconds: current.draft.remainingSeconds ?? null },
      });
    }
  }

  #detectGameStateTransition(previous: SemanticGameState, current: SemanticGameState, emit: (input: EventInput) => void): void {
    if (previous.map.state !== current.map.state && current.map.state) {
      emit({
        kind: "GAME_STATE_CHANGED",
        priority: "P1",
        summary: `Game state changed to ${current.map.state}`,
        facts: { previous: previous.map.state ?? null, current: current.map.state },
      });
    }
  }

  #detectSourceEvents(current: SemanticGameState, emit: (input: EventInput) => void): void {
    for (const event of current.sourceEvents) {
      const key = sourceEventKey(event);
      if (this.#seenSourceEvents.has(key)) continue;
      this.#seenSourceEvents.set(key, current.version);
      emit({
        kind: "SOURCE_GAME_EVENT",
        priority: event.event_type === "tip" ? "P3" : "P1",
        summary: `Dota event: ${event.event_type ?? "unknown"}`,
        facts: { eventType: event.event_type ?? "unknown", gameTime: event.game_time ?? null },
      });
    }

    const oldestVersion = current.version - 200;
    for (const [key, version] of this.#seenSourceEvents) {
      if (version < oldestVersion) this.#seenSourceEvents.delete(key);
    }
  }
}
