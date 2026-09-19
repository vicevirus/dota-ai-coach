import assert from "node:assert/strict";
import test from "node:test";
import {
  JEV_MODEL,
  coachEnvironment,
  parseStoredAiSettings,
  publicAiSettings,
  storeAiSettings,
  type StoredAiSettings,
} from "../desktop/ai-settings.ts";

const encrypt = (value: string): Buffer => Buffer.from(`protected:${value}`, "utf8");
const decrypt = (value: Buffer): string => value.toString("utf8").replace(/^protected:/, "");

test("encrypts the OpenRouter credential and pins the JEV Decisions model", () => {
  const stored = storeAiSettings({ apiKey: "sk-or-secret" }, undefined, encrypt);

  assert.notEqual(stored.encryptedApiKey, "sk-or-secret");
  assert.equal(JSON.stringify(stored).includes("sk-or-secret"), false);
  assert.deepEqual(publicAiSettings(stored), {
    model: JEV_MODEL,
    hasApiKey: true,
  });
  assert.deepEqual(coachEnvironment(stored, decrypt, { PATH: "test" }), {
    PATH: "test",
    OPENROUTER_API_KEY: "sk-or-secret",
  });
});

test("keeps an existing encrypted key without returning it to the UI", () => {
  const previous = storeAiSettings({ apiKey: "first-secret" }, undefined, encrypt);
  const updated = storeAiSettings({ keepExistingKey: true }, previous, encrypt);

  assert.equal(updated.encryptedApiKey, previous.encryptedApiKey);
  assert.equal(coachEnvironment(updated, decrypt, {}).OPENROUTER_API_KEY, "first-secret");
  assert.equal(JSON.stringify(publicAiSettings(updated)).includes("first-secret"), false);
});

test("uses an environment key when encrypted desktop settings are absent", () => {
  assert.deepEqual(coachEnvironment(undefined, decrypt, {
    PATH: "test",
    OPENROUTER_API_KEY: "environment-secret",
  }), {
    PATH: "test",
    OPENROUTER_API_KEY: "environment-secret",
  });
  assert.throws(() => coachEnvironment(undefined, decrypt, { PATH: "test" }), /environment API key/);
});

test("rejects missing credentials and malformed persisted data", () => {
  assert.throws(() => storeAiSettings({}, undefined, encrypt), /requires an API key/);
  assert.equal(parseStoredAiSettings({ version: 2, encryptedApiKey: "" }), undefined);
  assert.equal(parseStoredAiSettings({ version: 1, provider: "openai", model: "gpt-5.5", encryptedApiKey: "x" }), undefined);
  assert.equal(parseStoredAiSettings({ version: 1, provider: "openrouter", model: "other/model", encryptedApiKey: "x" }), undefined);
});

test("parses current settings and migrates only the former OpenRouter JEV record", () => {
  const current: StoredAiSettings = {
    version: 2,
    encryptedApiKey: "cHJvdGVjdGVkOnNlY3JldA==",
  };
  assert.deepEqual(parseStoredAiSettings(current), current);
  assert.deepEqual(parseStoredAiSettings({
    version: 1,
    provider: "openrouter",
    model: JEV_MODEL,
    thinkingLevel: "off",
    encryptedApiKey: current.encryptedApiKey,
  }), current);
});
