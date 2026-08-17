import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { VpkReader } from "vpk-tools";
import * as VDF from "vdf-parser";

interface PatchConfig {
  patch: string;
  releasedAt: string;
  officialUrl: string;
  minimumClientVersion: number;
  minimumBuildId: number;
}

type RecordValue = Record<string, unknown>;

const projectDirectory = resolve(import.meta.dirname, "..");
const patchConfig = JSON.parse(readFileSync(join(projectDirectory, "knowledge", "patch.json"), "utf8")) as PatchConfig;
const outputPath = resolve(process.env.DOTA_KNOWLEDGE_DB ?? join(projectDirectory, "data", "dota-knowledge.sqlite"));
const dotaDirectory = locateDotaDirectory();
const vpkPath = join(dotaDirectory, "pak01_dir.vpk");
const steamInfoPath = join(dotaDirectory, "steam.inf");
const appManifestPath = resolve(dotaDirectory, "..", "..", "..", "..", "appmanifest_570.acf");
const archive = VpkReader.open(vpkPath);
const sourceHash = createHash("sha256");

function locateDotaDirectory(): string {
  const configured = process.env.DOTA_DIR;
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const candidates = [
    configured,
    "C:/Program Files (x86)/Steam/steamapps/common/dota 2 beta/game/dota",
    "C:/Program Files/Steam/steamapps/common/dota 2 beta/game/dota",
    join(home, ".steam", "steam", "steamapps", "common", "dota 2 beta", "game", "dota"),
    join(home, ".local", "share", "Steam", "steamapps", "common", "dota 2 beta", "game", "dota"),
  ].filter((value): value is string => Boolean(value));
  const found = candidates.find((candidate) => existsSync(join(candidate, "pak01_dir.vpk")));
  if (!found) throw new Error("Dota pak01_dir.vpk not found. Set DOTA_DIR to the game/dota directory.");
  return found;
}

function readArchiveText(path: string): string {
  const data = archive.readFile(path);
  sourceHash.update(path).update("\0").update(data);
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString("utf16le");
  return data.toString("utf8").replace(/^\uFEFF/, "");
}

function parseArchiveVdf(path: string): RecordValue {
  const source = readArchiveText(path).replace(/^([ \t]*"[^"\r\n]+"[ \t]*)\r?\n[ \t]*""[ \t]*$/gm, "$1 \"__EMPTY__\"");
  return VDF.parse<RecordValue>(source, { types: false, arrayify: false, conditionals: ["WIN32"] });
}

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  const parsed = Number(text(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function compactText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/\\n/g, " ")
    .replace(/\s+/g, " ")
    .trim() || undefined;
}

function titleFromInternal(name: string): string {
  return name
    .replace(/^npc_dota_hero_/, "")
    .replace(/^item_/, "")
    .split("_")
    .map((part) => part ? `${part[0]!.toUpperCase()}${part.slice(1)}` : part)
    .join(" ");
}

const localized = new Map<string, string>();
for (const path of [
  "resource/localization/dota_english.txt",
  "resource/localization/abilities_english.txt",
  "resource/localization/items_english.txt",
]) {
  const localizationRoot = parseArchiveVdf(path);
  const localizationTokens = object(object(localizationRoot.lang)?.Tokens) ?? {};
  for (const [key, value] of Object.entries(localizationTokens)) localized.set(key.toLowerCase(), text(value) ?? "");
}

function localize(key: string): string | undefined {
  return compactText(localized.get(key.replace(/^#/, "").toLowerCase()));
}

function mechanicTags(name: string, displayName: string, description: string | undefined): string[] {
  const haystack = `${name} ${displayName} ${description ?? ""}`.toLowerCase();
  const rules: Array<[string, RegExp]> = [
    ["stun", /stun|bash/],
    ["root", /root|leash/],
    ["silence", /silenc/],
    ["disarm", /disarm/],
    ["taunt", /taunt|berserker.?s call/],
    ["fear", /fear|terror/],
    ["sleep", /sleep|nightmare/],
    ["hex", /hex/],
    ["break", /breakable|applies break|passives are disabled/],
    ["dispel", /dispel|purge|cleanse/],
    ["save", /heal|damage barrier|invulnerab|cannot die|banish|disjoint/],
    ["mobility", /blink|teleport|dash|leap|charge|knockback|forced movement/],
    ["spell_immunity", /spell immunity|magic immune|debuff immune/],
    ["invisibility", /invisib|smoke/],
    ["vision", /vision|true sight|reveal/],
    ["execute", /execute|instant kill|culling|kill threshold/],
    ["channel", /channel/],
    ["global", /global/],
    ["illusion", /illusion/],
    ["summon", /summon/],
  ];
  return rules.filter(([, pattern]) => pattern.test(haystack)).map(([tag]) => tag);
}

function selectedAbilityData(raw: RecordValue): RecordValue {
  const selectedKeys = [
    "AbilityType", "AbilityBehavior", "AbilityUnitTargetTeam", "AbilityUnitTargetType", "AbilityUnitTargetFlags",
    "AbilityUnitDamageType", "SpellImmunityType", "SpellDispellableType", "AbilityCastPoint", "AbilityCooldown",
    "AbilityManaCost", "AbilityCastRange", "AbilityChannelTime", "AbilityDamage", "AbilityValues", "HasScepterUpgrade",
    "HasShardUpgrade", "Innate", "IsBreakable", "MaxLevel",
  ];
  return Object.fromEntries(selectedKeys.flatMap((key) => raw[key] === undefined ? [] : [[key, raw[key]]]));
}

function selectedHeroData(raw: RecordValue): RecordValue {
  const selectedKeys = [
    "AttributePrimary", "AttackCapabilities", "AttackRange", "AttackRate", "MovementSpeed", "MovementTurnRate",
    "StatusHealth", "StatusHealthRegen", "StatusMana", "StatusManaRegen", "AttributeBaseStrength", "AttributeStrengthGain",
    "AttributeBaseAgility", "AttributeAgilityGain", "AttributeBaseIntelligence", "AttributeIntelligenceGain",
    "AttributeBaseUniversal", "AttributeUniversalGain", "ArmorPhysical", "MagicalResistance", "VisionDaytimeRange",
    "VisionNighttimeRange", "Role", "Rolelevels", "Complexity", "FacetSupport",
  ];
  return Object.fromEntries(selectedKeys.flatMap((key) => raw[key] === undefined ? [] : [[key, raw[key]]]));
}

function selectedItemData(raw: RecordValue): RecordValue {
  const selectedKeys = [
    "ItemCost", "ItemShopTags", "ItemQuality", "ItemAliases", "ItemRecipe", "ItemResult", "ItemRequirements",
    "AbilityBehavior", "AbilityUnitTargetTeam", "AbilityUnitTargetType", "AbilityUnitDamageType", "SpellImmunityType",
    "SpellDispellableType", "AbilityCastPoint", "AbilityCooldown", "AbilityManaCost", "AbilityCastRange", "AbilityValues",
    "ItemInitialCharges", "ItemPermanent", "ItemPurchasable", "ItemIsNeutralDrop", "ItemTier",
  ];
  return Object.fromEntries(selectedKeys.flatMap((key) => raw[key] === undefined ? [] : [[key, raw[key]]]));
}

const heroRoot = object(parseArchiveVdf("scripts/npc/npc_heroes.txt").DOTAHeroes) ?? {};
const heroBase = object(heroRoot.npc_dota_hero_base) ?? {};
const popularItemsRoot = object(parseArchiveVdf("scripts/npc/npc_popular_items.txt").DOTAHeroes) ?? {};
const abilityDefinitions = new Map<string, RecordValue>();
const heroAbilityPaths = archive.files().filter((path) => /^scripts\/npc\/heroes\/npc_dota_hero_[^/]+\.txt$/.test(path)).sort();
for (const path of heroAbilityPaths) {
  const definitions = object(parseArchiveVdf(path).DOTAAbilities) ?? {};
  for (const [name, value] of Object.entries(definitions)) {
    const raw = object(value);
    if (raw) abilityDefinitions.set(name, raw);
  }
}

const itemDefinitions = new Map<string, RecordValue>();
for (const path of ["scripts/npc/items.txt", "scripts/npc/neutral_items.txt"]) {
  const definitions = object(parseArchiveVdf(path).DOTAAbilities) ?? {};
  for (const [name, value] of Object.entries(definitions)) {
    const raw = object(value);
    if (raw) itemDefinitions.set(name, raw);
  }
}
const abilityIdsRoot = object(parseArchiveVdf("scripts/npc/npc_ability_ids.txt").DOTAAbilityIDs);
const itemAbilityIds = object(object(abilityIdsRoot?.ItemAbilities)?.Locked) ?? {};

const steamInfo = Object.fromEntries(readFileSync(steamInfoPath, "utf8").split(/\r?\n/).flatMap((line) => {
  const separator = line.indexOf("=");
  return separator > 0 ? [[line.slice(0, separator), line.slice(separator + 1)]] : [];
}));
const appManifest = existsSync(appManifestPath) ? VDF.parse<RecordValue>(readFileSync(appManifestPath, "utf8"), { types: false, arrayify: false }) : {};
const buildId = numberValue(object(appManifest.AppState)?.buildid);
const clientVersion = numberValue(steamInfo.ClientVersion);
if ((clientVersion ?? 0) < patchConfig.minimumClientVersion || (buildId ?? 0) < patchConfig.minimumBuildId) {
  throw new Error(`Installed Dota build is older than ${patchConfig.patch}: client=${clientVersion}, build=${buildId}`);
}

mkdirSync(dirname(outputPath), { recursive: true });
rmSync(outputPath, { force: true });
const db = new Database(outputPath, { create: true, strict: true });
db.exec(`
  PRAGMA journal_mode = DELETE;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE patches (
    patch TEXT PRIMARY KEY,
    released_at TEXT NOT NULL,
    official_url TEXT NOT NULL,
    client_version INTEGER NOT NULL,
    build_id INTEGER NOT NULL,
    source_revision INTEGER NOT NULL,
    version_date TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    source_sha256 TEXT NOT NULL
  );
  CREATE TABLE heroes (
    id INTEGER PRIMARY KEY,
    internal_name TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    primary_attribute TEXT,
    attack_type TEXT,
    roles_json TEXT NOT NULL,
    stats_json TEXT NOT NULL,
    patch TEXT NOT NULL REFERENCES patches(patch)
  );
  CREATE TABLE abilities (
    internal_name TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    description TEXT,
    behavior TEXT,
    damage_type TEXT,
    spell_immunity TEXT,
    dispellable TEXT,
    cooldown TEXT,
    mana_cost TEXT,
    cast_range TEXT,
    is_ultimate INTEGER NOT NULL,
    is_innate INTEGER NOT NULL,
    is_breakable INTEGER NOT NULL,
    mechanic_tags_json TEXT NOT NULL,
    mechanics_json TEXT NOT NULL,
    patch TEXT NOT NULL REFERENCES patches(patch)
  );
  CREATE TABLE hero_abilities (
    hero_id INTEGER NOT NULL REFERENCES heroes(id),
    ability_name TEXT NOT NULL REFERENCES abilities(internal_name),
    slot INTEGER NOT NULL,
    PRIMARY KEY (hero_id, ability_name)
  );
  CREATE TABLE hero_mechanics (
    hero_id INTEGER PRIMARY KEY REFERENCES heroes(id),
    threat_tags_json TEXT NOT NULL,
    context_json TEXT NOT NULL,
    patch TEXT NOT NULL REFERENCES patches(patch)
  );
  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    internal_name TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    cost INTEGER,
    quality TEXT,
    description TEXT,
    cooldown TEXT,
    mana_cost TEXT,
    mechanic_tags_json TEXT NOT NULL,
    mechanics_json TEXT NOT NULL,
    patch TEXT NOT NULL REFERENCES patches(patch)
  );
  CREATE TABLE hero_popular_items (
    hero_id INTEGER NOT NULL REFERENCES heroes(id),
    item_id INTEGER NOT NULL REFERENCES items(id),
    rank INTEGER NOT NULL CHECK(rank > 0),
    patch TEXT NOT NULL REFERENCES patches(patch),
    PRIMARY KEY (hero_id, item_id)
  );
  CREATE INDEX hero_abilities_name ON hero_abilities(ability_name);
  CREATE INDEX heroes_display_name ON heroes(display_name COLLATE NOCASE);
  CREATE INDEX items_display_name ON items(display_name COLLATE NOCASE);
  CREATE INDEX hero_popular_items_rank ON hero_popular_items(hero_id, rank);
`);

const generatedAt = new Date().toISOString();
const patchInsert = db.prepare(`INSERT INTO patches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const heroInsert = db.prepare(`INSERT INTO heroes VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const abilityInsert = db.prepare(`INSERT INTO abilities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const heroAbilityInsert = db.prepare(`INSERT INTO hero_abilities VALUES (?, ?, ?)`);
const heroMechanicsInsert = db.prepare(`INSERT INTO hero_mechanics VALUES (?, ?, ?, ?)`);
const itemInsert = db.prepare(`INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const popularItemInsert = db.prepare(`INSERT INTO hero_popular_items VALUES (?, ?, ?, ?)`);

const heroRows: Array<{ id: number; name: string; displayName: string; raw: RecordValue; abilityNames: Array<{ name: string; slot: number }> }> = [];
for (const [name, value] of Object.entries(heroRoot).sort(([left], [right]) => left.localeCompare(right))) {
  if (!name.startsWith("npc_dota_hero_") || name === "npc_dota_hero_base" || name === "npc_dota_hero_target_dummy") continue;
  const own = object(value);
  if (!own) continue;
  const id = numberValue(own.HeroID);
  if (!id || id < 1) continue;
  const raw = { ...heroBase, ...own };
  const abilityNames = Object.entries(raw)
    .flatMap(([key, abilityName]) => {
      const match = /^Ability(\d+)$/.exec(key);
      const ability = text(abilityName);
      return match && ability && ability !== "generic_hidden" && ability !== "attribute_bonus" && !ability.startsWith("special_bonus_")
        ? [{ name: ability, slot: Number.parseInt(match[1]!, 10) }]
        : [];
    })
    .sort((left, right) => left.slot - right.slot);
  heroRows.push({ id, name, displayName: localize(name) ?? titleFromInternal(name), raw, abilityNames });
}

const referencedAbilities = new Set(heroRows.flatMap((hero) => hero.abilityNames.map((entry) => entry.name)));
const abilityRows = [...abilityDefinitions.entries()]
  .filter(([name]) => referencedAbilities.has(name))
  .map(([name, raw]) => {
    const displayName = localize(`DOTA_Tooltip_ability_${name}`) ?? titleFromInternal(name);
    const description = localize(`DOTA_Tooltip_ability_${name}_Description`);
    const mechanics = selectedAbilityData(raw);
    return {
      name,
      displayName,
      description,
      raw,
      mechanics,
      tags: mechanicTags(name, displayName, description),
    };
  })
  .sort((left, right) => left.name.localeCompare(right.name));
const availableAbilities = new Set(abilityRows.map((ability) => ability.name));
const itemIds = new Map<string, number>();
const heroesByName = new Map(heroRows.map((hero) => [hero.name, hero]));

const transaction = db.transaction(() => {
  patchInsert.run(
    patchConfig.patch,
    patchConfig.releasedAt,
    patchConfig.officialUrl,
    clientVersion ?? 0,
    buildId ?? 0,
    numberValue(steamInfo.SourceRevision) ?? 0,
    steamInfo.VersionDate ?? "unknown",
    generatedAt,
    "pending",
  );

  for (const hero of heroRows) {
    const roles = (text(hero.raw.Role) ?? "").split(",").map((role) => role.trim()).filter(Boolean);
    heroInsert.run(
      hero.id,
      hero.name,
      hero.displayName,
      text(hero.raw.AttributePrimary),
      text(hero.raw.AttackCapabilities),
      JSON.stringify(roles),
      JSON.stringify(selectedHeroData(hero.raw)),
      patchConfig.patch,
    );
  }

  for (const ability of abilityRows) {
    abilityInsert.run(
      ability.name,
      ability.displayName,
      ability.description ?? null,
      text(ability.raw.AbilityBehavior) ?? null,
      text(ability.raw.AbilityUnitDamageType) ?? null,
      text(ability.raw.SpellImmunityType) ?? null,
      text(ability.raw.SpellDispellableType) ?? null,
      text(ability.raw.AbilityCooldown) ?? null,
      text(ability.raw.AbilityManaCost) ?? null,
      text(ability.raw.AbilityCastRange) ?? null,
      text(ability.raw.AbilityType)?.includes("ULTIMATE") ? 1 : 0,
      text(ability.raw.Innate) === "1" ? 1 : 0,
      text(ability.raw.IsBreakable) === "1" ? 1 : 0,
      JSON.stringify(ability.tags),
      JSON.stringify(ability.mechanics),
      patchConfig.patch,
    );
  }

  const abilityByName = new Map(abilityRows.map((ability) => [ability.name, ability]));
  for (const hero of heroRows) {
    const linked = hero.abilityNames.filter((ability) => availableAbilities.has(ability.name));
    for (const ability of linked) heroAbilityInsert.run(hero.id, ability.name, ability.slot);
    const contexts = linked.flatMap(({ name, slot }) => {
      const ability = abilityByName.get(name);
      if (!ability) return [];
      return [{
        slot,
        name: ability.displayName,
        ultimate: text(ability.raw.AbilityType)?.includes("ULTIMATE") ?? false,
        innate: text(ability.raw.Innate) === "1",
        behavior: text(ability.raw.AbilityBehavior),
        damageType: text(ability.raw.AbilityUnitDamageType),
        piercesImmunity: text(ability.raw.SpellImmunityType),
        dispellable: text(ability.raw.SpellDispellableType),
        cooldown: text(ability.raw.AbilityCooldown),
        castRange: text(ability.raw.AbilityCastRange),
        tags: ability.tags,
        description: ability.description,
      }];
    });
    const threatTags = [...new Set(contexts.flatMap((ability) => ability.tags))].sort();
    heroMechanicsInsert.run(hero.id, JSON.stringify(threatTags), JSON.stringify(contexts), patchConfig.patch);
  }

  for (const [name, raw] of [...itemDefinitions.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const id = numberValue(itemAbilityIds[name]);
    if (!id || id < 1 || text(raw.ItemRecipe) === "1") continue;
    const displayName = localize(`DOTA_Tooltip_ability_${name}`) ?? titleFromInternal(name);
    const description = localize(`DOTA_Tooltip_ability_${name}_Description`);
    const mechanics = selectedItemData(raw);
    itemInsert.run(
      id,
      name,
      displayName,
      numberValue(raw.ItemCost) ?? null,
      text(raw.ItemQuality) ?? null,
      description ?? null,
      text(raw.AbilityCooldown) ?? null,
      text(raw.AbilityManaCost) ?? null,
      JSON.stringify(mechanicTags(name, displayName, description)),
      JSON.stringify(mechanics),
      patchConfig.patch,
    );
    itemIds.set(name, id);
  }

  for (const [heroName, heroValue] of Object.entries(popularItemsRoot)) {
    const hero = heroesByName.get(heroName);
    const popularItems = object(object(heroValue)?.popular_items);
    if (!hero || !popularItems) continue;
    let rank = 0;
    for (const itemName of Object.keys(popularItems)) {
      rank++;
      const itemId = itemIds.get(itemName);
      if (itemId !== undefined) popularItemInsert.run(hero.id, itemId, rank, patchConfig.patch);
    }
  }
});

try {
  transaction();
  const digest = sourceHash.digest("hex");
  db.prepare("UPDATE patches SET source_sha256 = ? WHERE patch = ?").run(digest, patchConfig.patch);
  db.exec("PRAGMA optimize; VACUUM;");
  const counts = {
    patch: patchConfig.patch,
    clientVersion,
    buildId,
    heroes: (db.query("SELECT COUNT(*) AS count FROM heroes").get() as { count: number }).count,
    abilities: (db.query("SELECT COUNT(*) AS count FROM abilities").get() as { count: number }).count,
    heroAbilityLinks: (db.query("SELECT COUNT(*) AS count FROM hero_abilities").get() as { count: number }).count,
    items: (db.query("SELECT COUNT(*) AS count FROM items").get() as { count: number }).count,
    popularItemCandidates: (db.query("SELECT COUNT(*) AS count FROM hero_popular_items").get() as { count: number }).count,
    sourceSha256: digest,
    output: outputPath,
  };
  console.log("DOTA_KNOWLEDGE_READY", JSON.stringify(counts));
} finally {
  db.close();
  archive.close();
}
