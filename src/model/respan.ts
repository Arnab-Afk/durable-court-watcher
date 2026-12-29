import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type ApiKeyAuth,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type MutableModels,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ModelRef } from "@earendil-works/pi-durable";
import { modelIdFromEnv } from "../config.js";
import { errorMessage, getSecret, redact, redactValue } from "../util/secrets.js";

export const RESPAN_PROVIDER_ID = "respan";
export const RESPAN_BASE_URL = "https://gateway.respan.ai/v1";

export function respanModel(modelId = modelIdFromEnv()): Model<"openai-completions"> {
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: RESPAN_PROVIDER_ID,
    baseUrl: RESPAN_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 32_000,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
    },
  };
}

/** Reads RESPAN_API_KEY at request time only. Stored credentials are ignored. */
const respanAuth: ApiKeyAuth = {
  name: "Respan API key",
  async check() {
    return getSecret("RESPAN_API_KEY") === undefined ? undefined : { source: "RESPAN_API_KEY", type: "api_key" };
  },
  async resolve() {
    const apiKey = getSecret("RESPAN_API_KEY");
    return apiKey === undefined ? undefined : { auth: { apiKey }, source: "RESPAN_API_KEY" };
  },
};

function scrub(message: AssistantMessage): AssistantMessage {
  const clean: AssistantMessage = { ...message };
  if (message.errorMessage !== undefined) clean.errorMessage = redact(message.errorMessage);
  if (message.diagnostics !== undefined) {
    clean.diagnostics = redactValue(message.diagnostics) as NonNullable<AssistantMessage["diagnostics"]>;
  }
  if (message.rawStopReason !== undefined) clean.rawStopReason = redact(message.rawStopReason);
  if (message.responseId !== undefined) clean.responseId = redact(message.responseId);
  if (message.responseModel !== undefined) clean.responseModel = redact(message.responseModel);
  return clean;
}

function scrubEvent(event: AssistantMessageEvent): AssistantMessageEvent {
  if (event.type === "error") return { ...event, error: scrub(event.error) };
  if (event.type === "done") return { ...event, message: scrub(event.message) };
  const { partial } = event;
  if (partial.errorMessage !== undefined || partial.diagnostics !== undefined) {
    return { ...event, partial: scrub(partial) };
  }
  return event;
}

function failure(model: Model<string>, error: unknown): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: redact(errorMessage(error)),
    timestamp: Date.now(),
  };
}

/** Forwards a stream with secrets removed from anything pi-durable may persist. */
function scrubStream(model: Model<string>, open: () => AssistantMessageEventStream): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      const source = open();
      for await (const event of source) out.push(scrubEvent(event));
      out.end(scrub(await source.result()));
    } catch (error) {
      out.push({ type: "error", reason: "error", error: failure(model, error) });
    }
  })();
  return out;
}

export function createRespanProvider(
  modelId: string | readonly string[] = modelIdFromEnv(),
  api: ProviderStreams = openAICompletionsApi(),
): Provider<"openai-completions"> {
  const ids = [...new Set(typeof modelId === "string" ? [modelId] : modelId)];
  return createProvider({
    id: RESPAN_PROVIDER_ID,
    name: "Respan",
    baseUrl: RESPAN_BASE_URL,
    auth: { apiKey: respanAuth },
    models: ids.map((id) => respanModel(id)),
    api: {
      stream: (model, context, options) => scrubStream(model, () => api.stream(model, context, options)),
      streamSimple: (model, context, options) => scrubStream(model, () => api.streamSimple(model, context, options)),
    },
  });
}

export function createRespanModels(modelId = modelIdFromEnv()): { models: MutableModels; model: ModelRef } {
  const models = createModels();
  models.setProvider(createRespanProvider(modelId));
  return { models, model: { provider: RESPAN_PROVIDER_ID, modelId } };
}
