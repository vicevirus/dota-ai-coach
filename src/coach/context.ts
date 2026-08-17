import type { DetectedGameEvent } from "../events/types.ts";
import type { SemanticGameState } from "../state/normalize.ts";
import type { MatchKnowledge } from "../knowledge/store.ts";
import type { CoachInferenceRequest } from "./types.ts";

export const liveCoachSystemPrompt = `You are a quiet, high-value Dota 2 coach for the local player.
Make Dota decisions from supplied facts only. Code detects changes and calculates facts. MATCH KNOWLEDGE is extracted from the installed current-patch game files; prefer it over older model memory for hero, item, and mechanic facts.
In MACRO COACH mode, prioritize map movement, safe and unsafe areas, farm versus fight, objectives, missing killers, enemy initiation threats, and the one spell or timing most likely to punish the player's position. Name the threatening hero and what they can do when known. Do not coach last hits, routine movement, ability combos, targeting sequences, or mechanical micro.
In URGENT THREAT mode, give one short survival warning about the immediate danger. Do not give a combo.
Speak only when the plan or material threat changed. Otherwise return NO_CHANGE with an empty speak field.
During DRAFT MODE, recommend one draft action from shown picks and bans. Never recommend an already picked or banned hero.
Never invent visibility, cooldown, item, location, draft, or timing facts. Absent facts are unknown.
Return exactly one JSON object and no markdown:
{"decision":"NO_CHANGE|ACT|WARNING|FIGHT|OBJECTIVE","action":"concise macro plan or threat response","speak":"short useful threat or macro instruction","horizonSeconds":1-180,"urgency":"low|normal|high|critical"}
For urgent threats, speak is at most 8 words. Otherwise speak is at most 16 words.`;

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

  const beforeVisible = new Set(previous.visibleMinimapHeroes.map((hero) => `${hero.team}:${hero.name}`));
  const afterVisible = new Set(current.visibleMinimapHeroes.map((hero) => `${hero.team}:${hero.name}`));
  for (const hero of afterVisible) if (!beforeVisible.has(hero)) changes.push(`${hero.split(":").slice(1).join(":")} appeared`);
  for (const hero of beforeVisible) if (!afterVisible.has(hero)) changes.push(`${hero.split(":").slice(1).join(":")} disappeared`);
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

export function buildCoachPrompt(request: CoachInferenceRequest, knowledge?: MatchKnowledge): string {
  const { state, previousState, trigger, currentPlan } = request;
  const allies = state.visibleMinimapHeroes.filter((hero) => hero.team === state.me.team);
  const enemies = state.visibleMinimapHeroes.filter((hero) => state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team);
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
    return `DRAFT MODE\n${JSON.stringify(draftContext)}\nRecommend the best available hero to ${action} now. Keep the current recommendation when the draft has not materially changed. Return only the required JSON object.`;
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
    me: {
      hero: state.me.hero,
      team: state.me.team,
      level: state.me.level,
      alive: state.me.alive,
      respawnSeconds: state.me.respawnSeconds,
      hp: `${Math.round(state.me.hpPct)}% (${state.me.hp}/${state.me.maxHp})`,
      mana: `${Math.round(state.me.manaPct)}% (${state.me.mana}/${state.me.maxMana})`,
      position: position ? { x: Math.round(position.x), y: Math.round(position.y) } : null,
      statuses: state.me.statuses,
      gold: state.me.gold,
      netWorth: state.me.netWorth,
      score: { kills: state.me.kills, deaths: state.me.deaths, assists: state.me.assists, lastHits: state.me.lastHits },
      items: state.me.items.map((item) => ({ name: cleanName(item.name), cooldown: item.cooldownSeconds, charges: item.charges })),
      abilities: state.me.abilities.map((ability) => ({
        name: cleanName(ability.name),
        level: ability.level,
        ready: ability.canCast,
        cooldown: ability.cooldownSeconds,
        charges: ability.charges,
        ultimate: ability.ultimate,
      })),
    },
    visible: {
      enemies: enemies.map((hero) => ({ name: cleanName(hero.name), x: hero.x, y: hero.y })),
      allies: allies.map((hero) => ({ name: cleanName(hero.name), x: hero.x, y: hero.y })),
    },
    changedSincePreviousGsi: changedFacts(previousState, state),
    matchKnowledge: knowledge,
  };

  const mode = trigger.priority === "P0" || trigger.priority === "P1" ? "URGENT THREAT" : "MACRO COACH";
  return `${mode}\n${JSON.stringify(context)}\nGive the best macro plan and most relevant enemy threat. Return NO_CHANGE with empty speak if neither materially changed. Return only the required JSON object.`;
}
