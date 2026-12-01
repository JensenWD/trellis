// Author pictures. A GitHub "noreply" address maps straight to its GitHub
// avatar; any other address is looked up on Gravatar by a SHA-256 hash of the
// address (the address itself is never sent). With no picture (`d=404`), or
// when pictures are turned off, the author's initials are drawn instead.
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { LANE_COLORS } from './ui.tsx';

const SETTING_KEY = 'trellis.avatars';

export function avatarsEnabled(): boolean {
  try {
    return localStorage.getItem(SETTING_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setAvatarsEnabled(on: boolean) {
  try {
    if (on) localStorage.removeItem(SETTING_KEY);
    else localStorage.setItem(SETTING_KEY, 'off');
  } catch {
    /* not remembered */
  }
}

const NOREPLY = /^(?:(\d+)\+)?([^@\s]+)@users\.noreply\.github\.com$/;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Picture URLs by address; null when there is no way to look one up. */
const resolved = new Map<string, string | null>();
const pending = new Map<string, Promise<string | null>>();
/** URLs that failed to load (no picture), so they are not asked for again. */
const failed = new Set<string>();

/** Pixel size requested; drawn smaller, so it stays sharp on HiDPI screens. */
const REQUEST_SIZE = 64;

export function avatarUrl(email: string): Promise<string | null> {
  const address = email.trim().toLowerCase();
  if (resolved.has(address)) return Promise.resolve(resolved.get(address)!);
  let job = pending.get(address);
  if (!job) {
    job = (async () => {
      const github = NOREPLY.exec(address);
      if (github) {
        const [, id, user] = github;
        return id
          ? `https://avatars.githubusercontent.com/u/${id}?s=${REQUEST_SIZE}&v=4`
          : `https://github.com/${encodeURIComponent(user)}.png?size=${REQUEST_SIZE}`;
      }
      if (!address.includes('@') || !globalThis.crypto?.subtle) return null;
      return `https://gravatar.com/avatar/${await sha256(address)}?s=${REQUEST_SIZE}&d=404`;
    })()
      .catch(() => null)
      .then((url) => {
        resolved.set(address, url);
        return url;
      });
    pending.set(address, job);
  }
  return job;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return letters.map((w) => [...w][0]?.toUpperCase() ?? '').join('') || '?';
}

function colorFor(text: string): string {
  let hash = 0;
  for (const ch of text.toLowerCase()) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return LANE_COLORS[Math.abs(hash) % LANE_COLORS.length];
}

/** A round picture of the author, over their initials until it loads. */
export function Avatar({
  email,
  name,
  size,
  enabled = true,
  style,
}: {
  email: string;
  name: string;
  size: number;
  enabled?: boolean;
  style?: CSSProperties;
}) {
  const address = email.trim().toLowerCase();
  const [url, setUrl] = useState<string | null>(() => resolved.get(address) ?? null);
  const [loaded, setLoaded] = useState(false);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void avatarUrl(address).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [address, enabled]);

  const show = enabled && url && !broken && !failed.has(url);
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.42), background: colorFor(address || name), ...style }}
      aria-hidden="true"
    >
      {initials(name)}
      {show && (
        <img
          src={url}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          className={loaded ? 'loaded' : undefined}
          onLoad={() => setLoaded(true)}
          onError={() => {
            failed.add(url);
            setBroken(true);
          }}
        />
      )}
    </span>
  );
}
