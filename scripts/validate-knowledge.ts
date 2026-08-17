import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface PatchConfig {
  patch: string;
  minimumClientVersion: number;
  minimumBuildId: number;
}
interface CountRow { count: number }
interface CoverageRow { total: number; described: number }
interface PatchRow { patch: string; client_version: number; build_id: number; source_sha256: string }

const projectDirectory = resolve(import.meta.dirname, "..");
const databasePath = resolve(process.env.DOTA_KNOWLEDGE_DB ?? resolve(projectDirectory, "data", "dota-knowledge.sqlite"));
const expected = JSON.parse(readFileSync(resolve(projectDirectory, "knowledge", "patch.json"), "utf8")) as PatchConfig;
const database = new Database(databasePath, { readonly: true, strict: true });

function count(sql: string): number {
  return database.query<CountRow, []>(sql).get()?.count ?? 0;
}

function requireCondition(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

try {
  const integrity = database.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check;
  const foreignKeyFailures = database.query<Record<string, unknown>, []>("PRAGMA foreign_key_check").all();
  const patch = database.query<PatchRow, []>("SELECT patch, client_version, build_id, source_sha256 FROM patches ORDER BY released_at DESC LIMIT 1").get();
  requireCondition(integrity === "ok", `SQLite quick_check failed: ${integrity ?? "no result"}`);
  requireCondition(foreignKeyFailures.length === 0, `${foreignKeyFailures.length} foreign-key violations`);
  requireCondition(patch?.patch === expected.patch, `Expected patch ${expected.patch}, found ${patch?.patch ?? "none"}`);
  requireCondition((patch?.client_version ?? 0) >= expected.minimumClientVersion, "Database client version is stale");
  requireCondition((patch?.build_id ?? 0) >= expected.minimumBuildId, "Database build ID is stale");
  requireCondition(/^[a-f0-9]{64}$/.test(patch?.source_sha256 ?? ""), "Database source hash is missing");

  const counts = {
    heroes: count("SELECT COUNT(*) AS count FROM heroes"),
    abilities: count("SELECT COUNT(*) AS count FROM abilities"),
    heroAbilityLinks: count("SELECT COUNT(*) AS count FROM hero_abilities"),
    items: count("SELECT COUNT(*) AS count FROM items"),
    heroMechanics: count("SELECT COUNT(*) AS count FROM hero_mechanics"),
    popularItemCandidates: count("SELECT COUNT(*) AS count FROM hero_popular_items"),
    candidateHeroes: count("SELECT COUNT(DISTINCT hero_id) AS count FROM hero_popular_items"),
  };
  const abilityCoverage = database.query<CoverageRow, []>("SELECT COUNT(*) AS total, COUNT(description) AS described FROM abilities").get();
  const itemCoverage = database.query<CoverageRow, []>("SELECT COUNT(*) AS total, COUNT(description) AS described FROM items").get();
  const talentLinks = count("SELECT COUNT(*) AS count FROM hero_abilities WHERE ability_name LIKE 'special_bonus_%'");
  const candidatePatchMismatches = count(`
    SELECT COUNT(*) AS count
    FROM hero_popular_items hpi
    JOIN heroes h ON h.id = hpi.hero_id
    JOIN items i ON i.id = hpi.item_id
    WHERE hpi.patch <> h.patch OR hpi.patch <> i.patch OR hpi.patch <> '${expected.patch.replaceAll("'", "''")}'
  `);

  requireCondition(counts.heroes >= 120, `Hero coverage too low: ${counts.heroes}`);
  requireCondition(counts.abilities >= 500, `Ability coverage too low: ${counts.abilities}`);
  requireCondition(counts.heroAbilityLinks === counts.abilities, "Unlinked or duplicate hero abilities found");
  requireCondition(counts.items >= 300, `Item coverage too low: ${counts.items}`);
  requireCondition(counts.heroMechanics === counts.heroes, "Every hero must have one mechanics context");
  requireCondition(talentLinks === 0, "Talent entries must not inflate live hero context");
  requireCondition((abilityCoverage?.described ?? 0) / (abilityCoverage?.total ?? 1) >= 0.95, "Ability description coverage below 95%");
  requireCondition((itemCoverage?.described ?? 0) / (itemCoverage?.total ?? 1) >= 0.65, "Item description coverage below 65%");
  requireCondition(counts.popularItemCandidates > 0, "No current-patch hero item candidates found");
  requireCondition(counts.candidateHeroes > 0, "No heroes have current-patch item candidates");
  requireCondition(candidatePatchMismatches === 0, `${candidatePatchMismatches} item candidates do not belong to the current patch database`);

  console.log("DOTA_KNOWLEDGE_VALID", JSON.stringify({
    patch,
    counts,
    abilityDescriptionCoverage: abilityCoverage ? abilityCoverage.described / abilityCoverage.total : 0,
    itemDescriptionCoverage: itemCoverage ? itemCoverage.described / itemCoverage.total : 0,
    databasePath,
  }));
} finally {
  database.close();
}
