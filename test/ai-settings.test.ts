import assert from "node:assert/strict";
import test from "node:test";
import {
  coachEnvironment,
  parseStoredAiSettings,
  publicAiSettings,
  storeAiSettings,
  type StoredAiSettings,
} from "../desktop/ai-settings.ts";

const encrypt = (value: string): Buffer => Buffer.from(`protected:${value}`, "utf8");
const decrypt = (value: Buffer): string => value.toString("utf8").replace(/^protected:/, "");

test("encrypts provider credentials and exposes only safe settings", () => {
  const stored = storeAiSettings({
    provider: "openrouter",
    model: "anthropic/claude-sonnet-4-6",
    thinkingLevel: "low",
    apiKey: "sk-or-secret",
  }, undefined, encrypt);

  assert.notEqual(stored.encryptedApiKey, "sk-or-secret");
  assert.equal(JSON.stringify(stored).includes("sk-or-secret"), false);
  assert.deepEqual(publicAiSettings(stored), {
    provider: "openrouter",
    model: "anthropic/claude-sonnet-4-6",
    thinkingLevel: "low",
    hasApiKey: true,
  });
  assert.deepEqual(coachEnvironment(stored, decrypt, { PATH: "test" }), {
    PATH: "test",
    COACH_THINKING: "low",
    COACH_MODEL: "openrouter/anthropic/claude-sonnet-4-6",
    OPENROUTER_API_KEY: "sk-or-secret",
  });
});

test("keeps an existing encrypted key without returning it to the UI", () => {
  const previous = storeAiSettings({
    provider: "openai",
    model: "gpt-5.5",
    thinkingLevel: "medium",
    apiKey: "first-secret",
  }, undefined, encrypt);
  const updated = storeAiSettings({
    provider: "openai",
    model: "gpt-5.5-mini",
    thinkingLevel: "low",
    keepExistingKey: true,
  }, previous, encrypt);

  assert.equal(updated.encryptedApiKey, previous.encryptedApiKey);
  assert.equal(coachEnvironment(updated, decrypt, {}).OPENAI_API_KEY, "first-secret");
});

test("supports an existing OMP login without storing a credential", () => {
  const stored = storeAiSettings({ provider: "omp", model: "", thinkingLevel: "low" }, undefined, encrypt);
  assert.deepEqual(stored, { version: 1, provider: "omp", model: "", thinkingLevel: "low" });
  assert.deepEqual(coachEnvironment(stored, decrypt, { COACH_MODEL: "old/model" }), { COACH_THINKING: "low" });
});

test("rejects missing direct-provider credentials and malformed persisted data", () => {
  assert.throws(
    () => storeAiSettings({ provider: "google", model: "gemini-3.1-pro-preview", thinkingLevel: "low" }, undefined, encrypt),
    /requires an API key/,
  );
  assert.equal(parseStoredAiSettings({ version: 1, provider: "unknown", model: "x", thinkingLevel: "low" }), undefined);
  assert.equal(parseStoredAiSettings({ version: 1, provider: "openai", model: "", thinkingLevel: "low" }), undefined);
});

test("parses a valid stored settings record", () => {
  const value: StoredAiSettings = {
    version: 1,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinkingLevel: "high",
    encryptedApiKey: "cHJvdGVjdGVkOnNlY3JldA==",
  };
  assert.deepEqual(parseStoredAiSettings(value), value);
});
