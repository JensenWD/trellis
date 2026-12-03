// The unstaged and staged lists are as tall as their files, not half the
// panel each; once both have more than fits, the divider between them
// shares the room, and dragging it still resizes them.
import fs from 'node:fs';
import { git, idle, open, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  await page.click('.row.wip');
  const unstaged = page.locator('.wip-panel .file-group.wip-unstaged');
  const staged = page.locator('.wip-panel .file-group.wip-staged');
  await unstaged.locator('.file-row').first().waitFor();
  const box = (l) => l.evaluate((el) => el.getBoundingClientRect().toJSON());
  /** How much taller a list is than what is in it. */
  const slack = (l) =>
    l.evaluate((el) => {
      const inner = [...el.children].reduce((sum, c) => sum + c.getBoundingClientRect().height, 0);
      return el.getBoundingClientRect().height - inner - parseFloat(getComputedStyle(el).borderTopWidth);
    });

  // A few files: each list fits them, with nothing between the two.
  check(Math.abs(await slack(unstaged)) < 1, 'the unstaged list is as tall as its files', await slack(unstaged));
  check(Math.abs(await slack(staged)) < 1, 'so is the staged list', await slack(staged));
  const form = await box(page.locator('.wip-panel .commit-form'));
  const panel = await box(page.locator('.wip-panel'));
  check(Math.abs(form.bottom - panel.bottom) < 1, 'the commit form stays at the bottom');
  check((await box(staged)).bottom < form.top - 100, 'the room left over is under the lists, above the form');

  // Many unstaged files: that list takes the room the staged one doesn't use.
  for (let i = 0; i < 40; i++) fs.writeFileSync(`${work}/many-${String(i).padStart(2, '0')}.txt`, `${i}\n`);
  await refresh(page);
  await page.waitForFunction(() => document.querySelectorAll('.wip-unstaged .file-row').length > 40);
  check(Math.abs(await slack(staged)) < 1, 'a short staged list keeps its own height');
  const full = await box(unstaged);
  check((await box(staged)).bottom > (await box(page.locator('.wip-panel .commit-form'))).top - 2, 'the long unstaged list fills the rest');
  check(full.height > (panel.height - form.height) / 2, 'more than half the room', full.height);
  check(await unstaged.locator('.file-list').evaluate((el) => el.scrollHeight > el.clientHeight), 'and scrolls');

  // Both long: the divider's share, half each by default.
  for (let i = 0; i < 20; i++) git(work, 'add', `many-${String(i).padStart(2, '0')}.txt`);
  await refresh(page);
  await page.waitForFunction(() => document.querySelectorAll('.wip-staged .file-row').length > 20);
  const [u, s] = [await box(unstaged), await box(staged)];
  check(Math.abs(u.height - s.height) < 2, 'two long lists split the room evenly', [u.height, s.height]);

  // Dragging the divider moves the split.
  const handle = page.locator('.wip-panel .pane-split[data-pane="wip"]');
  const h = await box(handle);
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2 + 60, { steps: 4 });
  await page.mouse.up();
  const [u2, s2] = [await box(unstaged), await box(staged)];
  check(Math.abs(u2.height - u.height - 60) < 3 && Math.abs(s.height - s2.height - 60) < 3, 'dragging the divider still resizes them', [u2.height, s2.height]);
  // So does the keyboard.
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  check(Math.abs((await box(unstaged)).height - (u2.height - 16)) < 3, 'and its arrow keys');
  await page.keyboard.press('Home');
  check(Math.abs((await box(unstaged)).height - u.height) < 2, 'Home puts it back');
  await idle(page);
}
