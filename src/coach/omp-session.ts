import {
  createAgentSession,
  discoverAuthStorage,
  ModelRegistry,
  SessionManager,
  type AgentSession,
} from "@oh-my-pi/pi-coding-agent";
import { parseConfiguredThinkingLevel, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/thinking";

function resolveConfiguredModel(modelRegistry: ModelRegistry, selector: string | undefined) {
  if (!selector) return undefined;
  const separator = selector.indexOf("/");
  if (separator <= 0 || separator === selector.length - 1) {
    throw new Error(`Model selector must be provider/model-id, received ${JSON.stringify(selector)}`);
  }
  const provider = selector.slice(0, separator);
  const modelId = selector.slice(separator + 1);
  const model = modelRegistry.find(provider, modelId);
  if (model) return model;

  const available = modelRegistry.getAvailable().map((entry) => `${entry.provider}/${entry.id}`).slice(0, 20);
  throw new Error(`Unknown model ${selector}. Authenticated models include: ${available.join(", ") || "none"}`);
}

export interface RestrictedOmpSessionOptions {
  model?: string;
  thinkingLevel?: ConfiguredThinkingLevel;
  systemPrompt: string;
}

export interface RestrictedOmpSession {
  session: AgentSession;
  modelLabel: string;
}

export async function createRestrictedOmpSession(options: RestrictedOmpSessionOptions): Promise<RestrictedOmpSession> {
  const authStorage = await discoverAuthStorage();
  const modelRegistry = new ModelRegistry(authStorage);
  const model = resolveConfiguredModel(modelRegistry, options.model);
  if (!model && modelRegistry.getAvailable().length === 0) {
    throw new Error("OMP has no authenticated model. Run `bunx omp`, use /login, then restart the coach.");
  }

  const { session } = await createAgentSession({
    cwd: process.cwd(),
    sessionManager: SessionManager.inMemory(),
    authStorage,
    modelRegistry,
    model,
    thinkingLevel: options.thinkingLevel ?? parseConfiguredThinkingLevel("low"),
    systemPrompt: options.systemPrompt,
    skills: [],
    rules: [],
    contextFiles: [],
    promptTemplates: [],
    slashCommands: [],
    extensions: [],
    customTools: [],
    disableExtensionDiscovery: true,
    toolNames: [],
    restrictToolNames: true,
    enableMCP: false,
    enableLsp: false,
    enableIrc: false,
    skipPythonPreflight: true,
    requireYieldTool: false,
    spawns: "",
  });
  if (!session.model) {
    await session.dispose();
    throw new Error("OMP created a restricted session without selecting a model");
  }
  return { session, modelLabel: `${session.model.provider}/${session.model.id}` };
}
