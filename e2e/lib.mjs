// Shared helpers for the browser tests.
import { execFileSync } from 'node:child_process';

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** Waits until the visible repository has no operation or load in flight. */
export async function idle(page) {
  await page.waitForFunction(
    () => {
      const p = document.querySelector('.app:not([hidden]) .progress');
      return p && !p.classList.contains('on');
    },
    null,
    { timeout: 20000 },
  );
  await page.waitForTimeout(150);
}

export async function open(page, port, repo) {
  await page.goto(`http://127.0.0.1:${port}/?repo=${encodeURIComponent(repo)}`);
  await page.waitForSelector('.row');
  await idle(page);
}

/** Re-reads the repository, as the app does when its window regains focus. */
export async function refresh(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await idle(page);
}

export function checker() {
  let failures = 0;
  const check = (cond, label, extra) => {
    if (cond) console.log(`  ok   ${label}`);
    else {
      failures++;
      console.log(`  FAIL ${label}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`);
    }
  };
  return { check, failures: () => failures };
}

/** Opens every collapsed section, remote and folder in the visible sidebar. */
export async function expandSidebar(page) {
  for (let i = 0; i < 200; i++) {
    const closed = page.locator('.app:not([hidden]) .sidebar [aria-expanded="false"]');
    if (!(await closed.count())) return;
    await closed.first().click();
  }
  throw new Error('sidebar did not finish expanding');
}

/** The toolbar's ••• menu holds undo and redo (besides ⌘Z and ⇧⌘Z). */
const moreActions = (page) => page.click('.app:not([hidden]) .toolbar button[aria-label="More actions"]');

export async function undo(page) {
  await moreActions(page);
  await page.click('.menu-item:has(.menu-label:text-matches("^Undo: "))');
}

export async function redo(page) {
  await moreActions(page);
  await page.click('.menu-item:has(.menu-label:text-matches("^Redo: "))');
}

/** What undo would undo, as the menu names it: `Undo: Merge feature/x`. */
export async function undoLabel(page) {
  await moreActions(page);
  const label = await page.locator('.menu-item .menu-label').first().textContent();
  await page.keyboard.press('Escape');
  return label;
}

/** An item of the toolbar's Stash ▾ menu. */
export async function stashMenu(page, label) {
  await page.click('.app:not([hidden]) .tool-btn:has-text("Stash")');
  await page.click(`.menu-item:has-text("${label}")`);
}
