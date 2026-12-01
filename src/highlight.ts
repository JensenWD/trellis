// Syntax highlighting and word-level changes for the diff viewer.
//
// Prism and its grammars live in their own chunk (./prism.ts), fetched the
// first time a diff of a known language opens, so they never delay the first
// paint. Prism is only asked for tokens; the HTML is built here, and every
// piece of file content goes through `escapeHtml` before it is inserted.

/** A run of text with the CSS classes of its token (from a fixed list). */
export interface Segment {
  text: string;
  cls: string;
}

export interface Highlighter {
  /** Tokens for `text`, split into one segment list per line. */
  lines(text: string, language: string): Segment[][];
}

/** `[start, end)` character offsets into a line's raw text. */
export type Range = [number, number];

const BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  rs: 'rust',
  py: 'python',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  sql: 'sql',
  md: 'markdown',
  markdown: 'markdown',
  html: 'markup',
  htm: 'markup',
  xml: 'markup',
  svg: 'markup',
  vue: 'markup',
  css: 'css',
  scss: 'scss',
  lua: 'lua',
};

const BY_NAME: Record<string, string> = {
  dockerfile: 'docker',
  makefile: 'makefile',
  gnumakefile: 'makefile',
};

/** Prism language for a file path, or null when there is no grammar for it. */
export function languageOf(path: string): string | null {
  const name = (path.split('/').pop() ?? '').toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (BY_EXTENSION[name.slice(dot + 1)] ?? null) : null;
}

let loading: Promise<Highlighter> | null = null;

export function loadHighlighter(): Promise<Highlighter> {
  loading ??= import('./prism.ts').then((m) => m.highlighter);
  return loading;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/** One line as HTML: token spans, with word-change ranges laid over them.
 *  Ranges are offsets into the raw text, so text is split before escaping. */
export function lineHtml(segments: Segment[], ranges: Range[]): string {
  let html = '';
  let at = 0;
  let r = 0;
  for (const seg of segments) {
    let start = 0;
    while (start < seg.text.length) {
      const pos = at + start;
      while (r < ranges.length && ranges[r][1] <= pos) r++;
      const range = ranges[r];
      const inside = !!range && range[0] <= pos;
      // The piece ends at the next range boundary or the end of the segment.
      const boundary = range ? (inside ? range[1] : range[0]) : Infinity;
      const end = Math.min(seg.text.length, boundary - at);
      const text = escapeHtml(seg.text.slice(start, end));
      const cls = inside ? (seg.cls ? `${seg.cls} wd` : 'wd') : seg.cls;
      html += cls ? `<span class="${cls}">${text}</span>` : text;
      start = end;
    }
    at += seg.text.length;
  }
  return html;
}

// ---- word diff ----------------------------------------------------------------

const WORD = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
/** Token pairs compared at most; beyond this a line pair gets no word diff. */
const MAX_CELLS = 60_000;

/** Ranges that differ between a removed line and the added line paired with
 *  it, or null when the lines share too little for word changes to help. */
export function wordDiff(a: string, b: string): [Range[], Range[]] | null {
  if (a === b) return null;
  const ta = a.match(WORD) ?? [];
  const tb = b.match(WORD) ?? [];
  const n = ta.length;
  const m = tb.length;
  if (!n || !m || n * m > MAX_CELLS) return null;
  // Longest common subsequence of tokens, filled from the end.
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = ta[i] === tb[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const keepA = new Uint8Array(n);
  const keepB = new Uint8Array(m);
  let shared = 0;
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (ta[i] === tb[j]) {
      keepA[i++] = 1;
      keepB[j++] = 1;
      shared += ta[i - 1].trim() ? ta[i - 1].length : 0;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
    else j++;
  }
  // Mostly rewritten: highlighting nearly everything is just noise.
  const visible = (s: string) => s.replace(/\s+/g, '').length;
  if (shared < 0.3 * Math.max(visible(a), visible(b))) return null;
  const ranges = (tokens: string[], keep: Uint8Array) => {
    const out: Range[] = [];
    let at = 0;
    tokens.forEach((t, i) => {
      if (!keep[i]) {
        const last = out[out.length - 1];
        if (last && last[1] === at) last[1] = at + t.length;
        else out.push([at, at + t.length]);
      }
      at += t.length;
    });
    return out;
  };
  return [ranges(ta, keepA), ranges(tb, keepB)];
}
