import "./styles.css";
import type { AiSettingsInput } from "../../desktop/ai-settings.ts";
import type { CoachSetupBridge } from "../../desktop/preload.ts";

declare global {
  interface Window { coachSetup: CoachSetupBridge; }
}

const form = required<HTMLFormElement>("settings-form");
const apiKeyInput = required<HTMLInputElement>("api-key");
const revealKey = required<HTMLButtonElement>("reveal-key");
const keyHint = required<HTMLElement>("key-hint");
const message = required<HTMLElement>("message");
const saveButton = required<HTMLButtonElement>("save");
let hasSavedKey = false;

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing setup element #${id}`);
  return element as T;
}

function showMessage(text: string, working = false): void {
  message.hidden = false;
  message.classList.toggle("is-working", working);
  message.textContent = text;
}

async function load(): Promise<void> {
  try {
    const result = await window.coachSetup.load();
    hasSavedKey = result.settings?.hasApiKey ?? false;
    keyHint.textContent = hasSavedKey
      ? "An OpenRouter key is already saved. Leave blank to keep it, or paste a replacement."
      : "Stored with Windows credential encryption.";
    if (result.startupError) showMessage(result.startupError);
  } catch (error) {
    showMessage(error instanceof Error ? error.message : String(error));
    saveButton.disabled = true;
  }
}

revealKey.addEventListener("click", () => {
  const reveal = apiKeyInput.type === "password";
  apiKeyInput.type = reveal ? "text" : "password";
  revealKey.textContent = reveal ? "HIDE" : "SHOW";
  revealKey.setAttribute("aria-label", reveal ? "Hide API key" : "Show API key");
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  saveButton.disabled = true;
  showMessage("Encrypting the OpenRouter key and starting JEV…", true);
  const input: AiSettingsInput = {
    apiKey: apiKeyInput.value,
    keepExistingKey: hasSavedKey,
  };
  try {
    const result = await window.coachSetup.save(input);
    if (!result.ok) {
      showMessage(result.error);
      saveButton.disabled = false;
    }
  } catch (error) {
    showMessage(error instanceof Error ? error.message : String(error));
    saveButton.disabled = false;
  }
});

void load();
