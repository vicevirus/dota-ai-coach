import { gsiPayloadSchema, type GsiPayload } from "../gsi/schemas.ts";

const snapshotSections = [
  "auth",
  "provider",
  "map",
  "player",
  "hero",
  "abilities",
  "items",
  "events",
  "buildings",
  "league",
  "draft",
  "wearables",
  "minimap",
  "roshan",
  "couriers",
  "neutralitems",
] as const;

type SnapshotSection = (typeof snapshotSections)[number];
export type RawGameState = Pick<GsiPayload, SnapshotSection>;

export interface RawStateTransition {
  version: number;
  state: Readonly<RawGameState>;
  previousState: Readonly<RawGameState> | undefined;
  previously: Readonly<Record<string, unknown>>;
  added: Readonly<Record<string, unknown>>;
}

export class RawStateStore {
  #current: RawGameState = {};
  #previous: RawGameState | undefined;
  #version = 0;

  get current(): Readonly<RawGameState> {
    return this.#current;
  }

  get previous(): Readonly<RawGameState> | undefined {
    return this.#previous;
  }

  get version(): number {
    return this.#version;
  }

  ingest(input: unknown): RawStateTransition {
    const update = gsiPayloadSchema.parse(input);
    const next: RawGameState = { ...this.#current };

    for (const section of snapshotSections) {
      if (Object.hasOwn(update, section)) {
        Object.assign(next, { [section]: update[section] });
      }
    }

    this.#previous = this.#current;
    this.#current = next;
    this.#version++;

    return {
      version: this.#version,
      state: this.#current,
      previousState: this.#previous,
      previously: update.previously ?? {},
      added: update.added ?? {},
    };
  }

  clear(): void {
    this.#previous = this.#current;
    this.#current = {};
    this.#version++;
  }
}
