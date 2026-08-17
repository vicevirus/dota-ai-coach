import { setTimeout as delay } from "node:timers/promises";
import type { CombatTape, CombatTapeEvent } from "./combat-tape.ts";

export type ReplayPerspective = "radiant" | "dire" | "omniscient";

export interface ReplayPlaybackOptions {
  speed: number;
  perspective: ReplayPerspective;
  maximumDelayMs: number;
}

const defaultOptions: ReplayPlaybackOptions = {
  speed: 0,
  perspective: "omniscient",
  maximumDelayMs: 250,
};

function visibleFrom(event: CombatTapeEvent, perspective: ReplayPerspective): boolean {
  if (perspective === "omniscient") return true;
  return perspective === "radiant" ? event.visibleRadiant : event.visibleDire;
}

export async function playCombatTape(
  tape: CombatTape,
  onEvent: (event: CombatTapeEvent) => void | Promise<void>,
  options: Partial<ReplayPlaybackOptions> = {},
): Promise<{ played: number; hidden: number; durationSeconds: number }> {
  const settings = { ...defaultOptions, ...options };
  if (settings.speed < 0 || !Number.isFinite(settings.speed)) {
    throw new RangeError(`Replay speed must be zero or a finite positive number: ${settings.speed}`);
  }

  let played = 0;
  let hidden = 0;
  let previousTime = tape.events[0]?.timeSeconds ?? 0;
  const firstTime = previousTime;
  let lastTime = previousTime;

  for (const event of tape.events) {
    if (settings.speed > 0) {
      const virtualDelayMs = Math.max(0, event.timeSeconds - previousTime) * 1_000 / settings.speed;
      if (virtualDelayMs > 0) await delay(Math.min(virtualDelayMs, settings.maximumDelayMs));
    }
    previousTime = event.timeSeconds;
    lastTime = event.timeSeconds;

    if (!visibleFrom(event, settings.perspective)) {
      hidden++;
      continue;
    }

    await onEvent(event);
    played++;
  }

  return {
    played,
    hidden,
    durationSeconds: Math.max(0, lastTime - firstTime),
  };
}
