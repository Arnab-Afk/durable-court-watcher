import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { HIGH_CNR, highPage, highPending, PDF, PNG } from "../fixtures/portals.js";

export const COOKIE_NAME = "HCSERVICES_SESSID";
export const COOKIE_VALUE = "crashSessionCookie7f3a91c2d4";
export const CAPTCHA_ANSWER = "q7w3";

export function portalHtml(orderDates: readonly string[], nextHearing = "20th February 2027"): string {
  const rows = orderDates
    .map(
      (date, i) =>
        `<tr><td>&nbsp;${i + 1}</td><td>&nbsp;WP/1/2023 </td><td>Judge B</td><td>&nbsp;${date}</td>` +
        `<td><a href='cases/display_pdf.php?filename=token${i}&cino=${HIGH_CNR}'>View</a></td></tr>`,
    )
    .join("");
  const table =
    `<table class="order_table"><tr><td>Order Number</td><td>Order on</td><td>Judge</td><td>Order Date</td><td>Order Details</td></tr>` +
    `${rows}</table>`;
  return highPending.replace("20th February 2027", nextHearing).replace(/<table class="order_table"[\s\S]*?<\/table>/, table);
}

type Hold = "open" | "pdf" | "district";

export interface MockServers {
  readonly origin: string;
  html: string;
  download: boolean;
  search: boolean;
  hold: Hold | null;
  readonly held: Hold | null;
  readonly submissions: { captcha: string; cookie: string }[];
  readonly pdfs: number;
  readonly modelCalls: number;
  readonly searches: number;
  close(): Promise<void>;
}

interface Message {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: { text?: string }) => part.text ?? "").join("");
  return "";
}

function parseJson(text: string): Record<string, any> {
  const start = text.indexOf("{");
  if (start < 0) return {};
  for (let end = text.lastIndexOf("}"); end > start; end = text.lastIndexOf("}", end - 1)) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      // Diagnostics may follow the JSON result.
    }
  }
  return {};
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, payload: string | Uint8Array, headers: Record<string, string> = {}) {
  res.writeHead(status, headers);
  res.end(payload);
}

function stream(res: ServerResponse, model: string, call: { id: string; name: string; args: object } | null) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta: object, finish: string | null) =>
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    );
  if (call === null) {
    chunk({ role: "assistant", content: "Check complete." }, null);
    chunk({}, "stop");
  } else {
    chunk(
      { role: "assistant", tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
      null,
    );
    chunk({}, "tool_calls");
  }
  res.end("data: [DONE]\n\n");
}

/** A mock High Court portal, OpenAI-compatible gateway, and search API on one ephemeral port. */
export async function startMockServers(): Promise<MockServers> {
  const state = {
    html: portalHtml(["11-11-2026"]),
    download: false,
    search: false,
    hold: null as Hold | null,
    held: null as Hold | null,
    submissions: [] as { captcha: string; cookie: string }[],
    pdfs: 0,
    modelCalls: 0,
    searches: 0,
  };

  const decide = (messages: Message[]) => {
    const prompt = messages.filter((m) => m.role === "system" || m.role === "user").map((m) => textOf(m.content)).join("\n");
    const cnr = /[A-Z]{4}[0-9]{12}/.exec(prompt)?.[0] ?? "";
    const calls = messages.flatMap((m) => m.tool_calls ?? []);
    const results = new Map(messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, textOf(m.content)]));
    const next = (name: string, args: object) => ({ id: `call_${calls.length}_${name}`, name, args });

    const fetchCall = calls.find((c) => c.function.name === "fetch_case");
    if (fetchCall === undefined) return next("fetch_case", { cnr });
    const fetched = parseJson(results.get(fetchCall.id) ?? "");
    if (fetched.outcome !== "ok") return null;
    if (typeof fetched.changeHash === "string" && !calls.some((c) => c.function.name === "notify")) {
      return next("notify", { cnr, changeHash: fetched.changeHash, message: String(fetched.summary ?? "changed") });
    }
    if (state.download) {
      const done = new Set(
        calls.filter((c) => c.function.name === "download_order_pdf").map((c) => JSON.parse(c.function.arguments).orderId),
      );
      const orders = (fetched.orders ?? []) as { orderId: string; orderDate: string }[];
      const order = orders.find((o) => (fetched.newOrderIds ?? []).includes(o.orderId) && !done.has(o.orderId));
      if (order !== undefined) return next("download_order_pdf", { cnr, orderId: order.orderId, orderDate: order.orderDate });
    }
    if (state.search && !calls.some((c) => c.function.name === "web_search")) {
      return next("web_search", { query: "court context" });
    }
    return null;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/gateway.respan.ai/v1/chat/completions") {
      const request = JSON.parse(await body(req)) as { model: string; messages: Message[] };
      state.modelCalls++;
      return stream(res, request.model, decide(request.messages));
    }
    if (path === "/api.exa.ai/search") {
      state.searches++;
      // Echo the key back in an error body so the audit covers scrubbing.
      return send(res, 500, `upstream rejected ${String(req.headers["x-api-key"])}`);
    }
    if (path.startsWith("/services.ecourts.gov.in/")) {
      if (state.hold === "district") {
        state.held = "district";
        return;
      }
      return send(res, 200, "", { "content-type": "text/html" });
    }
    const portal = "/hcservices.ecourts.gov.in/hcservices";
    if (path === `${portal}/` || path === `${portal}/main.php`) {
      if (state.hold === "open") {
        state.held = "open";
        return;
      }
      return send(res, 200, highPage, { "content-type": "text/html", "set-cookie": `${COOKIE_NAME}=${COOKIE_VALUE}; Path=/` });
    }
    if (path === `${portal}/securimage/securimage_show.php`) return send(res, 200, PNG, { "content-type": "image/png" });
    if (path === `${portal}/cases_qry/index_qry.php`) {
      const captcha = new URLSearchParams(await body(req)).get("captcha") ?? "";
      const cookie = req.headers.cookie ?? "";
      state.submissions.push({ captcha, cookie });
      const ok = captcha === CAPTCHA_ANSWER && cookie.includes(`${COOKIE_NAME}=${COOKIE_VALUE}`);
      return send(res, 200, ok ? state.html : "invalid captcha", { "content-type": "text/html" });
    }
    if (path === `${portal}/cases/display_pdf.php`) {
      state.pdfs++;
      if (state.hold === "pdf") {
        state.held = "pdf";
        return;
      }
      return send(res, 200, PDF, { "content-type": "application/pdf" });
    }
    send(res, 404, "not found");
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, "error");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;

  return Object.assign(state, {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  });
}
