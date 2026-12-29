import { join } from "node:path";
import { createRegistry, defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { loadConfig, type Config } from "../config.js";
import { createHttpClient, type PortalClient } from "../portals/client.js";
import { createPortalAdapters, type PortalAdapters } from "../portals/index.js";
import { createSessionStore, type SessionStore } from "../portals/sessions.js";
import type { HostWriter } from "../runtime/host.js";
import type { SearchHttpOptions } from "../search/http.js";
import { createSearchProvider, type SearchProvider } from "../search/index.js";
import { createCaseBackoffGate } from "../state/backoff.js";
import { createBudgetGate } from "../state/budget.js";
import { createWatcherHooks } from "./hooks.js";
import { CaseWatch } from "./tasks/case-watch.js";
import { CheckReview } from "./tasks/check-review.js";
import { createDownloadOrderPdfTool } from "./tools/download-order-pdf.js";
import { createFetchCaseTool } from "./tools/fetch-case.js";
import { createNotifyTool } from "./tools/notify.js";
import { createWebSearchTool } from "./tools/web-search.js";

export interface PortalOptions {
  readonly adapters?: PortalAdapters;
  readonly client?: PortalClient;
  /** Builds the default PortalClient with the shared budget and case backoff. */
  readonly writer?: HostWriter;
  readonly sessions?: SessionStore;
  readonly config?: Config;
}

export interface WatcherExtensionOptions {
  /** Defaults to the provider selected by SEARCH_PROVIDER. */
  readonly search?: SearchProvider;
  readonly searchHttp?: SearchHttpOptions;
  /** Enables fetch_case, download_order_pdf, notify, and the case hooks. */
  readonly portals?: PortalOptions;
  /** Host writer used by hooks. Falls back to `portals.writer`. */
  readonly writer?: HostWriter;
}

function portalDeps(options: PortalOptions, writer: HostWriter | undefined) {
  const config = options.config ?? loadConfig();
  let adapters = options.adapters;
  if (adapters === undefined) {
    let client = options.client;
    if (client === undefined) {
      const host = options.writer ?? writer;
      if (host === undefined) throw new Error("fetch_case needs portal adapters, a client, or a writer");
      client = createHttpClient({
        budget: createBudgetGate({ writer: host, dailyLimit: config.dailyRequestLimit }),
        backoff: createCaseBackoffGate(host),
        logPath: join(config.logDir, "requests.jsonl"),
        userAgent: config.userAgent,
      });
    }
    adapters = createPortalAdapters(client);
  }
  return { adapters, sessions: options.sessions ?? createSessionStore(config.dataDir), dataDir: config.dataDir };
}

export function createWatcherExtension(options: WatcherExtensionOptions = {}) {
  const search = options.search ?? createSearchProvider(options.searchHttp);
  const tools: ToolRegistration<any, any, any>[] = [];
  if (options.portals !== undefined) {
    const writer = options.writer ?? options.portals.writer;
    if (writer === undefined) throw new Error("case tools need a host writer");
    const deps = portalDeps(options.portals, writer);
    tools.push(createFetchCaseTool(deps));
    tools.push(createDownloadOrderPdfTool(deps));
    tools.push(createNotifyTool());
    tools.push(createWebSearchTool(search));
    return defineExtension({
      name: "court-watcher",
      tools,
      tasks: [CaseWatch, CheckReview],
      hooks: createWatcherHooks({ writer, sessions: deps.sessions }),
    });
  }
  tools.push(createWebSearchTool(search));
  return defineExtension({
    name: "court-watcher",
    tools,
  });
}

export function createWatcherRegistry(options: WatcherExtensionOptions = {}) {
  const registry = createRegistry();
  registry.install(createWatcherExtension(options));
  return registry;
}
