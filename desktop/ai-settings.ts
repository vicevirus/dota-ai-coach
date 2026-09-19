export const JEV_MODEL = "typesafe/jev-1.13";

export interface AiSettingsInput {
  apiKey?: string;
  keepExistingKey?: boolean;
}

export interface StoredAiSettings {
  version: 2;
  encryptedApiKey: string;
}

export interface PublicAiSettings {
  model: typeof JEV_MODEL;
  hasApiKey: boolean;
}

export type EncryptSecret = (value: string) => Buffer;
export type DecryptSecret = (value: Buffer) => string;

export function parseStoredAiSettings(value: unknown): StoredAiSettings | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.version === 2 && typeof candidate.encryptedApiKey === "string" && candidate.encryptedApiKey.length > 0) {
    return { version: 2, encryptedApiKey: candidate.encryptedApiKey };
  }
  if (
    candidate.version === 1
    && candidate.provider === "openrouter"
    && candidate.model === JEV_MODEL
    && typeof candidate.encryptedApiKey === "string"
    && candidate.encryptedApiKey.length > 0
  ) {
    return { version: 2, encryptedApiKey: candidate.encryptedApiKey };
  }
  return undefined;
}

export function storeAiSettings(
  input: AiSettingsInput,
  previous: StoredAiSettings | undefined,
  encrypt: EncryptSecret,
): StoredAiSettings {
  const apiKey = input.apiKey?.trim() ?? "";
  const encryptedApiKey = apiKey
    ? encrypt(apiKey).toString("base64")
    : input.keepExistingKey ? previous?.encryptedApiKey : undefined;
  if (!encryptedApiKey) throw new Error("OpenRouter requires an API key.");
  return { version: 2, encryptedApiKey };
}

export function publicAiSettings(settings: StoredAiSettings | undefined): PublicAiSettings | undefined {
  if (!settings) return undefined;
  return { model: JEV_MODEL, hasApiKey: true };
}

export function coachEnvironment(
  settings: StoredAiSettings | undefined,
  decrypt: DecryptSecret,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const apiKey = settings?.encryptedApiKey
    ? decrypt(Buffer.from(settings.encryptedApiKey, "base64"))
    : base.OPENROUTER_API_KEY?.trim();
  if (!apiKey) throw new Error("OpenRouter has no saved or environment API key.");
  return { ...base, OPENROUTER_API_KEY: apiKey };
}
