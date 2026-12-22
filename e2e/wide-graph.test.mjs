// A history with many parallel branches: commits keep their pictures and
// their spacing, the graph column shows five lanes, and the rest are reached
// by scrolling it sideways.
import { git, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  for (let i = 0; i < 14; i++) {
    const sha = git(work, 'commit-tree', 'main^{tree}', '-p', 'main~1', '-m', `Parallel ${i}`).trim();
    git(work, 'branch', `parallel/${i}`, sha);
  }
  await open(page, port, work);
  const row = (subject) => page.locator(`.row:has(.cell.subject:text-is("${subject}"))`);
  check((await page.locator('.row.commit .avatar').count()) > 14, 'pictures however many lanes there are');
  const column = await page.locator('.graph-head .head-graph').boundingBox();
  check(Math.round(column.width) === 17 * 2 + 4 * 26 + 13, 'the column shows five lanes and half the next', column.width);

  // The lanes' own scrollbar, under the column only.
  const bar = page.locator('.graph-xbar > div');
  const b = await bar.boundingBox();
  check(Math.abs(b.x - column.x) < 1 && Math.abs(b.width - column.width) < 1, 'the scrollbar is as wide as the column', b);
  const inView = async (subject) => {
    const a = await row(subject).locator('.avatar').boundingBox();
    return a.x >= column.x && a.x + a.width <= column.x + column.width;
  };
  const seen = async () => {
    const out = [];
    for (let i = 0; i < 14; i++) if (await inView(`Parallel ${i}`)) out.push(i);
    return out;
  };
  const first = await seen();
  check(first.length > 0 && first.length <= 5, 'at first, only the first lanes are in view', first);
  const subjectX = (await row('Parallel 0').locator('.subject').boundingBox()).x;

  // A sideways swipe over the graph scrolls the lanes, and nothing else.
  await page.mouse.move(column.x + 40, column.y + 200);
  await page.mouse.wheel(2000, 0);
  await page.waitForFunction(() => document.querySelector('.graph-xbar > div').scrollLeft > 0);
  await page.waitForTimeout(100);
  const later = await seen();
  check(later.length > 0 && later.every((i) => !first.includes(i)), 'a sideways swipe brings the last lanes', later);
  check((await row('Parallel 0').locator('.subject').boundingBox()).x === subjectX, 'the messages stay where they are');
  const top = () => page.locator('.graph-scroll').evaluate((el) => el.scrollTop);
  await page.mouse.wheel(0, 60);
  await page.waitForFunction(() => document.querySelector('.graph-scroll').scrollTop > 0);
  check((await top()) > 0, 'an ordinary scroll still goes through the commits');

  // Jumping to a search match brings its lane into view.
  const far = `Parallel ${first[0]}`;
  await page.fill('input[aria-label="Search commits"]', far);
  await page.press('input[aria-label="Search commits"]', 'Enter');
  await page.waitForTimeout(150);
  check(await inView(far), 'jumping to a commit shows its lane');
  await page.fill('input[aria-label="Search commits"]', '');

  // Wide enough for every lane: nothing left to scroll.
  await page.evaluate(() => localStorage.setItem('trellis.columns', JSON.stringify({ version: 2, order: ['refs', 'graph', 'subject', 'author', 'date', 'sha'], hidden: ['sha', 'refs'], widths: { graph: 600 } })));
  await page.reload();
  await page.waitForSelector('.row');
  await idle(page);
  check((await bar.count()) === 0, 'no scrollbar when every lane fits');
}
