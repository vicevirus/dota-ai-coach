import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  safeStorage,
  screen,
  shell,
  type NativeImage,
  type Rectangle,
} from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AI_PROVIDER_OPTIONS,
  THINKING_LEVELS,
  coachEnvironment,
  parseStoredAiSettings,
  publicAiSettings,
  storeAiSettings,
  type AiSettingsInput,
  type StoredAiSettings,
} from "./ai-settings.ts";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const projectDirectory = resolve(moduleDirectory, "..");
const overlayWidth = 720;
const overlayHeight = 330;
const edgeMargin = 36;
const interactive = process.env.OVERLAY_INTERACTIVE === "1";
const developmentUrl = process.env.OVERLAY_DEV_URL;
const setupOnly = process.argv.includes("--setup");
const coachHealthUrl = "http://127.0.0.1:3456/health";
const coachStatusUrl = "http://127.0.0.1:3456/status";
const draftVisionUrl = "http://127.0.0.1:3456/draft/vision";
let overlayWindow: BrowserWindow | undefined;
let setupWindow: BrowserWindow | undefined;
let ownedCoach: ChildProcess | undefined;
let keepAboveTimer: ReturnType<typeof setInterval> | undefined;
let draftCaptureTimer: ReturnType<typeof setInterval> | undefined;
let draftCaptureBusy = false;
let lastDraftSignature: Buffer | undefined;
let lastDraftCaptureAtMs = 0;
let startupError: string | undefined;

function settingsPath(): string {
  return process.env.COACH_SETTINGS_PATH ?? join(app.getPath("userData"), "ai-settings.json");
}

async function readSettings(): Promise<StoredAiSettings | undefined> {
  try {
    return parseStoredAiSettings(JSON.parse(await readFile(settingsPath(), "utf8")));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeSettings(settings: StoredAiSettings): Promise<void> {
  const target = settingsPath();
  const temporary = `${target}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
}

function overlayBounds(workArea: Rectangle): Rectangle {
  return {
    x: workArea.x + workArea.width - overlayWidth - edgeMargin,
    y: workArea.y + edgeMargin,
    width: overlayWidth,
    height: overlayHeight,
  };
}

function positionOverlay(): void {
  if (!overlayWindow) return;
  overlayWindow.setBounds(overlayBounds(screen.getPrimaryDisplay().workArea), false);
}

function keepOverlayAboveDota(): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  overlayWindow.setAlwaysOnTop(true, "screen-saver");
  overlayWindow.moveTop();
  if (!overlayWindow.isVisible()) overlayWindow.showInactive();
}

function draftSignature(image: NativeImage): Buffer {
  const size = image.getSize();
  const strip = image.crop({ x: 0, y: 0, width: size.width, height: Math.max(1, Math.round(size.height * 0.24)) });
  return strip.resize({ width: 64, height: 12, quality: "good" }).toBitmap();
}

function materiallyChanged(previous: Buffer | undefined, current: Buffer): boolean {
  if (!previous || previous.length !== current.length) return true;
  let changedPixels = 0;
  for (let index = 0; index < current.length; index += 4) {
    const delta = Math.abs(current[index]! - previous[index]!)
      + Math.abs(current[index + 1]! - previous[index + 1]!)
      + Math.abs(current[index + 2]! - previous[index + 2]!);
    if (delta > 72) changedPixels++;
  }
  return changedPixels / (current.length / 4) >= 0.04;
}

async function captureVisibleDraft(): Promise<void> {
  if (draftCaptureBusy) return;
  draftCaptureBusy = true;
  try {
    const statusResponse = await fetch(coachStatusUrl, { signal: AbortSignal.timeout(750) });
    if (!statusResponse.ok) return;
    const status = await statusResponse.json() as { gsiConnected?: boolean; gameState?: string; draftSource?: "gsi" | "vision" };
    if (!status.gsiConnected || status.gameState !== "DOTA_GAMERULES_STATE_HERO_SELECTION") {
      lastDraftSignature = undefined;
      return;
    }
    if (status.draftSource === "gsi") {
      lastDraftSignature = undefined;
      return;
    }
    if (performance.now() - lastDraftCaptureAtMs < 4_000) return;

    const sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: { width: 1_600, height: 900 },
      fetchWindowIcons: false,
    });
    const dota = sources.find((source) => source.name.trim().toLowerCase() === "dota 2");
    if (!dota || dota.thumbnail.isEmpty()) return;
    const signature = draftSignature(dota.thumbnail);
    if (!materiallyChanged(lastDraftSignature, signature)) return;

    const imageBase64 = dota.thumbnail.toJPEG(82).toString("base64");
    const response = await fetch(draftVisionUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ imageBase64, mimeType: "image/jpeg" }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return;
    lastDraftSignature = signature;
    lastDraftCaptureAtMs = performance.now();
  } catch {
    // The coach or Dota window can disappear between polls.
  } finally {
    draftCaptureBusy = false;
  }
}

function createOverlay(): BrowserWindow {
  const window = new BrowserWindow({
    ...overlayBounds(screen.getPrimaryDisplay().workArea),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: interactive,
    minimizable: false,
    maximizable: false,
    closable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: interactive,
    fullscreenable: false,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.setAlwaysOnTop(true, "screen-saver");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.setIgnoreMouseEvents(!interactive, { forward: true });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.once("ready-to-show", () => window.showInactive());
  window.on("closed", () => { overlayWindow = undefined; });

  if (developmentUrl) void window.loadURL(developmentUrl);
  else void window.loadFile(resolve(moduleDirectory, "../dist-overlay/index.html"));
  return window;
}

function showOverlay(): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) overlayWindow = createOverlay();
  else {
    positionOverlay();
    overlayWindow.showInactive();
  }
  if (!keepAboveTimer) {
    keepAboveTimer = setInterval(keepOverlayAboveDota, 2_000);
    keepAboveTimer.unref?.();
  }
  if (!draftCaptureTimer) {
    draftCaptureTimer = setInterval(() => void captureVisibleDraft(), 1_000);
    draftCaptureTimer.unref?.();
  }
}

async function coachIsReady(): Promise<boolean> {
  try {
    return (await fetch(coachHealthUrl, { signal: AbortSignal.timeout(500) })).ok;
  } catch {
    return false;
  }
}

async function stopOwnedCoach(): Promise<void> {
  const coach = ownedCoach;
  ownedCoach = undefined;
  if (!coach || coach.exitCode !== null) return;
  coach.kill();
  await Promise.race([
    new Promise<void>((resolveExit) => coach.once("exit", () => resolveExit())),
    new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 3_000)),
  ]);
}

async function startCoach(settings: StoredAiSettings, restart = false): Promise<void> {
  const replacingOwnedCoach = restart && Boolean(ownedCoach);
  if (restart) await stopOwnedCoach();
  if (await coachIsReady()) {
    if (restart && !replacingOwnedCoach) throw new Error("Port 3456 is used by another coach process. Close it, then save again.");
    return;
  }
  const bunExecutable = process.env.COACH_BUN_EXECUTABLE;
  if (!bunExecutable) throw new Error("The desktop launcher did not provide the Bun executable.");
  if (!safeStorage.isEncryptionAvailable() && settings.encryptedApiKey) {
    throw new Error("Windows secure credential encryption is unavailable.");
  }

  ownedCoach = spawn(bunExecutable, ["run", "src/live-server.ts"], {
    cwd: projectDirectory,
    env: coachEnvironment(settings, (value) => safeStorage.decryptString(value)),
    stdio: "inherit",
    windowsHide: true,
  });
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    if (await coachIsReady()) return;
    if (ownedCoach.exitCode !== null) throw new Error(`Coach service exited with code ${ownedCoach.exitCode}.`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  await stopOwnedCoach();
  throw new Error("Coach service did not become ready on port 3456.");
}

function createSetupWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 780,
    height: 840,
    minWidth: 680,
    minHeight: 680,
    show: false,
    title: "Dota AI Coach — AI Setup",
    backgroundColor: "#071011",
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolve(moduleDirectory, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => { setupWindow = undefined; });
  void window.loadFile(resolve(moduleDirectory, "../dist-setup/index.html"));
  return window;
}

function showSetup(): void {
  if (!setupWindow || setupWindow.isDestroyed()) setupWindow = createSetupWindow();
  else {
    setupWindow.show();
    setupWindow.focus();
  }
}

function registerSetupIpc(): void {
  ipcMain.handle("coach-setup:load", async () => ({
    settings: publicAiSettings(await readSettings()),
    providers: AI_PROVIDER_OPTIONS.map(({ id, label, defaultModel, keyEnv }) => ({ id, label, defaultModel, requiresKey: Boolean(keyEnv) })),
    thinkingLevels: THINKING_LEVELS,
    startupError,
  }));
  ipcMain.handle("coach-setup:save", async (_event, input: AiSettingsInput) => {
    try {
      if (!safeStorage.isEncryptionAvailable() && input.provider !== "omp") {
        throw new Error("Windows secure credential encryption is unavailable; the API key was not saved.");
      }
      const previous = await readSettings();
      const settings = storeAiSettings(input, previous, (value) => safeStorage.encryptString(value));
      await writeSettings(settings);
      await startCoach(settings, true);
      startupError = undefined;
      showOverlay();
      setupWindow?.close();
      return { ok: true } as const;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) } as const;
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-background-timer-throttling");

  app.whenReady().then(async () => {
    registerSetupIpc();
    screen.on("display-metrics-changed", positionOverlay);
    screen.on("display-added", positionOverlay);
    screen.on("display-removed", positionOverlay);

    const settings = await readSettings();
    if (!settings || setupOnly) {
      showSetup();
      return;
    }
    try {
      await startCoach(settings);
      showOverlay();
    } catch (error) {
      startupError = error instanceof Error ? error.message : String(error);
      showSetup();
    }
  }).catch((error) => {
    startupError = error instanceof Error ? error.message : String(error);
    showSetup();
  });

  app.on("second-instance", (_event, commandLine) => {
    if (commandLine.includes("--setup")) showSetup();
    else if (overlayWindow) {
      positionOverlay();
      overlayWindow.showInactive();
    }
  });

  app.on("before-quit", () => {
    clearInterval(keepAboveTimer);
    clearInterval(draftCaptureTimer);
    ownedCoach?.kill();
  });

  app.on("window-all-closed", () => app.quit());
}
