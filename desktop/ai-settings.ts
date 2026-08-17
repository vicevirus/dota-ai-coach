export const AI_PROVIDER_OPTIONS = [
  { id: "omp", label: "Existing OMP login", keyEnv: undefined, defaultModel: "" },
  { id: "openrouter", label: "OpenRouter", keyEnv: "OPENROUTER_API_KEY", defaultModel: "openai/gpt-5.5" },
  { id: "openai", label: "OpenAI API", keyEnv: "OPENAI_API_KEY", defaultModel: "gpt-5.5" },
  { id: "anthropic", label: "Anthropic", keyEnv: "ANTHROPIC_API_KEY", defaultModel: "claude-sonnet-4-6" },
  { id: "google", label: "Google Gemini", keyEnv: "GEMINI_API_KEY", defaultModel: "gemini-3.1-pro-preview" },
] as const;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type AiProvider = (typeof AI_PROVIDER_OPTIONS)[number]["id"];
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface AiSettingsInput {
  provider: AiProvider;
  model: string;
  thinkingLevel: ThinkingLevel;
  apiKey?: string;
  keepExistingKey?: boolean;
}

export interface StoredAiSettings {
  version: 1;
  provider: AiProvider;
  model: string;
  thinkingLevel: ThinkingLevel;
  encryptedApiKey?: string;
}

export interface PublicAiSettings {
  provider: AiProvider;
  model: string;
  thinkingLevel: ThinkingLevel;
  hasApiKey: boolean;
}

export type EncryptSecret = (value: string) => Buffer;
export type DecryptSecret = (value: Buffer) => string;

function providerOption(provider: string) {
  return AI_PROVIDER_OPTIONS.find((option) => option.id === provider);
}

function cleanModel(value: unknown): string {
  if (typeof value !== "string") throw new Error("Choose an AI model.");
  const model = value.trim();
  if (model.length > 160 || /[\r\n\0]/.test(model)) throw new Error("The model name is invalid.");
  return model;
}

export function parseStoredAiSettings(value: unknown): StoredAiSettings | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<StoredAiSettings>;
  if (candidate.version !== 1 || typeof candidate.provider !== "string" || !providerOption(candidate.provider)) return undefined;
  if (typeof candidate.thinkingLevel !== "string" || !(THINKING_LEVELS as readonly string[]).includes(candidate.thinkingLevel)) return undefined;
  try {
    const model = cleanModel(candidate.model);
    if (candidate.provider !== "omp" && model.length === 0) return undefined;
    if (candidate.encryptedApiKey !== undefined && typeof candidate.encryptedApiKey !== "string") return undefined;
    return {
      version: 1,
      provider: candidate.provider as AiProvider,
      model,
      thinkingLevel: candidate.thinkingLevel as ThinkingLevel,
      ...(candidate.encryptedApiKey ? { encryptedApiKey: candidate.encryptedApiKey } : {}),
    };
  } catch {
    return undefined;
  }
}

export function storeAiSettings(
  input: AiSettingsInput,
  previous: StoredAiSettings | undefined,
  encrypt: EncryptSecret,
): StoredAiSettings {
  const option = providerOption(input.provider);
  if (!option) throw new Error("Choose a supported AI provider.");
  if (!(THINKING_LEVELS as readonly string[]).includes(input.thinkingLevel)) throw new Error("Choose a supported thinking level.");
  const model = cleanModel(input.model);
  if (input.provider !== "omp" && model.length === 0) throw new Error("Enter the provider model ID.");

  let encryptedApiKey: string | undefined;
  if (option.keyEnv) {
    const apiKey = input.apiKey?.trim() ?? "";
    if (apiKey) encryptedApiKey = encrypt(apiKey).toString("base64");
    else if (input.keepExistingKey && previous?.provider === input.provider) encryptedApiKey = previous.encryptedApiKey;
    if (!encryptedApiKey) throw new Error(`${option.label} requires an API key.`);
  }

  return {
    version: 1,
    provider: input.provider,
    model,
    thinkingLevel: input.thinkingLevel,
    ...(encryptedApiKey ? { encryptedApiKey } : {}),
  };
}

export function publicAiSettings(settings: StoredAiSettings | undefined): PublicAiSettings | undefined {
  if (!settings) return undefined;
  return {
    provider: settings.provider,
    model: settings.model,
    thinkingLevel: settings.thinkingLevel,
    hasApiKey: Boolean(settings.encryptedApiKey),
  };
}

export function coachEnvironment(
  settings: StoredAiSettings,
  decrypt: DecryptSecret,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const option = providerOption(settings.provider)!;
  const env: NodeJS.ProcessEnv = { ...base, COACH_THINKING: settings.thinkingLevel };
  if (settings.model) env.COACH_MODEL = settings.provider === "omp" ? settings.model : `${settings.provider}/${settings.model}`;
  else delete env.COACH_MODEL;
  if (option.keyEnv) {
    if (!settings.encryptedApiKey) throw new Error(`${option.label} has no saved API key.`);
    env[option.keyEnv] = decrypt(Buffer.from(settings.encryptedApiKey, "base64"));
  }
  return env;
}
