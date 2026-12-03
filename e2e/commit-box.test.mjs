// The commit box: a quiet count of the summary's length that turns amber
// past 72 characters, and the commit shortcut said in the Commit button.
import { open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  await page.click('.row.wip');
  const box = page.locator('.commit-form textarea');
  const count = page.locator('.commit-form .summary-count');
  await box.waitFor();
  const colour = (name) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  const rgb = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
  };

  check((await count.count()) === 0, 'no count while the box is empty');
  await box.fill('Tune the search ranking');
  check((await count.innerText()) === '23', 'the summary is counted', await count.innerText());
  check((await count.evaluate((el) => getComputedStyle(el).color)) === rgb(await colour('--faint')), 'quietly');
  await box.fill(`${'x'.repeat(72)}\n\nA body of any length is not counted, however long it goes on for.`);
  check((await count.innerText()) === '72' && !(await count.getAttribute('class')).includes('over'), 'only the first line counts; 72 is still fine');
  await box.fill('y'.repeat(73));
  check((await count.getAttribute('class')).includes('over'), 'past 72 it is over');
  check((await count.evaluate((el) => getComputedStyle(el).color)) === rgb(await colour('--warn')), 'and amber');
  await box.fill('😀'.repeat(10));
  check((await count.innerText()) === '10', 'characters are counted as seen');

  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  const keys = await page.locator('.commit-form button.primary kbd').innerText();
  check(keys === (mac ? '⌘↵' : 'Ctrl+Enter'), 'the Commit button says its shortcut', keys);
  check(((await page.locator('.commit-form button.primary').getAttribute('data-tip')) ?? '').startsWith(mac ? '⌘↵ commits' : 'Ctrl+Enter commits'), 'and its tooltip, in the same words');
}
