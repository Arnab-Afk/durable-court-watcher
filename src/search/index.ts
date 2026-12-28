import { searchProviderFromEnv, type SearchProviderName } from "../config.js";
import { createExaProvider } from "./exa.js";
import { createSearchHttp, type SearchHttp, type SearchHttpOptions } from "./http.js";
import { createParallelProvider } from "./parallel.js";
import type { SearchProvider } from "./provider.js";

export type { SearchProvider, SearchResult } from "./provider.js";

const PROVIDERS: Record<SearchProviderName, (http: SearchHttp) => SearchProvider> = {
  parallel: createParallelProvider,
  exa: createExaProvider,
};

/** Builds the provider named by SEARCH_PROVIDER. */
export function createSearchProvider(options: SearchHttpOptions = {}): SearchProvider {
  return PROVIDERS[searchProviderFromEnv()](createSearchHttp(options));
}
