import "./styles.css";
import type { AiSettingsInput } from "../../desktop/ai-settings.ts";
import type { CoachSetupBridge, SetupProviderOption } from "../../desktop/preload.ts";

declare global {
  interface Window { coachSetup: CoachSetupBridge; }
}

const form = required<HTMLFormElement>("settings-form");
const providerSelect = required<HTMLSelectElement>("provider");
const modelInput = required<HTMLInputElement>("model");
const thinkingSelect = required<HTMLSelectElement>("thinking");
const keySection = required<HTMLElement>("key-section");
const apiKeyInput = required<HTMLInputElement>("api-key");
const revealKey = required<HTMLButtonElement>("reveal-key");
const providerNote = required<HTMLElement>("provider-note");
const modelHint = required<HTMLElement>("model-hint");
const keyHint = required<HTMLElement>("key-hint");
const message = required<HTMLElement>("message");
const saveButton = required<HTMLButtonElement>("save");
let providers: SetupProviderOption[] = [];
let hasSavedKey = false;
let loadedProvider: AiSettingsInput["provider"] | undefined;

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing setup element #${id}`);
  return element as T;
}

function selectedProvider(): SetupProviderOption {
  const provider = providers.find((entry) => entry.id === providerSelect.value);
  if (!provider) throw new Error("Choose an AI provider.");
  return provider;
}

function updateProvider(resetModel: boolean): void {
  const provider = selectedProvider();
  keySection.hidden = !provider.requiresKey;
  if (resetModel) {
    modelInput.value = provider.defaultModel;
    apiKeyInput.value = "";
  }
  if (provider.id === "omp") {
    providerNote.textContent = "Uses credentials already connected through OMP. Leave Model blank to use its current default.";
    modelHint.textContent = "Optional full selector: provider/model-id";
    modelInput.placeholder = "Use OMP default";
  } else {
    providerNote.textContent = `${provider.label} is passed directly to OMP; the live coach still runs with tools disabled.`;
    modelHint.textContent = provider.id === "openrouter" ? "OpenRouter model ID, including vendor prefix" : "Provider model ID";
    modelInput.placeholder = provider.defaultModel;
    keyHint.textContent = hasSavedKey && loadedProvider === provider.id
      ? "A key is already saved. Leave blank to keep it, or paste a replacement."
      : "Stored with Windows credential encryption.";
  }
}

function showMessage(text: string, working = false): void {
  message.hidden = false;
  message.classList.toggle("is-working", working);
  message.textContent = text;
}

async function load(): Promise<void> {
  try {
    const result = await window.coachSetup.load();
    providers = result.providers;
    providerSelect.replaceChildren(...providers.map((provider) => new Option(provider.label, provider.id)));
    thinkingSelect.replaceChildren(...result.thinkingLevels.map((level) => new Option(level.toUpperCase(), level)));
    const settings = result.settings;
    loadedProvider = settings?.provider;
    hasSavedKey = settings?.hasApiKey ?? false;
    providerSelect.value = settings?.provider ?? "omp";
    modelInput.value = settings?.model ?? selectedProvider().defaultModel;
    thinkingSelect.value = settings?.thinkingLevel ?? "low";
    updateProvider(false);
    if (result.startupError) showMessage(result.startupError);
  } catch (error) {
    showMessage(error instanceof Error ? error.message : String(error));
    saveButton.disabled = true;
  }
}

providerSelect.addEventListener("change", () => updateProvider(true));
revealKey.addEventListener("click", () => {
  const reveal = apiKeyInput.type === "password";
  apiKeyInput.type = reveal ? "text" : "password";
  revealKey.textContent = reveal ? "HIDE" : "SHOW";
  revealKey.setAttribute("aria-label", reveal ? "Hide API key" : "Show API key");
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  saveButton.disabled = true;
  showMessage("Encrypting settings and starting the local coach…", true);
  const provider = selectedProvider();
  const input: AiSettingsInput = {
    provider: provider.id,
    model: modelInput.value,
    thinkingLevel: thinkingSelect.value as AiSettingsInput["thinkingLevel"],
    apiKey: apiKeyInput.value,
    keepExistingKey: hasSavedKey && loadedProvider === provider.id,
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
