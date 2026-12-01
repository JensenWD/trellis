// Graph filter: refs hidden from the graph, or soloed (only their history is
// shown). Remembered per repository. The core builds the log from it, so the
// first paint, the complete snapshot and the cache all agree.
import type { RefInfo } from './types.ts';

export interface GraphFilter {
  /** Full ref names; an entry ending in `/` covers everything under it. */
  hide: string[];
  solo: string[];
}

export const NO_FILTER: GraphFilter = { hide: [], solo: [] };

const key = (root: string) => `trellis.graph.${root}`;

const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && x.startsWith('refs/')) : [];

const tidy = (list: string[]) => [...new Set(list)].sort();

export function normalize(filter: GraphFilter): GraphFilter {
  return { hide: tidy(filter.hide), solo: tidy(filter.solo).filter((n) => !n.endsWith('/')) };
}

export function loadFilter(root: string): GraphFilter {
  try {
    const raw = JSON.parse(localStorage.getItem(key(root)) ?? 'null') as Partial<GraphFilter> | null;
    return normalize({ hide: names(raw?.hide), solo: names(raw?.solo) });
  } catch {
    return NO_FILTER;
  }
}

export function saveFilter(root: string, filter: GraphFilter) {
  try {
    if (isEmpty(filter)) localStorage.removeItem(key(root));
    else localStorage.setItem(key(root), JSON.stringify(filter));
  } catch {
    /* not remembered */
  }
}

export const isEmpty = (f: GraphFilter) => f.hide.length === 0 && f.solo.length === 0;

export function same(a: GraphFilter | null | undefined, b: GraphFilter): boolean {
  const x = normalize(a ?? NO_FILTER);
  const y = normalize(b);
  return x.hide.join('\n') === y.hide.join('\n') && x.solo.join('\n') === y.solo.join('\n');
}

export function isHidden(filter: GraphFilter, name: string): boolean {
  return filter.hide.some((h) => h === name || (h.endsWith('/') && name.startsWith(h)));
}

export function isSoloed(filter: GraphFilter, name: string): boolean {
  return filter.solo.includes(name);
}

const toggle = (list: string[], name: string) => (list.includes(name) ? list.filter((n) => n !== name) : [...list, name]);

export const toggleHidden = (f: GraphFilter, name: string): GraphFilter => normalize({ ...f, hide: toggle(f.hide, name) });
export const toggleSolo = (f: GraphFilter, name: string): GraphFilter => normalize({ ...f, solo: toggle(f.solo, name) });

/** Drops names of refs that no longer exist (prefix entries are kept). */
export function prune(filter: GraphFilter, refs: RefInfo[]): GraphFilter {
  const exists = new Set(refs.map((r) => r.name));
  const keep = (n: string) => n.endsWith('/') || exists.has(n);
  return { hide: filter.hide.filter(keep), solo: filter.solo.filter(keep) };
}

/** A ref the user should currently see in the graph (badge and history). */
export function isShown(filter: GraphFilter, ref: RefInfo): boolean {
  if (ref.current) return true;
  if (filter.solo.length) return isSoloed(filter, ref.name);
  return !isHidden(filter, ref.name);
}
