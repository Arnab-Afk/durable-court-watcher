import { randomUUID } from "node:crypto";
import { httpError, readText, type SearchHttp } from "./http.js";
import { asRecord, asString, joinSnippets, type SearchProvider, type SearchResult } from "./provider.js";

export const PARALLEL_MCP_URL = "https://search.parallel.ai/mcp";
const PROTOCOL_VERSION = "2025-03-26";

type RpcResponse = { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };

type Session = { id: string | undefined; protocolVersion: string };

class SessionExpiredError extends Error {}

/** Finds the JSON-RPC response for `id` in a JSON body. */
function parseRpcBody(body: string, id: number): RpcResponse {
  const parsed: unknown = JSON.parse(body);
  const candidates: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const match = candidates.map(asRecord).find((message) => message?.id === id);
  if (match === undefined) throw new Error("Parallel search returned no matching response");
  return match as RpcResponse;
}

/** Reads an SSE stream only until the matching response arrives. */
async function readSse(response: Response, id: number): Promise<RpcResponse> {
  if (response.body === null) throw new Error("Parallel search returned an empty response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value !== undefined) {
        size += value.byteLength;
        if (size > 4 * 1024 * 1024) throw new Error("Search response was too large");
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) buffer += decoder.decode() + "\n\n";
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      for (const event of events) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data === "") continue;
        const message = asRecord(JSON.parse(data));
        if (message?.id === id) return message as RpcResponse;
      }
      if (done) throw new Error("Parallel search returned no matching response");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createParallelProvider(http: SearchHttp): SearchProvider {
  const clientSessionId = randomUUID();
  let nextId = 1;
  let session: Promise<Session> | undefined;

  const post = (body: unknown, current: Session | undefined, signal: AbortSignal | undefined) => {
    const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
    if (current !== undefined) {
      headers["mcp-protocol-version"] = current.protocolVersion;
      if (current.id !== undefined) headers["mcp-session-id"] = current.id;
    }
    return http.post(PARALLEL_MCP_URL, body, { headers, reason: "web_search:parallel", signal });
  };

  const call = async (
    method: string,
    params: unknown,
    current: Session | undefined,
    signal: AbortSignal | undefined,
  ) => {
    const id = nextId++;
    const response = await post({ jsonrpc: "2.0", id, method, params }, current, signal);
    if (current?.id !== undefined && response.status === 404) {
      await response.body?.cancel();
      throw new SessionExpiredError();
    }
    if (!response.ok) throw await httpError("Parallel", response);
    const contentType = response.headers.get("content-type") ?? "";
    const message = contentType.includes("text/event-stream")
      ? await readSse(response, id)
      : parseRpcBody(await readText(response), id);
    if (message.error !== undefined) {
      throw new Error(`Parallel search error: ${asString(message.error.message) ?? "unknown error"}`);
    }
    return { result: asRecord(message.result) ?? {}, headers: response.headers };
  };

  const initialize = async (signal: AbortSignal | undefined): Promise<Session> => {
    const { result, headers } = await call(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "durable-court-watcher", version: "0.1.0" },
      },
      undefined,
      signal,
    );
    const opened: Session = {
      id: headers.get("mcp-session-id") ?? undefined,
      protocolVersion: asString(result.protocolVersion) ?? PROTOCOL_VERSION,
    };
    const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, opened, signal);
    if (!ack.ok) throw await httpError("Parallel", ack);
    await ack.body?.cancel();
    return opened;
  };

  const openSession = (signal: AbortSignal | undefined) => {
    if (session === undefined) {
      const pending = initialize(signal);
      session = pending;
      pending.catch(() => {
        if (session === pending) session = undefined;
      });
    }
    return session;
  };

  const searchOnce = async (query: string, signal: AbortSignal | undefined) => {
    const current = await openSession(signal);
    const { result } = await call(
      "tools/call",
      {
        name: "web_search",
        arguments: { objective: query, search_queries: [query], session_id: clientSessionId },
      },
      current,
      signal,
    );
    return result;
  };

  return {
    name: "parallel",
    async search(query, limit, signal) {
      let result: Record<string, unknown>;
      try {
        result = await searchOnce(query, signal);
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        session = undefined;
        result = await searchOnce(query, signal);
      }

      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .map((block) => asString(asRecord(block)?.text))
        .filter((value): value is string => value !== undefined)
        .join("\n");
      if (result.isError === true) throw new Error(`Parallel search failed: ${text || "unknown error"}`);

      const payload = asRecord(result.structuredContent) ?? (text ? asRecord(JSON.parse(text)) : undefined);
      if (!Array.isArray(payload?.results)) throw new Error("Parallel search returned an unexpected result");

      const results: SearchResult[] = [];
      for (const item of payload.results) {
        const record = asRecord(item);
        const url = asString(record?.url);
        if (record === undefined || url === undefined) continue;
        results.push({
          title: asString(record.title) ?? url,
          url,
          snippet: joinSnippets(record.excerpts),
          publishedDate: asString(record.publish_date) ?? null,
        });
        if (results.length >= limit) break;
      }
      return results;
    },
  };
}
