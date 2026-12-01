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
  await badge.hover();
  const tip = page.locator('.tooltip');
  await tip.waitFor();
  check((await tip.innerText()).includes(LONG), 'hovering the badge shows the full name', await tip.innerText());
  await page.mouse.move(5, 5);
  await page.waitForTimeout(100);
  check((await tip.count()) === 0, 'the tooltip goes away');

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
