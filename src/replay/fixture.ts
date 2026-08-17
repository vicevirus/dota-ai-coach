import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface ReplayFixture {
  matchId: string;
  patch: string;
  date: string;
  mode: string;
  expectedBytes: number;
  url: string;
  path: string;
}

export const defaultReplayFixture: ReplayFixture = {
  matchId: "8783086929",
  patch: "7.41b",
  date: "2026-04-23",
  mode: "All Draft",
  expectedBytes: 77_530_595,
  url: "https://deadem.com/demos/dota2/8783086929.dem",
  path: resolve("data/replays/8783086929.dem"),
};

export async function ensureReplayFixture(fixture: ReplayFixture = defaultReplayFixture): Promise<string> {
  if (existsSync(fixture.path) && statSync(fixture.path).size === fixture.expectedBytes) return fixture.path;

  mkdirSync(dirname(fixture.path), { recursive: true });
  const temporaryPath = `${fixture.path}.part`;
  rmSync(temporaryPath, { force: true });

  const response = await fetch(fixture.url);
  if (!response.ok || !response.body) {
    throw new Error(`Replay download failed: HTTP ${response.status} ${response.statusText}`);
  }

  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporaryPath, { flags: "wx" }));
    const downloadedBytes = statSync(temporaryPath).size;
    if (downloadedBytes !== fixture.expectedBytes) {
      throw new Error(`Replay size mismatch: expected ${fixture.expectedBytes}, received ${downloadedBytes}`);
    }
    renameSync(temporaryPath, fixture.path);
    return fixture.path;
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}
