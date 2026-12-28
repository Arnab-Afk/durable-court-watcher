/** A small, tolerant HTML parser for the portals' loosely written markup. */

export interface HtmlNode {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: (HtmlNode | string)[];
  parent: HtmlNode | null;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'",
  ldquo: '"', rdquo: '"', hellip: "...",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

export function clean(text: string): string {
  const decoded = text.includes("&") ? decodeEntities(text) : text;
  return decoded.replace(/[\s\u00a0\u200b\ufeff]+/g, " ").trim();
}

function node(tag: string, parent: HtmlNode | null, attrs: Record<string, string> = {}): HtmlNode {
  return { tag, attrs, children: [], parent };
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1]!.toLowerCase();
    if (name in attrs) continue;
    attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

/** Finds the end of a tag, honouring quotes only where a value starts. */
function tagEnd(html: string, start: number): number {
  let quote: string | null = null;
  let afterEquals = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === ">") return i;
    if (ch === "=") {
      afterEquals = true;
      continue;
    }
    if (afterEquals) {
      if (/\s/.test(ch)) continue;
      if (ch === '"' || ch === "'") quote = ch;
      afterEquals = false;
    }
  }
  return -1;
}

export function parseHtml(html: string): HtmlNode {
  const root = node("#root", null);
  const stack: HtmlNode[] = [root];
  const top = () => stack[stack.length - 1]!;

  const closeWithin = (tags: readonly string[], boundary: readonly string[]) => {
    for (let i = stack.length - 1; i > 0; i--) {
      const tag = stack[i]!.tag;
      if (boundary.includes(tag)) return;
      if (tags.includes(tag)) {
        stack.length = i;
        return;
      }
    }
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      top().children.push(decodeEntities(html.slice(i)));
      break;
    }
    if (lt > i) top().children.push(decodeEntities(html.slice(i, lt)));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const head = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (head === null) {
      if (html[lt + 1] === "!" || html[lt + 1] === "?") {
        const end = html.indexOf(">", lt);
        i = end === -1 ? html.length : end + 1;
      } else {
        top().children.push("<");
        i = lt + 1;
      }
      continue;
    }
    const end = tagEnd(html, lt + head[0].length);
    if (end === -1) break;
    const tag = head[2]!.toLowerCase();
    i = end + 1;

    if (head[1] === "/") {
      if (tag === "br") {
        top().children.push(node("br", top()));
        continue;
      }
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s]!.tag === tag) {
          stack.length = s;
          break;
        }
        if (stack[s]!.tag === "table" && tag !== "table") break;
      }
      continue;
    }

    if (tag === "tr") closeWithin(["tr"], ["table"]);
    else if (tag === "td" || tag === "th") closeWithin(["td", "th"], ["tr", "table"]);
    else if (tag === "tbody" || tag === "thead" || tag === "tfoot") closeWithin(["tbody", "thead", "tfoot"], ["table"]);
    else if (tag === "li") closeWithin(["li"], ["ul", "ol", "table"]);
    else if (tag === "option") closeWithin(["option"], ["select"]);
    else if (tag === "p" && top().tag === "p") stack.pop();

    const source = html.slice(lt + head[0].length, end);
    const element = node(tag, top(), parseAttrs(source));
    top().children.push(element);
    if (RAW.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, "ig");
      close.lastIndex = i;
      const found = close.exec(html);
      const stop = found === null ? html.length : found.index;
      if (tag === "textarea" || tag === "title") element.children.push(decodeEntities(html.slice(i, stop)));
      i = found === null ? html.length : found.index + found[0].length;
      continue;
    }
    if (!VOID.has(tag) && !source.trimEnd().endsWith("/")) stack.push(element);
  }
  return root;
}

export function* walk(root: HtmlNode): Generator<HtmlNode> {
  const pending: HtmlNode[] = [];
  const push = (n: HtmlNode) => {
    for (let i = n.children.length - 1; i >= 0; i--) {
      const child = n.children[i]!;
      if (typeof child !== "string") pending.push(child);
    }
  };
  push(root);
  while (pending.length > 0) {
    const current = pending.pop()!;
    yield current;
    push(current);
  }
}

export function findAll(root: HtmlNode, test: (n: HtmlNode) => boolean): HtmlNode[] {
  const out: HtmlNode[] = [];
  for (const n of walk(root)) if (test(n)) out.push(n);
  return out;
}

export function find(root: HtmlNode, test: (n: HtmlNode) => boolean): HtmlNode | undefined {
  for (const n of walk(root)) if (test(n)) return n;
  return undefined;
}

export function hasClass(n: HtmlNode, name: string): boolean {
  return (n.attrs.class ?? "").toLowerCase().split(/\s+/).includes(name.toLowerCase());
}

export function textOf(n: HtmlNode): string {
  const parts: string[] = [];
  const visit = (current: HtmlNode | string) => {
    if (typeof current === "string") {
      parts.push(current);
      return;
    }
    if (current.tag === "br" || current.tag === "div" || current.tag === "p" || current.tag === "li" || current.tag === "tr") {
      parts.push(" ");
    }
    for (const child of current.children) visit(child);
    if (current.tag === "td" || current.tag === "th" || current.tag === "div") parts.push(" ");
  };
  visit(n);
  return clean(parts.join(""));
}

export function ancestor(n: HtmlNode, tag: string): HtmlNode | undefined {
  for (let p = n.parent; p !== null; p = p.parent) if (p.tag === tag) return p;
  return undefined;
}

/** Rows belonging to this table, excluding nested tables. */
export function rowsOf(table: HtmlNode): HtmlNode[] {
  return findAll(table, (n) => n.tag === "tr" && ancestor(n, "table") === table);
}

export function cellsOf(row: HtmlNode): HtmlNode[] {
  return row.children.filter((c): c is HtmlNode => typeof c !== "string" && (c.tag === "td" || c.tag === "th"));
}

/** Header cells of a table, including ones placed directly in a thead. */
export function headerCells(table: HtmlNode): HtmlNode[] {
  const thead = find(table, (n) => n.tag === "thead" && ancestor(n, "table") === table);
  if (thead !== undefined) {
    const direct = cellsOf(thead);
    if (direct.length > 0) return direct;
  }
  const first = rowsOf(table)[0];
  return first === undefined ? [] : cellsOf(first);
}

/** Argument list of the first `name(...)` call in an inline handler. */
export function jsCallArgs(source: string, name: string): string[] | null {
  const match = new RegExp(`\\b${name}\\s*\\(`).exec(source);
  if (match === null) return null;
  const args: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = match.index + match[0].length; i < source.length; i++) {
    const ch = source[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ",") {
      args.push(current.trim());
      current = "";
    } else if (ch === ")") {
      args.push(current.trim());
      return args;
    } else current += ch;
  }
  return null;
}
