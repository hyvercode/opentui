/**
 * Code-inspect references: the browser sends a file + line (or a small line
 * range) picked from the preview. The prompt gets only that slice of the file,
 * so the agent does not need to re-read whole files just to find a class or
 * function. This is a token-saving hint, not a replacement for readFile.
 */
import * as fs from "fs";
import * as path from "path";
import type { PathRef } from "./sessionStore";

const CONTEXT_LINES = 4;
const MAX_SNIPPET_LINES = 100;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 600;
const MAX_SCAN_LINES = 600;
const MAX_RANGE_LINES = 500;

const CONTROL_NAMES = new Set([
  "if", "for", "while", "switch", "catch", "try", "do", "return", "else", "with",
]);

const DEFINITIONS: Array<{ kind: string; re: RegExp }> = [
  { kind: "class", re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+|final\s+|public\s+|private\s+|protected\s+|static\s+)*(?:class|interface|enum|record|struct|trait|object)\s+([A-Za-z_$][\w$]*)/ },
  { kind: "function", re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/ },
  { kind: "function", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
  { kind: "function", re: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|override\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::\s*[^{}]+)?\s*\{/ },
  { kind: "function", re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/ },
  { kind: "type", re: /^\s*(?:export\s+)?(?:type|interface)\s+([A-Za-z_$][\w$]*)/ },
  // CSS selectors (the "class" users usually mean in stylesheets).
  { kind: "selector", re: /^\s*([.#][A-Za-z_][\w-]*(?:[^{};]*))\s*\{/ },
];

interface Definition { kind: string; name: string; index: number }

function definitionAt(line: string): { kind: string; name: string } | null {
  for (const def of DEFINITIONS) {
    const m = def.re.exec(line);
    if (!m || !m[1] || CONTROL_NAMES.has(m[1])) continue;
    return { kind: def.kind, name: m[1].trim() };
  }
  return null;
}

function findDefinition(lines: string[], from: number, kinds?: Set<string>): Definition | null {
  const end = Math.min(from, lines.length - 1);
  for (let i = end; i >= 0 && i >= end - MAX_SCAN_LINES; i--) {
    const def = definitionAt(lines[i]);
    if (!def) continue;
    if (kinds && !kinds.has(def.kind)) continue;
    return { ...def, index: i };
  }
  return null;
}

/** Best-effort nearest class/function/selector for a 1-based line number. */
export function codeSymbolForLine(lines: string[], line: number): string {
  const def = findDefinition(lines, Math.max(0, line - 1));
  if (!def) return "";
  if (def.kind === "class" || def.kind === "type" || def.kind === "selector") {
    return `${def.kind} \`${def.name}\``;
  }
  const parent = findDefinition(lines, def.index - 1, new Set(["class", "type"]));
  return parent
    ? `${parent.kind} \`${parent.name}\` › ${def.kind} \`${def.name}\``
    : `${def.kind} \`${def.name}\``;
}

function safeSource(rel: string, root: string | null): string | null {
  if (!root) return null;
  const abs = path.resolve(root, rel);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (abs !== root && !abs.startsWith(prefix)) return null;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function snippetFor(ref: PathRef, root: string | null): string | null {
  const rel = String(ref.path || "").replace(/\\/g, "/");
  const source = safeSource(rel, root);
  if (source == null) return null;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const total = lines.length;
  if (!total) return null;
  const start = clamp(Math.trunc(Number(ref.line) || 1), 1, total);
  const requestedEnd = Math.trunc(Number(ref.endLine) || start);
  const end = clamp(Math.max(start, requestedEnd), start, Math.min(total, start + MAX_RANGE_LINES - 1));
  const from = Math.max(1, start - CONTEXT_LINES);
  let to = Math.min(total, end + CONTEXT_LINES);
  if (to - from + 1 > MAX_SNIPPET_LINES) to = from + MAX_SNIPPET_LINES - 1;

  const symbol = codeSymbolForLine(lines, start);
  const range = start === end ? `line ${start}` : `lines ${start}–${end}`;
  const header = `- \`${rel}:${start}\` (${range}${symbol ? `; nearest ${symbol}` : ""})`;
  const width = String(to).length;
  const body: string[] = [];
  for (let n = from; n <= to; n++) {
    const raw = lines[n - 1] ?? "";
    const text = raw.length > MAX_LINE_CHARS ? raw.slice(0, MAX_LINE_CHARS) + " …" : raw;
    const marker = n >= start && n <= end ? ">" : " ";
    body.push(`${marker}${String(n).padStart(width, " ")}: ${text}`);
  }
  const fence = body.some((l) => l.includes("```")) ? "````" : "```";
  return `${header}\n${fence}\n${body.join("\n")}\n${fence}`;
}

/**
 * Renders the prompt section for code refs. Returns "" when none are present.
 * Lines prefixed with `>` are the exact lines the user picked.
 */
export function formatCodeRefs(refs: PathRef[], root: string | null): string {
  const picked = refs.filter((r) =>
    r && r.kind === "code" && typeof r.path === "string"
    && Number.isFinite(Number(r.line)) && Number(r.line) > 0);
  if (!picked.length) return "";
  const out = [
    "The user inspected these exact code locations. Change only what is needed; use these snippets before reading more of the file (lines prefixed with `>` are the picked range):",
  ];
  for (const ref of picked) {
    const snippet = snippetFor(ref, root);
    out.push(snippet ?? `- \`${ref.path}:${ref.line}\` — could not read this file; open it before editing.`);
  }
  return out.join("\n");
}
