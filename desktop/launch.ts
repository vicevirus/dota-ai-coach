import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);
const electronExecutable = require("electron") as string;
const projectDirectory = resolve(import.meta.dirname, "..");
const desktop = Bun.spawn([
  electronExecutable,
  resolve(projectDirectory, "dist-desktop/main.js"),
  ...process.argv.slice(2),
], {
  cwd: projectDirectory,
  stdout: "inherit",
  stderr: "inherit",
  env: { ...process.env, COACH_BUN_EXECUTABLE: process.execPath },
});

const stop = (): void => desktop.kill();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.exit(await desktop.exited);
