import { contextBridge, ipcRenderer } from "electron";
import type { AiSettingsInput, PublicAiSettings } from "./ai-settings.ts";

export interface SetupProviderOption {
  id: AiSettingsInput["provider"];
  label: string;
  defaultModel: string;
  requiresKey: boolean;
}

export interface SetupLoadResult {
  settings?: PublicAiSettings;
  providers: SetupProviderOption[];
  thinkingLevels: AiSettingsInput["thinkingLevel"][];
  startupError?: string;
}

export type SetupSaveResult = { ok: true } | { ok: false; error: string };

export interface CoachSetupBridge {
  load(): Promise<SetupLoadResult>;
  save(input: AiSettingsInput): Promise<SetupSaveResult>;
}

const bridge: CoachSetupBridge = {
  load: () => ipcRenderer.invoke("coach-setup:load") as Promise<SetupLoadResult>,
  save: (input) => ipcRenderer.invoke("coach-setup:save", input) as Promise<SetupSaveResult>,
};

contextBridge.exposeInMainWorld("coachSetup", bridge);
