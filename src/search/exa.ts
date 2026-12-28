import { requireSecret } from "../util/secrets.js";
import { httpError, readText, type SearchHttp } from "./http.js";
import { asRecord, asString, joinSnippets, type SearchProvider, type SearchResult } from "./provider.js";

export const EXA_SEARCH_URL = "https://api.exa.ai/search";

export function createExaProvider(http: SearchHttp): SearchProvider {
  return {
    name: "exa",
    async search(query, limit, signal) {
      const response = await http.post(
        EXA_SEARCH_URL,
        { query, type: "auto", numResults: limit, contents: { highlights: true } },
        { headers: { "x-api-key": requireSecret("EXA_API_KEY") }, reason: "web_search:exa", signal },
      );
      if (!response.ok) throw await httpError("Exa", response);
      const payload = asRecord(JSON.parse(await readText(response)));
      if (!Array.isArray(payload?.results)) throw new Error("Exa search returned an unexpected result");

      const results: SearchResult[] = [];
      for (const item of payload.results) {
        const record = asRecord(item);
        const url = asString(record?.url);
        if (record === undefined || url === undefined) continue;
        results.push({
          title: asString(record.title) ?? url,
          url,
          snippet: joinSnippets(record.highlights) || joinSnippets(record.summary ?? record.text),
          publishedDate: asString(record.publishedDate) ?? null,
        });
        if (results.length >= limit) break;
      }
      return results;
    },
  };
}
