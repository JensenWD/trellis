// Bridge to the Rust core. Inside the desktop app this is Tauri IPC; in a
// plain browser (dev server) the same commands go over HTTP.
import { invoke } from '@tauri-apps/api/core';
import { TauriEvent, listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import type { RepoInfo } from './types.ts';

export const inTauri = '__TAURI_INTERNALS__' in window;

function message(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export async function core<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  if (inTauri) {
    try {
      return await invoke<T>('core', { cmd, args });
    } catch (e) {
      throw new Error(message(e));
    }
  }
  const res = await fetch('/invoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
  });
  const reply = await res.json();
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

export async function pickDirectory(title: string): Promise<string | null> {
  if (inTauri) {
    const picked = await open({ directory: true, multiple: false, title });
    return typeof picked === 'string' ? picked : null;
  }
  return window.prompt(`${title} (absolute path)`);
}

/** Folders dropped on the window (the desktop app only). */
export function onFolderDrop(cb: (paths: string[]) => void): () => void {
  if (!inTauri) return () => undefined;
  const pending = listen<{ paths?: string[] }>(TauriEvent.DRAG_DROP, (e) => cb(e.payload.paths ?? []));
  return () => void pending.then((off) => off());
}

export async function initialRepo(): Promise<string | null> {
  if (inTauri) return invoke<string | null>('initial_repo');
  return new URLSearchParams(location.search).get('repo');
}

/** Watches a repository's git directory and working tree for `onRepoChanged`. */
export function watch(repo: RepoInfo): void {
  if (inTauri) void invoke('watch', { dir: repo.commonDir, root: repo.root }).catch(() => undefined);
}

export function onRepoChanged(cb: () => void): () => void {
  if (!inTauri) return () => undefined;
  const pending = listen('repo-changed', cb);
  return () => void pending.then((off) => off());
}

/** Asks for the attention queue to be read now (after marking work
 *  reviewed, merging or discarding a workspace) rather than at the next tick. */
export function wakeAttention(): void {
  window.dispatchEvent(new Event('trellis-attention'));
}

/** Tells the app which repositories feed the attention queue (every open
 *  tab). It reads their agents on a thread of its own, sets the dock badge
 *  and sends each reading to `onAttention`. */
export function attentionRoots(roots: string[]): void {
  if (inTauri) void invoke('attention_roots', { roots }).catch(() => undefined);
}

export function onAttention(cb: (reading: { items: unknown[]; arrivals: unknown[] }) => void): () => void {
  if (!inTauri) return () => undefined;
  const pending = listen<{ items: unknown[]; arrivals: unknown[] }>('attention', (e) => cb(e.payload));
  return () => void pending.then((off) => off());
}
