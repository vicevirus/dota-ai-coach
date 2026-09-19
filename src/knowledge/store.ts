import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { SemanticGameState } from "../state/normalize.ts";

const stringListSchema = z.array(z.string());
const mechanicAbilitySchema = z.object({
  slot: z.number(),
  name: z.string(),
  ultimate: z.boolean(),
  innate: z.boolean(),
  behavior: z.string().optional(),
  damageType: z.string().optional(),
  piercesImmunity: z.string().optional(),
  dispellable: z.string().optional(),
  cooldown: z.string().optional(),
  castRange: z.string().optional(),
  tags: z.array(z.string()),
  description: z.string().optional(),
});
const mechanicsListSchema = z.array(mechanicAbilitySchema);

interface HeroRow {
  internal_name: string;
  display_name: string;
  primary_attribute: string | null;
  attack_type: string | null;
  roles_json: string;
  threat_tags_json: string;
  context_json: string;
}

interface ItemRow {
  internal_name: string;
  display_name: string;
  cost: number | null;
  description: string | null;
  cooldown: string | null;
  mana_cost: string | null;
  mechanic_tags_json: string;
}

interface PopularItemRow extends ItemRow {
  hero_internal_name: string;
  rank: number;
}

interface PatchRow {
  patch: string;
  client_version: number;
  build_id: number;
  source_sha256: string;
}

export interface AbilityKnowledge {
  name: string;
  ultimate: boolean;
  innate: boolean;
  damageType?: string;
  piercesImmunity?: string;
  dispellable?: string;
  cooldown?: string;
  castRange?: string;
  tags: string[];
  description?: string;
}

export interface HeroKnowledge {
  name: string;
  internalName: string;
  relation: "self" | "ally" | "enemy" | "banned";
  primaryAttribute?: string;
  attackType?: string;
  roles: string[];
  threatTags: string[];
  abilities: AbilityKnowledge[];
}

export interface ItemKnowledge {
  name: string;
  cost?: number;
  cooldown?: string;
  manaCost?: string;
  tags: string[];
  description?: string;
}

export interface ItemCandidateKnowledge {
  internalName: string;
  name: string;
  rank: number;
  cost?: number;
  tags: string[];
  description?: string;
}

export interface DraftHeroCandidate {
  name: string;
  internalName: string;
  roles: string[];
  threatTags: string[];
}

export interface MatchKnowledge {
  patch: string;
  clientVersion: number;
  buildId: number;
  heroes: HeroKnowledge[];
  items: ItemKnowledge[];
  itemCandidates: ItemCandidateKnowledge[];
}

interface StoredHeroKnowledge extends Omit<HeroKnowledge, "relation"> {}
interface StoredItemKnowledge extends ItemKnowledge { internalName: string }
interface StoredItemCandidate extends ItemCandidateKnowledge {}

function normalizedKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/^npc_dota_hero_/, "")
    .replace(/^item_/, "")
    .replace(/[^a-z0-9]+/g, "");
}

function compactDescription(value: string | undefined, maximum = 220): string | undefined {
  if (!value) return undefined;
  const clean = value.replace(/%[^%]+%/g, "value").replace(/\s+/g, " ").trim();
  return clean.length <= maximum ? clean : `${clean.slice(0, maximum - 1).trimEnd()}…`;
}

function optionalText(value: string | null): string | undefined {
  return value ?? undefined;
}

export class DotaKnowledgeStore {
  readonly #database: Database;
  readonly #heroes = new Map<string, StoredHeroKnowledge>();
  readonly #heroList: StoredHeroKnowledge[] = [];
  readonly #items = new Map<string, StoredItemKnowledge>();
  readonly #popularItems = new Map<string, StoredItemCandidate[]>();
  readonly patch: PatchRow;

  private constructor(database: Database, patch: PatchRow) {
    this.#database = database;
    this.patch = patch;

    const heroRows = database.query<HeroRow, []>(`
      SELECT h.internal_name, h.display_name, h.primary_attribute, h.attack_type, h.roles_json,
             hm.threat_tags_json, hm.context_json
      FROM heroes h JOIN hero_mechanics hm ON hm.hero_id = h.id
    `).all();
    for (const row of heroRows) {
      const mechanics = mechanicsListSchema.parse(JSON.parse(row.context_json));
      const hero: StoredHeroKnowledge = {
        name: row.display_name,
        internalName: row.internal_name,
        primaryAttribute: optionalText(row.primary_attribute),
        attackType: optionalText(row.attack_type),
        roles: stringListSchema.parse(JSON.parse(row.roles_json)),
        threatTags: stringListSchema.parse(JSON.parse(row.threat_tags_json)),
        abilities: mechanics.map((ability) => ({
          name: ability.name,
          ultimate: ability.ultimate,
          innate: ability.innate,
          damageType: ability.damageType,
          piercesImmunity: ability.piercesImmunity,
          dispellable: ability.dispellable,
          cooldown: ability.cooldown,
          castRange: ability.castRange,
          tags: ability.tags,
          description: compactDescription(ability.description),
        })),
      };
      this.#heroList.push(hero);
      this.#heroes.set(normalizedKey(row.internal_name), hero);
      this.#heroes.set(normalizedKey(row.display_name), hero);
    }

    const itemRows = database.query<ItemRow, []>(`
      SELECT internal_name, display_name, cost, description, cooldown, mana_cost, mechanic_tags_json FROM items
    `).all();
    for (const row of itemRows) {
      const item: StoredItemKnowledge = {
        internalName: row.internal_name,
        name: row.display_name,
        cost: row.cost ?? undefined,
        cooldown: optionalText(row.cooldown),
        manaCost: optionalText(row.mana_cost),
        tags: stringListSchema.parse(JSON.parse(row.mechanic_tags_json)),
        description: compactDescription(optionalText(row.description), 180),
      };
      this.#items.set(normalizedKey(row.internal_name), item);
      this.#items.set(normalizedKey(row.display_name), item);
    }

    const popularRows = database.query<PopularItemRow, []>(`
      SELECT h.internal_name AS hero_internal_name, hpi.rank, i.internal_name, i.display_name,
             i.cost, i.description, i.cooldown, i.mana_cost, i.mechanic_tags_json
      FROM hero_popular_items hpi
      JOIN heroes h ON h.id = hpi.hero_id
      JOIN items i ON i.id = hpi.item_id
      ORDER BY h.internal_name, hpi.rank
    `).all();
    for (const row of popularRows) {
      const key = normalizedKey(row.hero_internal_name);
      const candidates = this.#popularItems.get(key) ?? [];
      candidates.push({
        internalName: row.internal_name,
        name: row.display_name,
        rank: row.rank,
        cost: row.cost ?? undefined,
        tags: stringListSchema.parse(JSON.parse(row.mechanic_tags_json)),
        description: compactDescription(optionalText(row.description), 180),
      });
      this.#popularItems.set(key, candidates);
    }
  }

  static open(path = process.env.DOTA_KNOWLEDGE_DB ?? resolve("data", "dota-knowledge.sqlite")): DotaKnowledgeStore {
    if (!existsSync(path)) throw new Error(`Dota knowledge database not found at ${path}. Run \`bun run knowledge:update\`.`);
    const database = new Database(path, { readonly: true, strict: true });
    try {
      const patch = database.query<PatchRow, []>(`
        SELECT patch, client_version, build_id, source_sha256 FROM patches ORDER BY released_at DESC LIMIT 1
      `).get();
      if (!patch) throw new Error("Dota knowledge database contains no patch metadata");
      return new DotaKnowledgeStore(database, patch);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  availableDraftHeroes(state: SemanticGameState): DraftHeroCandidate[] {
    const unavailable = new Set<string>();
    for (const entry of [...(state.draft?.picks ?? []), ...(state.draft?.bans ?? [])]) {
      unavailable.add(normalizedKey(entry.internalName ?? entry.hero));
    }
    return this.#heroList
      .filter((hero) => !unavailable.has(normalizedKey(hero.internalName)))
      .map(({ name, internalName, roles, threatTags }) => ({ name, internalName, roles, threatTags }));
  }

  contextFor(state: SemanticGameState): MatchKnowledge {
    const heroes: HeroKnowledge[] = [];
    const seen = new Set<string>();
    const addHero = (name: string, relation: HeroKnowledge["relation"]): void => {
      const stored = this.#heroes.get(normalizedKey(name));
      if (!stored || seen.has(stored.internalName)) return;
      seen.add(stored.internalName);
      const abilities = !state.draft && relation === "ally"
        ? stored.abilities.map(({ name: abilityName, ultimate, innate, tags }) => ({ name: abilityName, ultimate, innate, tags }))
        : stored.abilities;
      heroes.push({ ...stored, abilities, relation });
    };

    addHero(state.me.internalName || state.me.hero, "self");
    for (const hero of state.visibleMinimapHeroes) {
      const relation = state.me.team !== undefined && hero.team !== undefined && hero.team !== state.me.team ? "enemy" : "ally";
      addHero(hero.name, relation);
    }
    for (const enemy of state.knownEnemies) addHero(enemy.internalName || enemy.name, "enemy");
    if (state.draft) {
      for (const pick of state.draft.picks) addHero(pick.internalName ?? pick.hero, pick.team === state.me.team ? "ally" : "enemy");
      for (const ban of state.draft.bans) addHero(ban.internalName ?? ban.hero, "banned");
    }

    const items = state.me.items.flatMap((stateItem) => {
      const stored = this.#items.get(normalizedKey(stateItem.name));
      return stored ? [{
        name: stored.name,
        cost: stored.cost,
        cooldown: stored.cooldown,
        manaCost: stored.manaCost,
        tags: stored.tags,
        description: stored.description,
      }] : [];
    });

    const carriedItems = new Set(state.me.items.map((item) => normalizedKey(item.name)));
    const itemCandidates = (this.#popularItems.get(normalizedKey(state.me.internalName || state.me.hero)) ?? [])
      .filter((item) => !carriedItems.has(normalizedKey(item.internalName)))
      .slice(0, 12);

    return {
      patch: this.patch.patch,
      clientVersion: this.patch.client_version,
      buildId: this.patch.build_id,
      heroes,
      items,
      itemCandidates,
    };
  }

  close(): void {
    this.#database.close();
  }
}
