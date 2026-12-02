// Rich text for commit messages, pull request descriptions and comments: a
// small Markdown reader that builds React elements and nothing else. The
// text is untrusted (anyone can write a commit or a pull request), so:
//   * nothing is ever handed to the browser as HTML. In pull request text,
//     the HTML GitHub shows (bots such as CodeRabbit write a lot of it:
//     <details>, <blockquote>, <b>, <table>, <a href>) is read into a tree
//     and rebuilt as React elements from a short list of tags, with no
//     attributes but a checked link address, an alignment, `open` and a
//     list's start. Any other tag shows as text; nothing in it is run;
//   * links are followed only for http(s) and open in the default browser,
//     never in the app's own window; images are never fetched (they show as
//     a link to the picture);
//   * very long text is shown as plain text.
//
// Two flavours. `commit` reads commit messages the way people write them:
// hard line breaks and indentation are kept, no indented code blocks or
// underlined headings, no HTML, and `snake_case_names` stay as they are.
// `full` is GitHub's flavour for pull request text: headings, lists with
// checkboxes, quotes, fenced and indented code, tables, rules, character
// references (`&lt;`) and HTML.
import { Fragment, useMemo } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { Image } from 'lucide-react';
import { openLink } from './pulls.ts';
import { useApp } from './ui.tsx';

export type Flavour = 'commit' | 'full';

/** Longer text is not read as Markdown. */
const MAX_TEXT = 200_000;
/** Longer paragraphs are shown without inline formatting. */
const MAX_INLINE = 20_000;

// ---- blocks ----------------------------------------------------------------------

type Block =
  | { t: 'p'; text: string }
  | { t: 'h'; level: number; text: string }
  | { t: 'code'; lang: string; text: string }
  | { t: 'quote'; children: Block[] }
  | { t: 'list'; ordered: boolean; start: number; items: { task: boolean | null; children: Block[] }[] }
  | { t: 'table'; align: ('left' | 'right' | 'center' | null)[]; head: string[]; rows: string[][] }
  | { t: 'hr' };

// Fences and headings are matched by their start only, and the rest of the
// line is read in code: a pattern for the whole line takes seconds on a very
// long one (anyone can put one in a commit message or a comment).
const FENCE_START = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_START = /^ {0,3}(#{1,6})(?=[ \t]|$)/;

/** An opening code fence: its marker and the language named after it. */
function fenceOf(line: string): { fence: string; lang: string } | null {
  const m = FENCE_START.exec(line);
  if (!m) return null;
  const info = line.slice(m[0].length);
  // A backtick after the marker makes it inline code, not a fence.
  if (info.includes('`')) return null;
  return { fence: m[1], lang: info.trim().split(/\s/, 1)[0] };
}

/** A heading: its level and text, without the closing `#`s some people add. */
function headingOf(line: string): { level: number; text: string } | null {
  const m = HEADING_START.exec(line);
  if (!m) return null;
  const text = line.slice(m[0].length).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  // Closing `#`s count only when they stand apart from the text.
  const closed = end < text.length && (end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t');
  return { level: m[1].length, text: closed ? text.slice(0, end).trimEnd() : text };
}
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
/** The underline of a heading: `===` or `---` under a paragraph. */
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const ITEM = /^( {0,12})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TABLE_RULE = /^ {0,3}\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?\|?[ \t]*$|^ {0,3}\|?[ \t]*:?-+:?[ \t]*\|?[ \t]*$/;

const blank = (line: string) => line.trim() === '';
const indentOf = (line: string) => line.length - line.trimStart().length;

function tableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else cell += s[i];
  }
  cells.push(cell.trim());
  return cells;
}

/** Whether `line` begins a block other than a paragraph (so it ends one). */
function interrupts(line: string, flavour: Flavour): boolean {
  if (fenceOf(line) || headingOf(line) || RULE.test(line) || QUOTE.test(line)) return true;
  const item = ITEM.exec(line);
  // An ordered list breaks into a paragraph only when it starts at 1, so
  // "in 2020. Then" wrapped onto a new line stays text.
  if (item && item[4] !== undefined && item[4].trim() !== '' && indentOf(line) < 4) {
    return !/^\d/.test(item[2]) || /^1[.)]$/.test(item[2]) || flavour === 'commit';
  }
  return false;
}

function parseBlocks(lines: string[], flavour: Flavour, depth = 0): Block[] {
  // Quotes and lists nest by recursion: past this depth, plain text.
  if (depth > 20) return [{ t: 'p', text: lines.join('\n') }];
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    // Fenced code: everything up to a closing fence at least as long.
    const opened = fenceOf(line);
    if (opened) {
      const { fence, lang } = opened;
      const indent = indentOf(line);
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const close = lines[i].trim();
        if (close.startsWith(fence[0].repeat(fence.length)) && /^([`~])\1*$/.test(close)) {
          i++;
          break;
        }
        body.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))));
        i++;
      }
      out.push({ t: 'code', lang, text: body.join('\n') });
      continue;
    }
    const heading = headingOf(line);
    if (heading) {
      out.push({ t: 'h', ...heading });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !blank(lines[i]) && (QUOTE.test(lines[i]) || !interrupts(lines[i], flavour))) {
        body.push(lines[i].replace(QUOTE, ''));
        i++;
      }
      out.push({ t: 'quote', children: parseBlocks(body, flavour, depth + 1) });
      continue;
    }
    if ((m = ITEM.exec(line)) && m[4] !== undefined && indentOf(line) < 4) {
      const [list, next] = parseList(lines, i, flavour, depth);
      out.push(list);
      i = next;
      continue;
    }
    // Indented code (pull requests only; commit messages indent freely).
    if (flavour === 'full' && indentOf(line) >= 4) {
      const body: string[] = [];
      while (i < lines.length && (blank(lines[i]) || indentOf(lines[i]) >= 4)) {
        body.push(lines[i].slice(4));
        i++;
      }
      while (body.length && blank(body[body.length - 1])) body.pop();
      out.push({ t: 'code', lang: '', text: body.join('\n') });
      continue;
    }
    // A table: a header row, then a row of dashes with as many cells.
    if (flavour === 'full' && line.includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const head = tableCells(line);
      const rule = tableCells(lines[i + 1]);
      if (rule.length === head.length) {
        const align = rule.map((c) =>
          c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null,
        );
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && !blank(lines[i]) && lines[i].includes('|') && !interrupts(lines[i], flavour)) {
          const cells = tableCells(lines[i]);
          rows.push(head.map((_, k) => cells[k] ?? ''));
          i++;
        }
        out.push({ t: 'table', align, head, rows });
        continue;
      }
    }
    // A paragraph: up to a blank line or the start of another block.
    const para: string[] = [line];
    i++;
    while (i < lines.length && !blank(lines[i]) && !interrupts(lines[i], flavour)) {
      // Underlined headings, in pull requests only.
      if (flavour === 'full' && SETEXT.test(lines[i])) break;
      para.push(lines[i]);
      i++;
    }
    if (flavour === 'full' && i < lines.length && SETEXT.test(lines[i])) {
      out.push({ t: 'h', level: lines[i].trim().startsWith('=') ? 1 : 2, text: para.map((l) => l.trim()).join(' ') });
      i++;
      continue;
    }
    out.push({ t: 'p', text: flavour === 'commit' ? para.join('\n') : para.map((l) => l.trim()).join('\n') });
  }
  return out;
}

/** A list starting at `lines[start]`; returns it and the line after it. */
function parseList(lines: string[], start: number, flavour: Flavour, depth: number): [Block, number] {
  const first = ITEM.exec(lines[start])!;
  const ordered = /^\d/.test(first[2]);
  const bullet = ordered ? first[2].slice(-1) : first[2];
  const base = first[1].length;
  const items: { task: boolean | null; children: Block[] }[] = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[4] === undefined || m[1].length > base + 1 || m[1].length < base) break;
    if ((ordered ? m[2].slice(-1) : m[2]) !== bullet || /^\d/.test(m[2]) !== ordered) break;
    // Where the item's own text begins; continuation lines indented this far belong to it.
    const contentAt = m[1].length + m[2].length + Math.min(m[3]?.length ?? 1, 4);
    const body: string[] = [m[4]];
    i++;
    let sawBlank = false;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) {
        sawBlank = true;
        body.push('');
        i++;
        continue;
      }
      const indent = indentOf(line);
      if (indent >= contentAt || (indent > base && ITEM.test(line) && !sawBlank)) {
        body.push(line.slice(Math.min(indent, contentAt)));
      } else if (!sawBlank && !interrupts(line, flavour) && !ITEM.test(line)) {
        body.push(line.trim()); // a lazy continuation of the item's text
      } else break;
      sawBlank = false;
      i++;
    }
    while (body.length && blank(body[body.length - 1])) body.pop();
    let task: boolean | null = null;
    const box = /^\[([ xX])\][ \t]+/.exec(body[0]);
    if (box) {
      task = box[1] !== ' ';
      body[0] = body[0].slice(box[0].length);
    }
    const children = parseBlocks(body, flavour, depth + 1);
    items.push({ task, children });
    // Blank lines between items are fine; anything else ends the list.
    let j = i;
    while (j < lines.length && blank(lines[j])) j++;
    if (j < lines.length && ITEM.test(lines[j]) && indentOf(lines[j]) >= base && indentOf(lines[j]) <= base + 1) i = j;
    else break;
  }
  return [{ t: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items }, i];
}

// ---- inline ----------------------------------------------------------------------

const SAFE_URL = /^https?:\/\/[^\s<>"]+$/i;
const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
/** Emphasis opens only after these (or at the start) and closes only before
 *  these (or at the end), so `src/*.ts and e2e/*.mjs`, `snake_case_names`
 *  and `2 * 3` stay as written. */
const OPENS_AFTER = /[\s([{"'*_~>-]/;
const CLOSES_BEFORE = /[\s.,;:!?)\]}"'*_~-]/;
/** Tags dropped without a trace (their text stays): ones that only wrap, and
 *  block tags past the nesting Trellis reads. `<br>` becomes a line break.
 *  In pull request text only, and in lower case only: a commit message's `<span>` is a
 *  word about a tag, and `Vec<Span>` is not a tag at all. */
const DROPPED_TAG = /^<\/?(?:details|summary|p|div|span|font|center|picture|source|section|article|figure|figcaption)(?:\s[^<>]*)?\/?>/;
const BREAK_TAG = /^<br\s*\/?>/;
/** Inline HTML tags shown as what they mean, their content read as Markdown
 *  (`code` as text). Lower case only, as above. */
const INLINE_NAMES = 'b|strong|i|em|cite|var|dfn|code|tt|samp|a|sub|sup|kbd|s|del|strike|ins|u|small|mark|abbr|q';
const INLINE_TAG = new RegExp(`^<(${INLINE_NAMES})(?=[\\s/>])([^<>]*)>`);
const STRAY_CLOSE = new RegExp(`^</(?:${INLINE_NAMES})\\s*>`);
const INLINE_ELEMENT: Record<string, string> = { b: 'strong', i: 'em', cite: 'em', var: 'em', dfn: 'em', s: 'del', strike: 'del', tt: 'code', samp: 'code' };
/** `&lt;`, `&#60;`, `&#x3C;`: characters written as references. */
const ENTITY = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/;
const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', bull: '•', middot: '·', times: '×', divide: '÷', deg: '°', plusmn: '±', para: '¶', sect: '§',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', lArr: '⇐', rArr: '⇒', check: '✓', cross: '✗', star: '☆',
  ne: '≠', le: '≤', ge: '≥', infin: '∞', minus: '−', zwj: '\u200d', zwnj: '\u200c', shy: '\u00ad', euro: '€', pound: '£', yen: '¥', cent: '¢',
};

/** The character a reference stands for, or null for a name Trellis doesn't know. */
function entity(m: RegExpExecArray): string | null {
  // Own names only: `&constructor;` is not a reference.
  if (m[3] !== undefined) return Object.hasOwn(NAMED, m[3]) ? NAMED[m[3]] : null;
  const code = m[1] !== undefined ? parseInt(m[1], 10) : parseInt(m[2], 16);
  // Nothing, a lone surrogate or past Unicode is the replacement character, as browsers do.
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
}

/** HTML text as characters: tags gone, references read. A `<` that starts
 *  no tag (`a < 10`) stays. */
function htmlText(s: string): string {
  let out = '';
  let i = 0;
  const text = s.replace(/<\/?[A-Za-z][^<>]*>/g, '');
  while (i < text.length) {
    const m = text[i] === '&' ? ENTITY.exec(text.slice(i, i + 40)) : null;
    const c = m && entity(m);
    if (m && c !== null) {
      out += c;
      i += m[0].length;
    } else out += text[i++];
  }
  return out;
}

/** One attribute's value in a tag's attribute text, or null. */
function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+)))?(?=\\s|/|$)`, 'i').exec(attrs);
  if (!m) return null;
  return htmlText(m[1] ?? m[2] ?? m[3] ?? '');
}

/** Where the code spans in `text` are: a run of backticks to the next run
 *  as long. Each run is looked at once. */
function codeSpans(text: string): [number, number][] {
  const runs = [...text.matchAll(/`+/g)].map((m) => [m.index, m[0].length] as const);
  // Every run of each length, in order, and how far each list has been used.
  const byLength = new Map<number, number[]>();
  runs.forEach(([, length], n) => {
    const list = byLength.get(length);
    if (list) list.push(n);
    else byLength.set(length, [n]);
  });
  const used = new Map<number, number>();
  const spans: [number, number][] = [];
  let n = 0;
  while (n < runs.length) {
    const [start, length] = runs[n];
    const list = byLength.get(length)!;
    let at = used.get(length) ?? 0;
    while (at < list.length && list[at] <= n) at++;
    used.set(length, at);
    if (at < list.length) {
      const close = list[at];
      spans.push([start, runs[close][0] + length]);
      n = close + 1;
    } else n++;
  }
  return spans;
}

/** The inline tags in `text` that are closed, by where each opens: where its
 *  closing tag starts and ends, the same tag opened again inside it counted.
 *  Tags in code spans are text. One pass over the text, however many tags
 *  are never closed. */
function inlinePairs(text: string): Map<number, [number, number]> {
  const pairs = new Map<number, [number, number]>();
  const open = new Map<string, number[]>();
  const code = codeSpans(text);
  let span = 0;
  const re = new RegExp(`<(/?)(${INLINE_NAMES})(?=[\\s/>])[^<>]*>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    while (span < code.length && code[span][1] <= m.index) span++;
    if (span < code.length && code[span][0] <= m.index) continue;
    let stack = open.get(m[2]);
    if (!stack) open.set(m[2], (stack = []));
    if (!m[1]) stack.push(m.index);
    else if (stack.length) pairs.set(stack.pop()!, [m.index, m.index + m[0].length]);
  }
  return pairs;
}

/** A link to a web page. It has no handler of its own: the `Markdown`
 *  around it opens `data-href` in the browser (never in the app's window). */
function link(url: string, label: ReactNode, key: string, image = false): ReactNode {
  return (
    <a key={key} className={`md-link ${image ? 'md-image' : ''}`} role="link" tabIndex={0} data-href={url} data-tip={url}>
      {image && <Image size={12} aria-hidden="true" />}
      {label}
    </a>
  );
}

/** An inline HTML element, rebuilt: `<b>` as bold, `<a href>` as a link when
 *  the address is a web page's, `<code>` as code (its text as it is). */
function inlineElement(tag: string, attrs: string, inner: string, key: string, sub: (s: string) => ReactNode[]): ReactNode {
  if (tag === 'code' || tag === 'tt' || tag === 'samp') return <code key={key}>{htmlText(inner)}</code>;
  if (tag === 'a') {
    const href = attr(attrs, 'href');
    const label = sub(inner);
    return href && SAFE_URL.test(href) ? link(href, label, key) : <Fragment key={key}>{label}</Fragment>;
  }
  const Element = (INLINE_ELEMENT[tag] ?? tag) as 'span';
  return <Element key={key}>{sub(inner)}</Element>;
}

/** Inline Markdown in `text` as React nodes. */
function inline(text: string, flavour: Flavour, key = 'i', depth = 0): ReactNode[] {
  if (text.length > MAX_INLINE || depth > 12) return [text];
  const out: ReactNode[] = [];
  let plain = '';
  let n = 0;
  const flush = () => {
    if (plain) out.push(plain);
    plain = '';
  };
  const push = (node: ReactNode) => {
    flush();
    out.push(node);
  };
  const k = () => `${key}.${n++}`;
  const sub = (s: string) => inline(s, flavour, `${key}.${n}`, depth + 1);
  // Where each inline HTML tag closes, read once, when the first is met.
  let pairs: Map<number, [number, number]> | null = null;
  // Emphasis closes on the same marker with non-space just inside it.
  const span = (marker: string, at: number): [string, number] | null => {
    const after = text[at + marker.length];
    if (!after || /\s/.test(after)) return null;
    let j = at + marker.length;
    while (true) {
      j = text.indexOf(marker, j + 1);
      if (j < 0) return null;
      if (/\s/.test(text[j - 1])) continue;
      if (text[j - 1] === '\\') continue;
      // Not inside a word or a path: `snake_case_name`, `e2e/*.mjs`.
      const next = text[j + marker.length] ?? '';
      if (next && !CLOSES_BEFORE.test(next)) continue;
      // `*a**b*`: a closing `*` must not be part of a longer run.
      if (marker.length === 1 && text[j + 1] === marker) {
        j++;
        continue;
      }
      return [text.slice(at + marker.length, j), j + marker.length];
    }
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    // What follows, for the patterns below (only built where one may match).
    const rest = () => text.slice(i, i + 2048);
    let m: RegExpExecArray | null;
    if (c === '\\' && i + 1 < text.length && PUNCT.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (c === '`') {
      const run = /^`+/.exec(rest())![0];
      const close = text.indexOf(run, i + run.length);
      // The closing run must be exactly as long.
      let end = close;
      while (end >= 0 && text[end + run.length] === '`') end = text.indexOf(run, end + run.length + 1);
      if (end >= 0) {
        const code = text.slice(i + run.length, end).replace(/\n/g, ' ');
        push(<code key={k()}>{/^ .* $/.test(code) && code.trim() ? code.slice(1, -1) : code}</code>);
        i = end + run.length;
        continue;
      }
      plain += run;
      i += run.length;
      continue;
    }
    if (c === '<') {
      const r = rest();
      if ((m = /^<(https?:\/\/[^\s<>]+)>/i.exec(r))) {
        push(link(m[1], m[1], k()));
        i += m[0].length;
        continue;
      }
      // Screenshots in pull requests: a link to the picture, never fetched.
      if ((m = /^<img\s[^<>]*?\bsrc\s*=\s*["']?(https?:\/\/[^"'\s<>]+)["']?[^<>]*>/i.exec(r))) {
        const alt = /\balt\s*=\s*"([^"<>]*)"/i.exec(m[0])?.[1].trim();
        push(link(m[1], alt || 'image', k(), true));
        i += m[0].length;
        continue;
      }
      if (flavour === 'full' && (m = BREAK_TAG.exec(r))) {
        plain += '\n';
        i += m[0].length;
        continue;
      }
      if (flavour === 'full' && (m = INLINE_TAG.exec(r))) {
        pairs ??= inlinePairs(text);
        const close = pairs.get(i);
        // Without its closing tag, the tag is dropped and its text kept.
        if (close) {
          const inner = text.slice(i + m[0].length, close[0]);
          push(inlineElement(m[1], m[2], inner, k(), sub));
          i = close[1];
          continue;
        }
        i += m[0].length;
        continue;
      }
      // A closing tag left over (its opening one was in another paragraph) goes too.
      if (flavour === 'full' && (m = DROPPED_TAG.exec(r) ?? STRAY_CLOSE.exec(r))) {
        i += m[0].length;
        continue;
      }
    }
    if (c === '&' && flavour === 'full' && (m = ENTITY.exec(text.slice(i, i + 40)))) {
      const character = entity(m);
      if (character !== null) {
        plain += character;
        i += m[0].length;
        continue;
      }
    }
    if (c === '!' && text[i + 1] === '[' && (m = /^!\[([^\]\n]*)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)/.exec(rest()))) {
      const alt = m[1].trim() || 'image';
      push(SAFE_URL.test(m[2]) ? link(m[2], alt, k(), true) : <span key={k()}>{alt}</span>);
      i += m[0].length;
      continue;
    }
    if (c === '[' && (m = /^\[((?:[^\[\]\n]|\[[^\[\]\n]*\])+)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)/.exec(rest()))) {
      const label = sub(m[1]);
      push(SAFE_URL.test(m[2]) ? link(m[2], label, k()) : <Fragment key={k()}>{label}</Fragment>);
      i += m[0].length;
      continue;
    }
    if ((c === 'h' || c === 'H') && !WORD.test(text[i - 1] ?? '') && (m = /^https?:\/\/[^\s<>"]+/i.exec(rest()))) {
      // Trailing punctuation belongs to the sentence, and a closing bracket
      // only to the URL when it has a matching opening one.
      let url = m[0].replace(/[.,:;!?'"*_~]+$/, '');
      while (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
      push(link(url, url, k()));
      i += url.length;
      continue;
    }
    if (c === '*' || c === '_' || c === '~') {
      const before = text[i - 1] ?? '';
      const opensWord = before === '' || OPENS_AFTER.test(before);
      let runLength = 1;
      while (text[i + runLength] === c) runLength++;
      const triple = c !== '~' && opensWord && runLength >= 3 ? span(c.repeat(3), i) : null;
      if (triple) {
        push(
          <strong key={k()}>
            <em>{sub(triple[0])}</em>
          </strong>,
        );
        i = triple[1];
        continue;
      }
      const double = opensWord && runLength >= 2 ? span(c.repeat(2), i) : null;
      if (double) {
        const children = sub(double[0]);
        push(c === '~' ? <del key={k()}>{children}</del> : <strong key={k()}>{children}</strong>);
        i = double[1];
        continue;
      }
      const single = c !== '~' && opensWord && runLength === 1 ? span(c, i) : null;
      if (single) {
        push(<em key={k()}>{sub(single[0])}</em>);
        i = single[1];
        continue;
      }
      // An unmatched run is text.
      plain += c.repeat(runLength);
      i += runLength;
      continue;
    }
    plain += c;
    i++;
  }
  flush();
  return out;
}

// ---- rendering ---------------------------------------------------------------------

function renderBlocks(blocks: Block[], flavour: Flavour, key: string): ReactNode[] {
  return blocks.map((b, n) => {
    const k = `${key}-${n}`;
    const text = (s: string) => inline(s, flavour, k);
    switch (b.t) {
      case 'p':
        return <p key={k}>{text(b.text)}</p>;
      case 'h': {
        const H = `h${Math.min(6, b.level + 2)}` as 'h3';
        return (
          <H key={k} className={`md-h md-h${b.level}`}>
            {text(b.text)}
          </H>
        );
      }
      case 'code':
        return (
          <pre key={k} className="md-code" data-lang={b.lang || undefined}>
            <code>{b.text}</code>
          </pre>
        );
      case 'quote':
        return <blockquote key={k}>{renderBlocks(b.children, flavour, k)}</blockquote>;
      case 'hr':
        return <hr key={k} />;
      case 'table':
        return (
          <div key={k} className="md-table">
            <table>
              <thead>
                <tr>
                  {b.head.map((c, j) => (
                    <th key={j} style={{ textAlign: b.align[j] ?? undefined }}>
                      {inline(c, flavour, `${k}h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((c, j) => (
                      <td key={j} style={{ textAlign: b.align[j] ?? undefined }}>
                        {inline(c, flavour, `${k}r${r}c${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'list': {
        const items = b.items.map((item, j) => (
          <li key={j} className={item.task === null ? undefined : 'md-task'}>
            {item.task !== null && <input type="checkbox" checked={item.task} disabled readOnly aria-label={item.task ? 'Done' : 'Not done'} />}
            {/* A one-paragraph item shows its text without paragraph spacing. */}
            {item.children.length === 1 && item.children[0].t === 'p'
              ? inline(item.children[0].text, flavour, `${k}.${j}`)
              : renderBlocks(item.children, flavour, `${k}.${j}`)}
          </li>
        ));
        return b.ordered ? (
          <ol key={k} start={b.start === 1 ? undefined : b.start}>
            {items}
          </ol>
        ) : (
          <ul key={k}>{items}</ul>
        );
      }
    }
  });
}

/** Pull request text without its HTML comments (templates are full of
 *  them). Code keeps them: fenced blocks, indented blocks after a blank line
 *  and inline code are left as written. An unclosed comment hides the rest,
 *  as it does on GitHub. */
function withoutComments(source: string): string {
  if (!source.includes('<!--')) return source;
  const out: string[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (let line of source.split('\n')) {
    if (inComment) {
      const close = line.indexOf('-->');
      if (close < 0) continue;
      line = line.slice(close + 3);
      inComment = false;
    }
    if (fence) {
      const close = line.trim();
      if (close.startsWith(fence) && /^([`~])\1*$/.test(close)) fence = null;
      out.push(line);
      continue;
    }
    const opened = fenceOf(line);
    const indented = indentOf(line) >= 4 && (out.length === 0 || blank(out[out.length - 1]));
    if (opened || indented || !line.includes('<!--')) {
      if (opened) fence = opened.fence;
      out.push(line);
      continue;
    }
    let kept = '';
    let i = 0;
    while (i < line.length) {
      if (line[i] === '`') {
        // Inline code, to its closing run of the same length, is kept whole.
        let run = 1;
        while (line[i + run] === '`') run++;
        const close = line.indexOf('`'.repeat(run), i + run);
        const end = close < 0 ? i + run : close + run;
        kept += line.slice(i, end);
        i = end;
      } else if (line.startsWith('<!--', i)) {
        const close = line.indexOf('-->', i + 4);
        if (close < 0) {
          inComment = true;
          break;
        }
        i = close + 3;
      } else {
        kept += line[i++];
      }
    }
    out.push(kept);
  }
  return out.join('\n');
}

// ---- HTML blocks (pull request text) ---------------------------------------------------

type Align = 'left' | 'right' | 'center' | null;
interface HtmlElement {
  t: 'el';
  tag: string;
  align: Align;
  open: boolean;
  start: number | null;
  children: HtmlNode[];
}
type HtmlNode = { t: 'md'; text: string } | { t: 'pre'; text: string } | HtmlElement;

/** Tags that are or hold blocks. The text between them is read as Markdown.
 *  Sticky: matched where the reader is. A tag may run onto the next line. */
const BLOCK_TAG =
  /<(\/?)(details|summary|blockquote|div|center|p|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|dl|dt|dd|h[1-6]|pre|hr|picture|section|article|figure|figcaption)(?=[\s/>])([^<>]*)>/y;
/** Deeper than this, block tags are dropped and what they hold is shown flat. */
const MAX_HTML_DEPTH = 24;

/** A line past its quote markers and indentation: where a fence in a quote
 *  or a list item opens. */
const unquoted = (line: string) => line.replace(/^(?:[ \t]*>)*[ \t]*/, '');

/** Whether opening `tag` first closes `open`, as HTML does: a list item the
 *  next item, a cell the next cell or row, a paragraph any block. */
function closes(open: string, tag: string): boolean {
  if (open === 'p') return true;
  if (open === 'li') return tag === 'li';
  if (open === 'dt' || open === 'dd') return tag === 'dt' || tag === 'dd';
  if (open === 'td' || open === 'th') return tag === 'td' || tag === 'th' || tag === 'tr';
  if (open === 'tr') return tag === 'tr' || tag === 'thead' || tag === 'tbody' || tag === 'tfoot';
  if (open === 'thead' || open === 'tbody' || open === 'tfoot') return tag === 'thead' || tag === 'tbody' || tag === 'tfoot';
  return false;
}

const alignOf = (attrs: string): Align => {
  const a = attr(attrs, 'align')?.toLowerCase();
  return a === 'left' || a === 'right' || a === 'center' ? a : null;
};

/** Pull request text as a tree of its block HTML tags, with the Markdown
 *  between them as text. A block tag is read as one where HTML blocks begin:
 *  at the start of a line, or inside another; elsewhere (a table cell, a list
 *  item's text) it is left to the inline reader. Code (fenced, at any depth
 *  of quotes and lists; indented after a blank line; inline) is copied as it
 *  is; `<pre>` holds text, not Markdown. A tag closes the nearest open one of
 *  its name (and what is open inside it); a closing tag with nothing to close
 *  is dropped, and what is left open at the end ends there. */
function htmlTree(source: string): HtmlNode[] {
  const root: HtmlElement = { t: 'el', tag: '', align: null, open: false, start: null, children: [] };
  const stack: HtmlElement[] = [root];
  const top = () => stack[stack.length - 1];
  let md = '';
  const flush = () => {
    if (md) top().children.push({ t: 'md', text: md });
    md = '';
  };
  let i = 0;
  let atStart = true;
  let lastBlank = true;
  // In an indented code block: its lines go on while blank or indented.
  let indented = false;
  // Nothing but space and block tags on this line so far.
  let bare = true;
  while (i < source.length) {
    const nl = source.indexOf('\n', i);
    const lineEnd = nl < 0 ? source.length : nl;
    if (atStart) {
      const line = source.slice(i, lineEnd);
      bare = true;
      if (indented && (blank(line) || indentOf(line) >= 4)) {
        md += source.slice(i, lineEnd + 1);
        i = lineEnd + 1;
        lastBlank = blank(line);
        continue;
      }
      indented = false;
      const opened = fenceOf(unquoted(line));
      if (opened) {
        // To the end of the line closing the fence.
        let j = lineEnd + 1;
        while (j < source.length) {
          const e = source.indexOf('\n', j);
          const close = unquoted(source.slice(j, e < 0 ? source.length : e)).trim();
          j = e < 0 ? source.length : e + 1;
          if (close.startsWith(opened.fence) && /^([`~])\1*$/.test(close)) break;
        }
        md += source.slice(i, j);
        i = j;
        lastBlank = false;
        continue;
      }
      if (lastBlank && !blank(line) && indentOf(line) >= 4) {
        indented = true;
        md += source.slice(i, lineEnd + 1);
        i = lineEnd + 1;
        lastBlank = false;
        continue;
      }
      lastBlank = blank(line);
    }
    let j = i;
    let jumped = false;
    // Lengths of backtick runs with no closing run on this line: not looked for again.
    const unclosed = new Set<number>();
    while (j < lineEnd) {
      const c = source[j];
      if (c === '`') {
        let run = 1;
        while (source[j + run] === '`') run++;
        const close = unclosed.has(run) ? -1 : source.indexOf('`'.repeat(run), j + run);
        if (close < 0 || close >= lineEnd) unclosed.add(run);
        const end = close < 0 || close >= lineEnd ? j + run : close + run;
        md += source.slice(j, end);
        j = end;
        bare = false;
        continue;
      }
      if (c === '\\' && source[j + 1] === '<') {
        md += '\\<';
        j += 2;
        bare = false;
        continue;
      }
      let m: RegExpExecArray | null = null;
      if (c === '<' && (bare || stack.length > 1)) {
        BLOCK_TAG.lastIndex = j;
        m = BLOCK_TAG.exec(source);
      }
      if (!m) {
        md += c;
        j++;
        if (c !== ' ' && c !== '\t') bare = false;
        continue;
      }
      const [whole, closing, tag, attrs] = m;
      j += whole.length;
      // Past the deepest nesting read, opening tags are dropped; closing ones still close.
      if (closing || stack.length <= MAX_HTML_DEPTH) {
        flush();
        if (closing) {
          const at = stack.map((e) => e.tag).lastIndexOf(tag);
          if (at > 0) stack.length = at;
        } else {
          while (stack.length > 1 && closes(top().tag, tag)) stack.pop();
          if (tag === 'pre') {
            // Its text, to `</pre>`, wherever that is.
            const end = /<\/pre\s*>/g;
            end.lastIndex = j;
            const found = end.exec(source);
            const raw = source.slice(j, found ? found.index : source.length);
            top().children.push({ t: 'pre', text: htmlText(raw).replace(/^\n/, '').replace(/\n$/, '') });
            j = found ? found.index + found[0].length : source.length;
          } else {
            const start = tag === 'ol' ? parseInt(attr(attrs, 'start') ?? '', 10) : NaN;
            const el: HtmlElement = {
              t: 'el',
              tag,
              align: tag === 'center' ? 'center' : alignOf(attrs),
              open: tag === 'details' && attr(attrs, 'open') !== null,
              start: Number.isFinite(start) && start >= 0 && start < 1e9 ? start : null,
              children: [],
            };
            top().children.push(el);
            if (tag !== 'hr') stack.push(el);
          }
        }
      }
      // A tag (or a <pre>) that ran onto later lines: go on from its end.
      if (j > lineEnd) {
        i = j;
        atStart = false;
        jumped = true;
        break;
      }
    }
    if (jumped) continue;
    if (nl >= 0) md += '\n';
    i = lineEnd + 1;
    atStart = true;
  }
  flush();
  return root.children;
}

const TABLE_PARTS = new Set(['thead', 'tbody', 'tfoot']);

/** HTML nodes as React nodes. `flow`: what an item, a cell or a summary
 *  holds; a single paragraph of it shows as its text, without paragraph spacing. */
function renderHtml(nodes: HtmlNode[], key: string, flow = false): ReactNode[] {
  return nodes.map((node, n) => {
    const k = `${key}-${n}`;
    if (node.t === 'md') {
      const blocks = parseBlocks(node.text.split('\n'), 'full');
      return flow && blocks.length === 1 && blocks[0].t === 'p' ? (
        <Fragment key={k}>{inline(blocks[0].text, 'full', k)}</Fragment>
      ) : (
        <Fragment key={k}>{renderBlocks(blocks, 'full', k)}</Fragment>
      );
    }
    if (node.t === 'pre') {
      return (
        <pre key={k} className="md-code">
          <code>{node.text}</code>
        </pre>
      );
    }
    return renderElement(node, k);
  });
}

/** Only the elements among `nodes`: where text has no place (a table, a row, a list). */
const elementsOf = (nodes: HtmlNode[]) => nodes.filter((c): c is HtmlElement => c.t === 'el');
/** Text among elements where it has no place of its own is kept, in one. */
const strayText = (nodes: HtmlNode[]) => nodes.filter((c) => c.t !== 'el' && (c.t === 'pre' || !blank(c.text)));

function renderElement(el: HtmlElement, k: string): ReactNode {
  const style = el.align ? { textAlign: el.align } : undefined;
  const { tag, children } = el;
  switch (tag) {
    case 'details':
      return (
        <details key={k} className="md-details" open={el.open || undefined}>
          {renderHtml(children, k)}
        </details>
      );
    case 'summary':
      return (
        <summary key={k} className="md-summary">
          {renderHtml(children, k, true)}
        </summary>
      );
    case 'blockquote':
      return <blockquote key={k}>{renderHtml(children, k)}</blockquote>;
    case 'p':
      return (
        <div key={k} className="md-p" style={style}>
          {renderHtml(children, k, true)}
        </div>
      );
    case 'hr':
      return <hr key={k} />;
    case 'ul':
    case 'ol': {
      const items = children.map((c, n) =>
        c.t === 'el' && c.tag === 'li' ? renderElement(c, `${k}-${n}`) : c.t === 'md' && blank(c.text) ? null : <li key={`${k}-${n}`}>{renderHtml([c], `${k}-${n}`, true)}</li>,
      );
      return tag === 'ol' ? (
        <ol key={k} start={el.start ?? undefined}>
          {items}
        </ol>
      ) : (
        <ul key={k}>{items}</ul>
      );
    }
    case 'li':
    case 'dt':
    case 'dd': {
      const Item = tag as 'li';
      return <Item key={k}>{renderHtml(children, k, true)}</Item>;
    }
    case 'dl':
      return (
        <dl key={k} className="md-dl">
          {renderHtml(elementsOf(children), k)}
        </dl>
      );
    case 'table': {
      // Rows straight in the table go in a body of their own, as browsers put them.
      const parts: ReactNode[] = [];
      let rows: HtmlElement[] = [];
      const body = () => {
        if (rows.length) parts.push(<tbody key={`${k}-b${parts.length}`}>{rows.map((r, n) => renderRow(r, `${k}-b${parts.length}-${n}`))}</tbody>);
        rows = [];
      };
      for (const c of elementsOf(children)) {
        if (TABLE_PARTS.has(c.tag)) {
          body();
          const Part = c.tag as 'tbody';
          parts.push(<Part key={`${k}-p${parts.length}`}>{elementsOf(c.children).map((r, n) => renderRow(r, `${k}-p${parts.length}-${n}`))}</Part>);
        } else rows.push(c);
      }
      body();
      return (
        <Fragment key={k}>
          {renderHtml(strayText(children), `${k}-text`)}
          <div className="md-table">
            <table>{parts}</table>
          </div>
        </Fragment>
      );
    }
    case 'thead':
    case 'tbody':
    case 'tfoot':
    case 'tr':
      // Outside a table: what they hold, as blocks.
      return <div key={k}>{renderHtml(children, k)}</div>;
    case 'td':
    case 'th':
      return (
        <div key={k} style={style}>
          {renderHtml(children, k, true)}
        </div>
      );
    default: {
      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const H = `h${Math.min(6, level + 2)}` as 'h3';
        return (
          <H key={k} className={`md-h md-h${level}`} style={style}>
            {renderHtml(children, k, true)}
          </H>
        );
      }
      // div, center, picture, section, article, figure, figcaption.
      return (
        <div key={k} style={style}>
          {renderHtml(children, k)}
        </div>
      );
    }
  }
}

/** A table row: its cells; anything else in it, in a cell of its own. */
function renderRow(row: HtmlElement, k: string): ReactNode {
  if (row.tag !== 'tr') {
    return (
      <tr key={k}>
        <td>{renderElement(row, k)}</td>
      </tr>
    );
  }
  return (
    <tr key={k}>
      {row.children.map((c, n) => {
        if (c.t === 'el' && (c.tag === 'td' || c.tag === 'th')) {
          const Cell = c.tag as 'td';
          return (
            <Cell key={`${k}-${n}`} style={c.align ? { textAlign: c.align } : undefined}>
              {renderHtml(c.children, `${k}-${n}`, true)}
            </Cell>
          );
        }
        return c.t === 'md' && blank(c.text) ? null : <td key={`${k}-${n}`}>{renderHtml([c], `${k}-${n}`, true)}</td>;
      })}
    </tr>
  );
}

/** `text` as rich text. Links open in the default browser. */
export function Markdown({ text, flavour, className }: { text: string; flavour: Flavour; className?: string }) {
  const ctx = useApp();
  const nodes = useMemo(() => {
    const unix = text.replace(/\r\n?/g, '\n');
    // HTML comments (pull request templates are full of them) are left out.
    const source = flavour === 'full' ? withoutComments(unix) : unix;
    if (source.length > MAX_TEXT) return [<p key="plain">{source}</p>];
    // Pull request text: its HTML blocks, with Markdown in and around them.
    if (flavour === 'full') return renderHtml(htmlTree(source), 'b');
    return renderBlocks(parseBlocks(source.split('\n'), flavour), flavour, 'b');
  }, [text, flavour]);
  // Links are opened from here, by the address they carry.
  const follow = (e: MouseEvent | KeyboardEvent) => {
    const url = (e.target as Element).closest?.('[data-href]')?.getAttribute('data-href');
    if (!url || ('key' in e && e.key !== 'Enter')) return;
    e.preventDefault();
    e.stopPropagation();
    openLink(ctx, url);
  };
  return (
    <div className={`markdown md-${flavour} ${className ?? ''}`} onClick={follow} onKeyDown={follow}>
      {nodes}
    </div>
  );
}
