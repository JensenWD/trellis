// Hovering a truncated name shows it in full (the macOS webview never shows
// native title tooltips, so the app draws its own).
import { expandSidebar, git, open } from './lib.mjs';

const LONG = 'astra/feature-102-with-a-very-long-branch-name-that-cannot-fit';

export default async function ({ page, port, work, check }) {
  git(work, 'branch', LONG, 'main');
  await open(page, port, work);

  const badge = page.locator('.ref-badge', { hasText: 'astra/feature-102' });
  const clipped = await badge.locator('span').evaluate((el) => el.scrollWidth > el.clientWidth);
  check(clipped, 'the badge is truncated in the graph');
  // Hovering expands the pills in place, over the graph, to full length.
  await badge.hover();
  const full = page.locator('.refs-full .ref-badge', { hasText: LONG });
  await full.waitFor();
  check((await full.locator('span').textContent()) === LONG, 'hovering expands the pill to the full name');
  check(await full.locator('span').evaluate((el) => el.scrollWidth <= el.clientWidth), 'nothing truncated while expanded');
  const cell = await page.locator('.cell.refs.expanded').boundingBox();
  const grown = await page.locator('.refs-full').boundingBox();
  check(grown.width > cell.width, 'the expanded pills grow past the column over the graph');
  await full.hover();
  check((await page.locator('.refs-full').count()) === 1, 'stays open while hovering the expanded pill');
  await page.mouse.move(5, 5);
  check((await page.locator('.refs-full').count()) === 0, 'collapses when the mouse leaves');
  const tip = page.locator('.tooltip');

  await expandSidebar(page);
  await page.locator(`.sidebar [data-ref="refs/heads/${LONG}"]`).hover();
  await tip.waitFor();
  check((await tip.innerText()).startsWith(LONG), 'hovering the sidebar entry shows the full name');

  // Only app tooltips: no native ones would double up in a browser.
  check((await page.locator('[title]').count()) === 0, 'no native title tooltips left');
  await page.locator('.tool-btn:has-text("Fetch")').hover();
  await tip.waitFor();
  check((await tip.innerText()) === 'Fetch all remotes', 'toolbar buttons explain themselves too');
}
