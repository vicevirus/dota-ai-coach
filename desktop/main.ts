import {
  app,
  BrowserWindow,
  ipcMain,
  safeStorage,
  screen,
  shell,
  type Rectangle,
} from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  coachEnvironment,
  parseStoredAiSettings,
  publicAiSettings,
  storeAiSettings,
  type AiSettingsInput,
  type StoredAiSettings,
} from "./ai-settings.ts";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const projectDirectory = app.isPackaged ? process.resourcesPath : resolve(moduleDirectory, "..");
const overlayWidth = 720;
const overlayHeight = 330;
const edgeMargin = 36;
const interactive = process.env.OVERLAY_INTERACTIVE === "1";
const developmentUrl = process.env.OVERLAY_DEV_URL;
const setupOnly = process.argv.includes("--setup");
const coachHealthUrl = "http://127.0.0.1:3456/health";
let overlayWindow: BrowserWindow | undefined;
let setupWindow: BrowserWindow | undefined;
let ownedCoach: ChildProcess | undefined;
let keepAboveTimer: ReturnType<typeof setInterval> | undefined;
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
async function readOrImportSettings(): Promise<StoredAiSettings | undefined> {
  const existing = await readSettings();
  const environmentKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!environmentKey) return existing;
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Windows secure credential encryption is unavailable.");
  }
  const settings = storeAiSettings(
    { apiKey: environmentKey },
    existing,
    (value) => safeStorage.encryptString(value),
  );
  await writeSettings(settings);
  delete process.env.OPENROUTER_API_KEY;
  return settings;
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

async function startCoach(settings: StoredAiSettings | undefined, restart = false): Promise<void> {
  const replacingOwnedCoach = restart && Boolean(ownedCoach);
  if (restart) await stopOwnedCoach();
  if (await coachIsReady()) {
    if (restart && !replacingOwnedCoach) throw new Error("Port 3456 is used by another coach process. Close it, then save again.");
    return;
  }
  const bunExecutable = process.env.COACH_BUN_EXECUTABLE;
  if (!app.isPackaged && !bunExecutable) throw new Error("The desktop launcher did not provide the Bun executable.");
  if (!safeStorage.isEncryptionAvailable() && settings?.encryptedApiKey) {
    throw new Error("Windows secure credential encryption is unavailable.");
  }

  const executable = app.isPackaged
    ? resolve(projectDirectory, "dota-ai-coach-server.exe")
    : bunExecutable!;
  const args = app.isPackaged ? [] : ["run", "src/live-server.ts"];
  ownedCoach = spawn(executable, args, {
    cwd: projectDirectory,
    env: coachEnvironment(settings, (value) => safeStorage.decryptString(value), {
      ...process.env,
      DOTA_KNOWLEDGE_DB: resolve(projectDirectory, "data", "dota-knowledge.sqlite"),
    }),
    stdio: app.isPackaged ? "ignore" : "inherit",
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
    height: 700,
    minWidth: 680,
    minHeight: 560,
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
    startupError,
  }));
  ipcMain.handle("coach-setup:save", async (_event, input: AiSettingsInput) => {
    try {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error("Windows secure credential encryption is unavailable; the OpenRouter key was not saved.");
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

    const settings = await readOrImportSettings();
    if ((!settings && !process.env.OPENROUTER_API_KEY?.trim()) || setupOnly) {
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
    ownedCoach?.kill();
  });

  app.on("window-all-closed", () => app.quit());
}
