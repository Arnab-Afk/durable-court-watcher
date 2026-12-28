import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { SearchProvider, SearchResult } from "../../search/provider.js";
import { errorMessage, redact } from "../../util/secrets.js";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const MAX_SNIPPET = 1_000;
const MAX_ERROR = 500;

function clean(value: string, max: number): string {
  return redact(value).slice(0, max);
}

function sanitize(result: SearchResult): SearchResult {
  return {
    title: clean(result.title, 300),
    url: clean(result.url, 2_000),
    snippet: clean(result.snippet, MAX_SNIPPET),
    publishedDate: result.publishedDate === null ? null : clean(result.publishedDate, 64),
  };
}

function text(value: string, isError = false): ToolExecutionResult {
  return { output: [{ type: "text", text: redact(value) }], ...(isError ? { isError: true } : {}) };
}

export function createWebSearchTool(provider: SearchProvider) {
  return defineTool({
    name: "web_search",
    description:
      "Search the public web for supplementary background. Results are never a source of case status.",
    parameters: obj({
      query: str({ minLength: 1, maxLength: 500, description: "What to search for" }),
      limit: opt(int({ minimum: 1, maximum: MAX_LIMIT, description: "Maximum number of results" })),
    }),
    replay: "safe",
    async execute(args, _api, context) {
      try {
        const query = args.query.trim();
        if (query === "") return text("web_search needs a non-empty query", true);
        if (redact(query) !== query) return text("web_search query was rejected", true);
        const limit = Math.min(Math.max(Math.trunc(args.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
        const results = await provider.search(query, limit, context.abortSignal);
        const safe = results.slice(0, limit).map(sanitize);
        return text(JSON.stringify({ results: safe }));
      } catch (error) {
        return text(`web_search failed: ${errorMessage(error).slice(0, MAX_ERROR)}`, true);
      }
    },
  });
}
