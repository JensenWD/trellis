// The heavy part of syntax highlighting, loaded on demand by highlight.ts.
// Prism is used only for tokenizing; markup is produced by highlight.ts.
import './prism-manual.ts';
import Prism from 'prismjs';
// Grammars, dependencies first. Core already has markup, css, clike, javascript.
import 'prismjs/components/prism-markup-templating';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-kotlin';
import 'prismjs/components/prism-swift';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-csharp';
import 'prismjs/components/prism-ruby';
import 'prismjs/components/prism-php';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-toml';
import 'prismjs/components/prism-ini';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-markdown';
import 'prismjs/components/prism-scss';
import 'prismjs/components/prism-lua';
import 'prismjs/components/prism-docker';
import 'prismjs/components/prism-makefile';
import type { Highlighter, Segment } from './highlight.ts';

/** Token types that get a class; anything else is plain text. */
const KNOWN = new Set([
  'atrule',
  'attr-name',
  'attr-value',
  'boolean',
  'builtin',
  'char',
  'class-name',
  'comment',
  'constant',
  'deleted',
  'doctype',
  'entity',
  'function',
  'important',
  'inserted',
  'keyword',
  'macro',
  'namespace',
  'number',
  'operator',
  'prolog',
  'property',
  'punctuation',
  'regex',
  'selector',
  'string',
  'symbol',
  'tag',
  'title',
  'url',
  'variable',
]);

type Stream = string | Prism.Token | (string | Prism.Token)[];

function classes(token: Prism.Token): string[] {
  const alias = Array.isArray(token.alias) ? token.alias : token.alias ? [token.alias] : [];
  return [token.type, ...alias].filter((c) => KNOWN.has(c)).map((c) => `tk-${c}`);
}

function flatten(stream: Stream, inherited: string[], out: Segment[]) {
  if (typeof stream === 'string') {
    if (stream) out.push({ text: stream, cls: inherited.join(' ') });
  } else if (Array.isArray(stream)) {
    for (const part of stream) flatten(part, inherited, out);
  } else {
    flatten(stream.content as Stream, [...inherited, ...classes(stream)], out);
  }
}

export const highlighter: Highlighter = {
  lines(text, language) {
    const grammar = Prism.languages[language];
    if (!grammar) return text.split('\n').map((line) => (line ? [{ text: line, cls: '' }] : []));
    const segments: Segment[] = [];
    flatten(Prism.tokenize(text, grammar), [], segments);
    const lines: Segment[][] = [[]];
    for (const seg of segments) {
      seg.text.split('\n').forEach((piece, i) => {
        if (i > 0) lines.push([]);
        if (piece) lines[lines.length - 1].push({ text: piece, cls: seg.cls });
      });
    }
    return lines;
  },
};
