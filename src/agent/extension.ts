import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import type { SearchHttpOptions } from "../search/http.js";
import { createSearchProvider, type SearchProvider } from "../search/index.js";
import { createWebSearchTool } from "./tools/web-search.js";

export interface WatcherExtensionOptions {
  /** Defaults to the provider selected by SEARCH_PROVIDER. */
  readonly search?: SearchProvider;
  readonly searchHttp?: SearchHttpOptions;
}

export function createWatcherExtension(options: WatcherExtensionOptions = {}) {
  const search = options.search ?? createSearchProvider(options.searchHttp);
  return defineExtension({
    name: "court-watcher",
    tools: [createWebSearchTool(search)],
  });
}

export function createWatcherRegistry(options: WatcherExtensionOptions = {}) {
  const registry = createRegistry();
  registry.install(createWatcherExtension(options));
  return registry;
}
