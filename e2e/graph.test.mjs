// Graph controls: hide and solo refs (remembered, never flipping on first
// paint), author filter, and column hide / resize / reorder.
import { expandSidebar, git, idle, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  // Record whether a commit ever appears, from before the app's first paint.
  await page.addInitScript(() => {
    window.__appeared = new Set();
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('.row .cell.subject')) window.__appeared.add(el.textContent);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await open(page, port, work);
  await expandSidebar(page);
  const subjects = () => page.locator('.row .cell.subject').allTextContents();
  const local = (name) => page.locator(`.sidebar [data-ref="refs/heads/${name}"]`);
  const menu = async (locator, item) => {
    await locator.click({ button: 'right' });
    await page.click(`.menu-item:text-is("${item}")`);
    await idle(page);
  };

  const all = await subjects();
  check(all.includes('Add search box') && all.includes('Rank search results'), 'feature/search commits drawn at first');

  // Hide feature/search: its two commits go, the ref stays in the sidebar.
  await menu(local('feature/search'), 'Hide in graph');
  let now = await subjects();
  check(!now.includes('Add search box') && !now.includes('Rank search results'), 'hiding removes its commits');
  check(now.length === all.length - 2, 'exactly two rows fewer');
  check((await page.locator('.graph-filter').innerText()).includes('1 hidden'), 'banner says something is hidden');
  check((await page.locator('.ref-badge:has-text("feature/search")').count()) === 0, 'its badge is gone');
  check((await local('feature/search').getAttribute('class')).includes('filtered'), 'sidebar marks it hidden');

  // The checked-out branch cannot be hidden.
  await local('main').click({ button: 'right' });
  check(await page.locator('.menu-item:has-text("checked out: always shown")').isDisabled(), 'hide is disabled for the checked-out branch');
  await page.keyboard.press('Escape');

  // Reload: the filter is remembered and the first paint (from the cache) is
  // already filtered.
  await page.reload();
  await page.waitForSelector('.row');
  await idle(page);
  await expandSidebar(page);
  let appeared = await page.evaluate(() => [...window.__appeared]);
  check(!appeared.includes('Add search box'), 'reload never shows the hidden commits, not even briefly');

  // Change the remembered filter behind the app's back (solo hotfix): the
  // cache was drawn with another filter and must not be used.
  const root = await page.evaluate(() => Object.keys(localStorage).find((k) => k.startsWith('trellis.graph.')));
  await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ hide: [], solo: ['refs/heads/hotfix'] })), root);
  await page.reload();
  await page.waitForSelector('.row');
  await idle(page);
  await expandSidebar(page);
  appeared = await page.evaluate(() => [...window.__appeared]);
  const ancestry = git(work, 'log', '--format=%s', 'hotfix').trim().split('\n');
  check(!appeared.includes('Tune startup performance') && !appeared.includes('Add search box'), 'first paint already soloed (stale cache skipped)', appeared);
  now = (await subjects()).filter((s) => !s.startsWith('Uncommitted'));
  check(JSON.stringify(now) === JSON.stringify(ancestry), 'solo hotfix shows only its ancestry', now);
  check((await page.locator('.graph-filter').innerText()).includes('Showing only hotfix'), 'solo banner');
  await page.click('.graph-filter button:text-is("Show all")');
  await idle(page);
  check((await subjects()).length === all.length, 'Show all restores every row');

  // Solo from the menu, then stop.
  await menu(local('hotfix'), 'Solo (show only this)');
  check((await subjects()).filter((s) => !s.startsWith('Uncommitted')).length === ancestry.length, 'solo from the menu');
  await menu(local('hotfix'), 'Stop soloing');
  check((await subjects()).length === all.length, 'stop soloing');

  // A commit outside the drawn graph is reported instead of silently ignored.
  await menu(local('feature/search'), 'Hide in graph');
  await local('feature/search').click();
  await page.waitForSelector('.detail .commit-subject:text-is("Rank search results")');
  await page.locator('.detail .file-row:has(.file-name:text-is("search.txt"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("File history")');
  await page.waitForSelector('.history-item.active');
  await page.click('.history-item.active button:text-is("Show in graph")');
  check(await page.waitForSelector('.toast.error:has-text("not in the loaded history")').then(() => true, () => false), 'hidden commit: says it is not drawn');
  await page.click('.file-view button[aria-label="Close file view"]');
  await page.click('.graph-filter button:text-is("Show all")');
  await idle(page);

  // Author filter: dims other authors and jumps between matches.
  await page.click('button[aria-label="Filter by author"]');
  await page.click('.menu-item:text-is("Grace Remote (1)")');
  check((await page.locator('.row:not(.dim)').count()) === 1, 'only Grace\'s commit stays bright');
  check((await page.locator('.row').count()) === all.length, 'no rows removed');
  await page.click('button[aria-label="Next match"]');
  check((await page.locator('.row.selected .cell.subject').innerText()) === 'Document the release process', 'jump selects the match');
  check((await page.locator('.match-count').innerText()) === '1 of 1', 'match counter');
  await page.fill('input[aria-label="Search commits"]', 'login');
  check((await page.locator('.row:not(.dim)').count()) === 0, 'search and author filter combine');
  await page.fill('input[aria-label="Search commits"]', '');
  await page.click('button[aria-label="Clear author filter"]');
  check((await page.locator('.row.dim').count()) === 0, 'author filter cleared');

  // Columns: the hash is hidden by default, to give the message room.
  const heads = () => page.locator('.graph-head .head-label').allTextContents();
  check(!(await heads()).includes('Hash') && (await page.locator('.row .cell.sha').count()) === 0, 'hash column hidden by default');
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Show Hash column")');
  check((await heads()).includes('Hash'), 'hash column can be shown');

  // Hide Author; it stays hidden however wide the window is.
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Hide Author column")');
  check(!(await heads()).includes('Author') && (await page.locator('.row .cell.author').count()) === 0, 'author column hidden');
  await page.setViewportSize({ width: 2400, height: 950 });
  await page.waitForTimeout(200);
  check(!(await heads()).includes('Author'), 'a user hide wins over the automatic layout');
  check((await heads()).includes('Date'), 'date shown when there is room');
  // Narrow: the refs fold into the message first; the date goes only when
  // the message still lacks room (here, once Author is shown again).
  await page.setViewportSize({ width: 1100, height: 950 });
  await page.waitForTimeout(200);
  check(!(await heads()).includes('Branch / Tag') && (await heads()).includes('Date'), 'narrow window folds the refs first', await heads());
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Show Author column")');
  check((await heads()).includes('Author') && !(await heads()).includes('Date'), 'then drops the date by itself', await heads());
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Hide Author column")');
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.waitForTimeout(200);

  // Resize the refs column by dragging its border.
  const refsHead = page.locator('.graph-head .head-refs');
  const before = (await refsHead.boundingBox()).width;
  const handle = await page.locator('.graph-head .head-refs .col-resize').boundingBox();
  await page.mouse.move(handle.x + 3, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 63, handle.y + handle.height / 2, { steps: 5 });
  await page.mouse.up();
  const after = (await refsHead.boundingBox()).width;
  check(Math.abs(after - before - 60) <= 2, `refs column resized by 60px (${before} → ${after})`);

  // Reorder: Hash before Branch / Tag. The badge line needs the badges right
  // next to the graph, so it is only drawn while they are adjacent.
  const connectors = () => page.locator('.row .graph-cell path[opacity="0.45"]').count();
  check((await connectors()) > 0, 'badge lines drawn with refs next to the graph');
  // Moved from the strip above the rows: right-click over the column.
  const moveColumn = async (head, label, dir) => {
    await page.locator(`.graph-head .head-${head}`).click({ button: 'right' });
    await page.click(`.menu-item:text-is("Move ${label} column ${dir}")`);
  };
  for (let i = 0; i < 6 && (await heads())[0] !== 'Hash'; i++) await moveColumn('sha', 'Hash', 'left');
  check((await heads())[0] === 'Hash', 'Hash moved to the front', await heads());
  await page.locator('.graph-head .head-sha').click({ button: 'right' });
  check(await page.locator('.menu-item:text-is("Move Hash column left")').isDisabled(), 'the first column moves no further left');
  await page.keyboard.press('Escape');
  await moveColumn('refs', 'Branch / Tag', 'right');
  const order = await heads();
  check(order.indexOf('Branch / Tag') > order.indexOf('Graph'), 'refs moved right of the graph', order);
  check((await connectors()) === 0, 'badge lines not drawn when refs are not next to the graph');

  // Remembered across reloads.
  await page.reload();
  await page.waitForSelector('.row');
  check(JSON.stringify(await heads()) === JSON.stringify(order), 'column order remembered');
  check(Math.abs((await page.locator('.graph-head .head-refs').boundingBox()).width - after) <= 2, 'column width remembered');
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Reset columns")');
  check((await heads())[0] === 'Branch / Tag' && (await heads()).includes('Author') && !(await heads()).includes('Hash'), 'reset columns');
  check((await connectors()) > 0, 'badge lines back');
  await migration({ page, port, work, check });
}

/** Column settings saved before the hash was hidden by default lose it once. */
export async function migration({ page, port, work, check }) {
  await page.evaluate(() =>
    localStorage.setItem('trellis.columns', JSON.stringify({ order: ['refs', 'graph', 'subject', 'author', 'date', 'sha'], hidden: [], widths: { refs: 200 } })),
  );
  await page.reload();
  await page.waitForSelector('.row');
  const heads = await page.locator('.graph-head .head-label').allTextContents();
  check(!heads.includes('Hash') && heads.includes('Author'), 'old settings: hash hidden once, the rest kept', heads);
  check(Math.round((await page.locator('.graph-head .head-refs').boundingBox()).width) === 200, 'old widths kept');
  void port;
  void work;
}
