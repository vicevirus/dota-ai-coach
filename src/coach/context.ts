import type { DetectedGameEvent } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";
import type { MatchKnowledge } from "../knowledge/store.ts";
import type { CoachInferenceRequest } from "./types.ts";

export const liveCoachSystemPrompt = `You are a quiet, predictive Dota 2 coach for the local player.
Use supplied facts only. MATCH KNOWLEDGE comes from the installed current-patch client and overrides older model memory.
For LIVE MODE, choose one executable 10–30 second route, farm, fight, or objective course. Also identify the single lethal enemy threat, one conditional target/window worth preparing for, and one next major item when facts support them.
Optimize the local player's highest-probability action, not what the team ought to do. Cut unrelated map noise. Every plan must begin with something the local player controls.
Do not default to ignoring rotations. Rotate or fight when current combat readiness, heroes already physically present, confirmed enemy deaths, and tower/wave position show a favorable or recoverable engagement. Ignore only when supplied facts show a concrete blocker such as distance, poor readiness, bad visible numbers, missing threats, or enemy reinforcement structures.
Never make the plan depend on teammates obeying. You may append one optional ping/request to a lane partner only after the player's own action.
Use the local hero's MATCH KNOWLEDGE roles as strategic priors, but never claim the player's assigned position is known. A supplied lane is the hero's current physical map lane, not an assigned role.
Do not give dodge timing, cast order, combo sequences, target sequences, frame-perfect micro, or reactive live alerts.
Never invent visibility, enemy HP, inventory, cooldown, level, nearby support, location, draft, or timing facts. SPATIAL enemies are currently visible and alive candidates; enemyLife records public death evidence with an explicit confidence window. A missing enemy's lastLane and lastPosition are historical only. Unknown facts stay unknown.
Enemy levels are not exposed by GSI. Use PROGRESSION exactly: when enemyUltimateAvailability is "not_plausible_without_cast_evidence", do not cite any enemy ultimate as an active threat. Never call an opening-level basic spell lethal or burst by itself unless supplied HP, visible numbers, or an event proves the danger.
An opportunity may be "strong" only when current target survivability and nearby-support facts are explicitly supplied. Missing enemy HP, inventory, or cooldown requires "conditional" or null. A future condition may be named, but never claim it is currently true.
Preserve the current item plan unless inventory, gold/timing, or a relevant enemy threat changed. Never recommend an item listed as currently owned.
COMBAT READINESS is a separate OMP analyst's structured judgment of the local hero's current resources, power spike, conditional fight target, and evidence-bounded death review. Use it as planning evidence, but never reinterpret "ready" as a guaranteed kill. When a target is supplied, explain that priority through the opportunity condition. When a death review is supplied, turn its adjustment into the next controllable action.
Speak only when the plan or material threat changed. Otherwise return NO_CHANGE with an empty speak field. Speak leads with the action and material danger and is at most 16 words.
During DRAFT MODE, recommend one available draft action and set threat, opportunity, and itemPlan to null.
Return exactly one JSON object and no markdown:
{"decision":"NO_CHANGE|ACT|WARNING|FIGHT|OBJECTIVE","action":"executable next course","speak":"action-first spoken line","horizonSeconds":10-30,"urgency":"low|normal|high|critical","threat":{"hero":"name","danger":"lethal mechanic"}|null,"opportunity":{"hero":"name","confidence":"conditional|strong","condition":"required window"}|null,"itemPlan":{"nextItem":"item","reason":"matchup-specific reason"}|null}`;

export const combatReadinessSystemPrompt = `You are the combat-readiness analyst subagent in a Dota 2 coaching pipeline.
Assess whether the local player's current hero, items, resources, and visible local conditions support fighting now. Also identify one fight target and explain why, but only when that enemy is currently visible within 2,500 units.
Treat item location accurately: local slot0-slot5 are active inventory, slot6-slot8 are backpack, stash items are unavailable, teleport and neutral slots are separate, and controlled-unit inventories are not the local hero's items.
Use HP, mana, statuses, alive state, level, net worth, GPM/XPM, permanent buffs, active item/ability cooldowns, nearby visible heroes, and missing-enemy uncertainty. A newly completed item or level can be a spike only when its actual effect supports the claim.
Never invent enemy HP, inventory, cooldowns, levels, hidden support, damage source, or kill certainty. "ready" means the local hero can accept a suitable fight, not that a visible target will die. Target priority must be conditional on isolation, reachability, and known matchup mechanics. Honor PROGRESSION: do not cite an enemy ultimate when enemyUltimateAvailability is "not_plausible_without_cast_evidence", and do not inflate opening-level basic spell damage into unsupported burst.
Provide deathReview only when the player is dead or the trigger contains PLAYER_DIED and supplied before/after facts support a cause. Label uncertain attribution "possible"; never name an exact killer or spell without evidence. The adjustment must be one player-controlled lesson.
Keep reasons and risks to at most four short entries each. Return exactly one JSON object and no markdown:
{"powerState":"trough|stable|spike","fightReadiness":"not_ready|conditional|ready","confidence":"low|medium|high","reasons":["fact-grounded reason"],"risks":["material risk"],"engageOnlyIf":"required fight condition"|null,"targetPriority":{"hero":"visible enemy","why":"why this target matters","engageOnlyIf":"required target condition"}|null,"deathReview":{"confidence":"possible|likely","cause":"evidence-bounded cause","evidence":["supplied fact"],"adjustment":"next controllable lesson"}|null}`;

function cleanName(name: string): string {
  return name.replace(/^item_/, "").replace(/^npc_dota_hero_/, "").replaceAll("_", " ");
}

function changedFacts(previous: SemanticGameState | undefined, current: SemanticGameState): string[] {
  if (!previous) return ["Initial match state"];
  const changes: string[] = [];
  if (Math.round(previous.me.hpPct) !== Math.round(current.me.hpPct)) changes.push(`HP ${Math.round(previous.me.hpPct)}% -> ${Math.round(current.me.hpPct)}%`);
  if (Math.round(previous.me.manaPct) !== Math.round(current.me.manaPct)) changes.push(`mana ${Math.round(previous.me.manaPct)}% -> ${Math.round(current.me.manaPct)}%`);
  if (previous.me.alive !== current.me.alive) changes.push(current.me.alive ? "respawned" : "died");
  if (previous.me.gold !== current.me.gold && current.me.gold !== undefined) changes.push(`gold ${previous.me.gold ?? "?"} -> ${current.me.gold}`);
  if (previous.me.level !== current.me.level) changes.push(`level ${previous.me.level} -> ${current.me.level}`);

  if (previous.me.lane !== current.me.lane) changes.push(`player moved from ${previous.me.lane ?? "off-lane area"} to ${current.me.lane ?? "off-lane area"}`);
  const previousItems = new Set(previous.me.items.map((item) => item.name));
  const currentItems = new Set(current.me.items.map((item) => item.name));
  for (const item of currentItems) {
    if (!previousItems.has(item)) changes.push(`acquired ${cleanName(item)}`);
  }
  for (const death of current.recentEnemyDeaths) {
    if (!previous.recentEnemyDeaths.some((prior) => prior.id === death.id)) {
      changes.push(death.hero ? `${cleanName(death.hero)} died` : "an enemy hero died");
    }
  }
  return changes.slice(0, 12);
}

function eventFacts(events: readonly DetectedGameEvent[]): unknown[] {
  return events.slice(0, 8).map((event) => ({
    priority: event.priority,
    kind: event.kind,
    summary: event.summary,
    facts: event.facts,
  }));
}

function progressionFacts(state: SemanticGameState): {
  enemyLevels: "not_exposed_by_gsi";
  enemyUltimateAvailability: "not_plausible_without_cast_evidence" | "unknown";
  openingLevelDamageRule: string;
} {
  const clockTime = state.map.clockTime ?? state.map.gameTime;
  const openingLevelWindow = state.me.level <= 2
    && clockTime !== undefined
    && clockTime >= -90
    && clockTime <= 180;
  return {
    enemyLevels: "not_exposed_by_gsi",
    enemyUltimateAvailability: openingLevelWindow ? "not_plausible_without_cast_evidence" : "unknown",
    openingLevelDamageRule: openingLevelWindow
      ? "No enemy ultimate and no unsupported lethal/burst claim from one basic spell."
      : "Enemy levels and skill points remain unknown; scale threat claims only from supplied evidence.",
  };
}
function distanceFromPlayer(state: SemanticGameState, hero: SemanticGameState["visibleMinimapHeroes"][number]): number | null {
  if (!state.me.position || hero.x === undefined || hero.y === undefined) return null;
  return Math.round(Math.hypot(state.me.position.x - hero.x, state.me.position.y - hero.y));
}

function distanceBetweenHeroes(
  left: SemanticGameState["visibleMinimapHeroes"][number],
  right: SemanticGameState["visibleMinimapHeroes"][number],
): number | null {
  if (left.x === undefined || left.y === undefined || right.x === undefined || right.y === undefined) return null;
  return Math.round(Math.hypot(left.x - right.x, left.y - right.y));
}

function rotationReads(
  state: SemanticGameState,
  enemies: readonly SemanticGameState["visibleMinimapHeroes"][number][],
  allies: readonly SemanticGameState["visibleMinimapHeroes"][number][],
): unknown[] {
  return enemies.map((target) => {
    const playerDistance = distanceFromPlayer(state, target);
    const alliesAlreadyPresent = allies
      .filter((ally) => (distanceBetweenHeroes(ally, target) ?? Number.POSITIVE_INFINITY) <= 2_200)
      .map((ally) => cleanName(ally.name));
    const enemiesAtFight = enemies
      .filter((enemy) => (distanceBetweenHeroes(enemy, target) ?? Number.POSITIVE_INFINITY) <= 2_200)
      .map((enemy) => cleanName(enemy.name));
    const playerCanJoinLocalCount = playerDistance !== null && playerDistance <= 4_000 ? 1 : 0;
    return {
      target: cleanName(target.name),
      lane: target.lane ?? null,
      playerDistance,
      alliesAlreadyPresent,
      visibleEnemiesAtFight: enemiesAtFight,
      visibleNumbersIfPlayerJoins: [alliesAlreadyPresent.length + playerCanJoinLocalCount, enemiesAtFight.length],
      playerWithinJoinRange: playerCanJoinLocalCount === 1,
    };
  });
}


export function buildCoachPrompt(request: CoachInferenceRequest, knowledge?: MatchKnowledge): string {
  const { state, previousState, trigger, currentPlan } = request;
  const allies = state.visibleMinimapHeroes.filter((hero) => hero.team === state.me.team && hero.internalName !== state.me.internalName);
  const enemies = state.visibleMinimapHeroes.filter((hero) => state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team);
  const enemyLanes = Object.fromEntries(
    (["top", "mid", "bottom"] as const).map((lane) => [
      lane,
      enemies.filter((hero) => hero.lane === lane).map((hero) => cleanName(hero.name)),
    ]),
  );
  if (state.draft) {
    const alliedPicks = state.draft.picks.filter((entry) => entry.team === state.me.team).map((entry) => entry.hero);
    const enemyPicks = state.draft.picks.filter((entry) => entry.team !== state.me.team).map((entry) => entry.hero);
    const draftContext = {
      requestId: request.requestId,
      stateVersion: state.version,
      trigger: {
        priority: trigger.priority,
        reason: trigger.reason,
        events: eventFacts(trigger.events),
      },
      localTeam: state.me.team,
      selectedHero: state.me.hero === "unselected" ? null : state.me.hero,
      currentRecommendation: currentPlan?.action,
      activeTeam: state.draft.activeTeam,
      isPickPhase: state.draft.isPick,
      remainingSeconds: state.draft.remainingSeconds,
      bonusSeconds: {
        radiant: state.draft.radiantBonusSeconds,
        dire: state.draft.direBonusSeconds,
      },
      alliedPicks,
      enemyPicks,
      bans: state.draft.bans.map((entry) => entry.hero),
      matchKnowledge: knowledge,
    };
    const localTurn = state.draft.activeTeam === state.me.team;
    const action = localTurn && state.draft.isPick === false ? "ban" : "pick";
    return `DRAFT MODE\n${JSON.stringify(draftContext)}\nRecommend the best available hero to ${action} now. Keep the current recommendation when the draft has not materially changed. Set threat, opportunity, and itemPlan to null. Return only the required JSON object.`;
  }

  const position = state.me.position;

  const context = {
    requestId: request.requestId,
    stateVersion: state.version,
    trigger: {
      priority: trigger.priority,
      reason: trigger.reason,
      events: eventFacts(trigger.events),
    },
    roleContext: {
      heroRolePriors: knowledge?.heroes.find((hero) => hero.relation === "self")?.roles ?? [],
      assignedRole: null,
    },
    currentPlan: currentPlan ?? null,
    match: {
      id: state.map.matchId ?? "unknown",
      gameTime: state.map.gameTime,
      clockTime: state.map.clockTime,
      state: state.map.state,
      paused: state.map.paused,
      daytime: state.map.isDaytime,
      score: [state.map.radiantScore, state.map.direScore],
    },
    progression: progressionFacts(state),
    me: {
      hero: state.me.hero,
      team: state.me.team,
      level: state.me.level,
      alive: state.me.alive,
      respawnSeconds: state.me.respawnSeconds,
      hp: `${Math.round(state.me.hpPct)}% (${state.me.hp}/${state.me.maxHp})`,
      mana: `${Math.round(state.me.manaPct)}% (${state.me.mana}/${state.me.maxMana})`,
      position: position ? { x: Math.round(position.x), y: Math.round(position.y) } : null,
      lane: state.me.lane ?? null,
      statuses: state.me.statuses,
      gold: state.me.gold,
      netWorth: state.me.netWorth,
      score: {
        kills: state.me.kills,
        deaths: state.me.deaths,
        assists: state.me.assists,
        lastHits: state.me.lastHits,
        denies: state.me.denies,
        killStreak: state.me.killStreak,
      },
      economy: {
        gpm: state.me.gpm,
        xpm: state.me.xpm,
        heroDamage: state.me.heroDamage,
      },
      buyback: { cost: state.me.buybackCost, cooldown: state.me.buybackCooldownSeconds },
      upgrades: {
        aghanimsScepter: state.me.hasAghanimScepter,
        aghanimsShard: state.me.hasAghanimShard,
        permanentBuffs: state.me.permanentBuffs.map((buff) => ({ name: cleanName(buff.name), stacks: buff.stacks })),
      },
      items: state.me.items.map((item) => ({
        name: cleanName(item.name),
        ownerPath: item.ownerPath,
        slot: item.slot,
        ready: item.canCast,
        passive: item.passive,
        cooldown: item.cooldownSeconds,
        maxCooldown: item.maxCooldownSeconds,
        charges: item.charges,
      })),
      abilities: state.me.abilities.map((ability) => ({
        name: cleanName(ability.name),
        level: ability.level,
        ready: ability.canCast,
        passive: ability.passive,
        cooldown: ability.cooldownSeconds,
        maxCooldown: ability.maxCooldownSeconds,
        charges: ability.charges,
        ultimate: ability.ultimate,
      })),
    },
    spatial: {
      visibleEnemyLanes: enemyLanes,
      enemies: enemies.map((hero) => ({
        name: cleanName(hero.name),
        lane: hero.lane ?? null,
        distanceFromPlayer: distanceFromPlayer(state, hero),
        position: hero.x === undefined || hero.y === undefined ? null : { x: Math.round(hero.x), y: Math.round(hero.y) },
      })),
      allies: allies.map((hero) => ({
        name: cleanName(hero.name),
        lane: hero.lane ?? null,
        distanceFromPlayer: distanceFromPlayer(state, hero),
        position: hero.x === undefined || hero.y === undefined ? null : { x: Math.round(hero.x), y: Math.round(hero.y) },
      })),
      rotationReads: rotationReads(state, enemies, allies),
      confirmedEnemyDeaths: state.recentEnemyDeaths.filter((death) => death.confirmedDead).length,
    },
    laneSafety: {
      lane: state.laneSafety.lane ?? null,
      alliedCreepsWithin1800: state.laneSafety.alliedCreepsNearby,
      enemyCreepsWithin1800: state.laneSafety.enemyCreepsNearby,
      nearestAlliedCreepDistance: state.laneSafety.nearestAlliedCreepDistance ?? null,
      nearestEnemyCreepDistance: state.laneSafety.nearestEnemyCreepDistance ?? null,
      nearestAlliedTower: state.laneSafety.nearestAlliedTower
        ? {
          lane: state.laneSafety.nearestAlliedTower.lane ?? null,
          distance: state.laneSafety.nearestAlliedTower.distance,
        }
        : null,
      nearestEnemyTower: state.laneSafety.nearestEnemyTower
        ? {
          lane: state.laneSafety.nearestEnemyTower.lane ?? null,
          distance: state.laneSafety.nearestEnemyTower.distance,
        }
        : null,
      enemyTeleportThreat: state.laneSafety.enemyTeleportThreat,
      towerDiveRisk: state.laneSafety.towerDiveRisk,
      unsupportedPush: state.laneSafety.unsupportedPush,
    },
    awareness: {
      enemyLife: state.knownEnemies.map((enemy) => ({
        name: cleanName(enemy.name),
        state: enemy.lifeState,
        confidence: enemy.lifeStateConfidence ?? null,
        deathSecondsAgo: enemy.deathSecondsAgo === undefined ? null : Math.round(enemy.deathSecondsAgo),
        confirmedDeadForSeconds: enemy.lifeState === "dead"
          && enemy.confirmedDeadUntilClockTime !== undefined
          && state.map.clockTime !== undefined
          ? Math.max(0, Math.round(enemy.confirmedDeadUntilClockTime - state.map.clockTime))
          : 0,
      })),
      recentEnemyDeaths: state.recentEnemyDeaths.map((death) => ({
        hero: death.hero ? cleanName(death.hero) : null,
        playerId: death.playerId,
        secondsAgo: Math.round(death.secondsAgo),
        confirmedDead: death.confirmedDead,
        association: death.association,
      })),
      missingEnemies: state.knownEnemies
        .filter((enemy) => !enemy.visible && enemy.lifeState !== "dead")
        .map((enemy) => ({
          name: cleanName(enemy.name),
          missingSeconds: enemy.missingSeconds === undefined ? null : Math.round(enemy.missingSeconds),
          lastSeenClockTime: enemy.lastSeenClockTime === undefined ? null : Math.round(enemy.lastSeenClockTime),
          lastPosition: enemy.lastPosition
            ? { x: Math.round(enemy.lastPosition.x), y: Math.round(enemy.lastPosition.y) }
            : null,
          lastLane: enemy.lastLane ?? null,
        })),
    },
    changedSincePreviousGsi: changedFacts(previousState, state),
    combatReadiness: request.combatReadiness ?? null,
    matchKnowledge: knowledge,
  };

  return `LIVE MODE\n${JSON.stringify(context)}\nChoose the local player's highest-win-chance course. Explicitly decide TP/rotate/fight versus farm using rotationReads, confirmed enemy deaths, combat readiness, and laneSafety. Do not default to ignore. Treat enemyTeleportThreat, towerDiveRisk, or unsupportedPush as concrete push risks. Add one lethal active threat, one honestly conditional window, and one next item not already owned. Return NO_CHANGE with empty speak if the retained plan remains best. Return only the required JSON object.`;
}

export function buildCombatReadinessPrompt(request: CoachInferenceRequest, knowledge?: MatchKnowledge): string {
  if (request.state.draft) throw new Error("Combat readiness is unavailable during draft");
  const { state } = request;
  const visibleHeroes = state.visibleMinimapHeroes
    .filter((hero) => hero.internalName !== state.me.internalName)
    .map((hero) => ({
      name: cleanName(hero.name),
      relation: state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team ? "enemy" : "ally",
      lane: hero.lane ?? null,
      distanceFromPlayer: distanceFromPlayer(state, hero),
    }));
  const previous = request.previousState;
  const previousSnapshot = previous ? {
    alive: previous.me.alive,
    hpPercent: Math.round(previous.me.hpPct),
    manaPercent: Math.round(previous.me.manaPct),
    statuses: previous.me.statuses,
    lane: previous.me.lane ?? null,
    position: previous.me.position
      ? { x: Math.round(previous.me.position.x), y: Math.round(previous.me.position.y) }
      : null,
    visibleEnemies: previous.visibleMinimapHeroes
      .filter((hero) => previous.me.team !== undefined && hero.team !== undefined && hero.team !== previous.me.team)
      .map((hero) => ({
        name: cleanName(hero.name),
        distanceFromPlayer: distanceFromPlayer(previous, hero),
      })),
  } : null;
  const facts = {
    requestId: request.requestId,
    clockTime: state.map.clockTime,
    hero: state.me.hero,
    progression: progressionFacts(state),
    level: state.me.level,
    alive: state.me.alive,
    respawnSeconds: state.me.respawnSeconds,
    hp: { current: state.me.hp, max: state.me.maxHp, percent: Math.round(state.me.hpPct) },
    mana: { current: state.me.mana, max: state.me.maxMana, percent: Math.round(state.me.manaPct) },
    statuses: state.me.statuses,
    economy: {
      gold: state.me.gold,
      netWorth: state.me.netWorth,
      gpm: state.me.gpm,
      xpm: state.me.xpm,
      heroDamage: state.me.heroDamage,
    },
    score: {
      kills: state.me.kills,
      deaths: state.me.deaths,
      assists: state.me.assists,
      lastHits: state.me.lastHits,
      denies: state.me.denies,
      killStreak: state.me.killStreak,
    },
    buyback: { cost: state.me.buybackCost, cooldown: state.me.buybackCooldownSeconds },
    upgrades: {
      aghanimsScepter: state.me.hasAghanimScepter,
      aghanimsShard: state.me.hasAghanimShard,
      permanentBuffs: state.me.permanentBuffs.map((buff) => ({ name: cleanName(buff.name), stacks: buff.stacks })),
    },
    items: state.me.items.map((item) => ({
      name: cleanName(item.name),
      ownerPath: item.ownerPath,
      slot: item.slot,
      ready: item.canCast,
      passive: item.passive,
      cooldown: item.cooldownSeconds,
      maxCooldown: item.maxCooldownSeconds,
      charges: item.charges,
    })),
    abilities: state.me.abilities.map((ability) => ({
      name: cleanName(ability.name),
      level: ability.level,
      ready: ability.canCast,
      passive: ability.passive,
      cooldown: ability.cooldownSeconds,
      maxCooldown: ability.maxCooldownSeconds,
      charges: ability.charges,
      ultimate: ability.ultimate,
    })),
    visibleHeroes,
    rotationReads: rotationReads(
      state,
      state.visibleMinimapHeroes.filter((hero) => state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team),
      state.visibleMinimapHeroes.filter((hero) => hero.team === state.me.team && hero.internalName !== state.me.internalName),
    ),
    laneSafety: state.laneSafety,
    previousSnapshot,
    enemyLife: state.knownEnemies.map((enemy) => ({
      name: cleanName(enemy.name),
      state: enemy.lifeState,
      confidence: enemy.lifeStateConfidence ?? null,
      deathSecondsAgo: enemy.deathSecondsAgo === undefined ? null : Math.round(enemy.deathSecondsAgo),
    })),
    recentEnemyDeaths: state.recentEnemyDeaths.map((death) => ({
      hero: death.hero ? cleanName(death.hero) : null,
      secondsAgo: Math.round(death.secondsAgo),
      confirmedDead: death.confirmedDead,
      association: death.association,
    })),
    missingEnemies: state.knownEnemies.filter((enemy) => !enemy.visible && enemy.lifeState !== "dead").map((enemy) => ({
      name: cleanName(enemy.name),
      missingSeconds: enemy.missingSeconds === undefined ? null : Math.round(enemy.missingSeconds),
      lastLane: enemy.lastLane ?? null,
    })),
    trigger: { reason: request.trigger.reason, events: eventFacts(request.trigger.events) },
    currentPlan: request.currentPlan ?? null,
    matchKnowledge: knowledge,
  };
  return `LIVE COMBAT READINESS\n${JSON.stringify(facts)}\nJudge current self readiness and whether supplied local numbers support joining a fight. Enemy levels are unknown; obey progression and scale threats to plausible learned spells. Choose at most one conditional target among alive enemies visible within 2,500 units, and review a death only when supported. Return only the required JSON object.`;
}
