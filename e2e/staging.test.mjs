// Hunk and line staging from the diff view.
import fs from 'node:fs';
import { git, idle, open, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const OLD = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfourteen\nfifteen\nsixteen\n';
  const NEW = 'zero\none\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfifteen\nsixteen\nseventeen\n';
  const read = (p) => fs.readFileSync(`${work}/${p}`, 'utf8');
  const index = (p) => git(work, 'show', `:${p}`);

  fs.writeFileSync(`${work}/poem.txt`, OLD);
  git(work, 'add', 'poem.txt');
  git(work, 'commit', '-qm', 'Add poem', '--', 'poem.txt');
  fs.writeFileSync(`${work}/poem.txt`, NEW);
  git(work, 'mv', 'local.txt', 'renamed.txt');
  fs.appendFileSync(`${work}/renamed.txt`, 'more\n');

  await open(page, port, work);
  await page.click('.row.wip');
  const fileRow = (group, name) => page.locator(`.file-group:has(header:has-text("${group}")) .file-row:has(.file-name:text-is("${name}"))`);
  const line = (type, text) => page.locator(`.diff tr.dl.${type}:has(td.code:text-is("${text}"))`);
  const hunkCount = () => page.locator('.diff tr.dl.hunk').count();
  const selCount = () => page.locator('.diff tr.dl.sel').count();

  await fileRow('Unstaged', 'poem.txt').click();
  await page.waitForSelector('.diff tr.dl.hunk');
  await split({ page, check });
  await page.keyboard.press('Escape');
  await page.click('.diff .segmented button:text-is("Inline")');
  check(await hunkCount() === 2, 'poem.txt shows two hunks');
  check(await page.locator('.diff button:text-is("Stage hunk")').count() === 2, 'each hunk has Stage hunk');
  check(await page.locator('.diff button:text-is("Discard hunk")').count() === 2, 'each hunk has Discard hunk');

  // One added line.
  await line('add', 'zero').locator('td.ln').first().click();
  check(await selCount() === 1, 'clicking a line number selects that line');
  check(await page.locator('.diff header').innerText().then((t) => t.includes('1 line selected')), 'header counts the selection');
  await page.click('.diff header button:text-is("Stage 1 line")');
  await idle(page);
  await page.waitForSelector('.diff tr.dl.hunk');
  check(index('poem.txt') === 'zero\n' + OLD, 'staging one line stages exactly that line', index('poem.txt'));
  check(read('poem.txt') === NEW, 'working tree untouched');
  check(await selCount() === 0, 'selection cleared after the diff refetched');

  // Lines from two hunks at once.
  await line('add', 'TWO').locator('td.ln').first().click();
  await line('add', 'seventeen').locator('td.ln').first().click();
  check(await selCount() === 2, 'two lines in two hunks selected');
  await page.click('.diff header button:text-is("Stage 2 lines")');
  await idle(page);
  const expect2 = 'zero\none\ntwo\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfourteen\nfifteen\nsixteen\nseventeen\n';
  check(index('poem.txt') === expect2, 'multi-hunk line staging', index('poem.txt'));

  // Discard a whole hunk, with confirmation.
  await page.waitForSelector('.diff tr.dl.hunk');
  const hunks = await hunkCount();
  check(hunks === 2, 'two hunks left (-two, -fourteen)', hunks);
  await page.locator('.diff button:text-is("Discard hunk")').nth(1).click();
  await page.waitForSelector('.dialog');
  check(await page.locator('.dialog h2').innerText().then((t) => t.includes('Discard this hunk')), 'discard asks first');
  await page.click('.dialog button:text-is("Cancel")');
  await page.waitForTimeout(200);
  check(read('poem.txt') === NEW, 'cancel leaves the file alone');
  await page.locator('.diff button:text-is("Discard hunk")').nth(1).click();
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(read('poem.txt').includes('thirteen\nfourteen\nfifteen\n'), 'discarding the hunk restored "fourteen"', read('poem.txt'));
  check(index('poem.txt') === expect2, 'discard never touches the index');

  // Discard selected lines.
  await page.waitForSelector('.diff tr.dl.del');
  await line('del', 'two').locator('td.sign').click();
  await page.click('.diff header button:text-is("Discard 1 line…")');
  await page.waitForSelector('.dialog');
  check(await page.locator('.dialog h2').innerText().then((t) => t.includes('1 selected line')), 'line discard names the count');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(read('poem.txt') === expect2, 'working tree now equals the index', read('poem.txt'));

  // Staged side: unstage a hunk.
  await page.click('.diff button[aria-label="Close diff"]');
  await fileRow('Staged', 'poem.txt').click();
  await page.waitForSelector('.diff tr.dl.hunk');
  check(await page.locator('.diff button:text-is("Unstage hunk")').count() >= 1, 'staged diff offers Unstage hunk');
  check(await page.locator('.diff button:text-is("Discard hunk")').count() === 0, 'no discard on the staged side');
  const firstStaged = await page.locator('.diff tr.dl.hunk').first().innerText();
  await page.locator('.diff button:text-is("Unstage hunk")').first().click();
  await idle(page);
  check(index('poem.txt') !== expect2, 'unstaging a hunk changed the index', firstStaged);
  check(read('poem.txt') === expect2, 'unstage never touches the working tree');

  // Unstage selected lines.
  await page.waitForSelector('.diff tr.dl.add');
  const before = index('poem.txt');
  await page.locator('.diff tr.dl.add').first().locator('td.ln').nth(1).click();
  await page.click('.diff header button:text-is("Unstage 1 line")');
  await idle(page);
  check(index('poem.txt') !== before, 'unstaging one line changed the index');

  // Lines stay picked for as long as the diff is the same.
  await page.click('.diff button[aria-label="Close diff"]');
  await fileRow('Unstaged', 'poem.txt').click();
  await page.waitForSelector('.diff tr.dl.add');
  await page.locator('.diff tr.dl.add').first().locator('td.ln').nth(1).click();
  check(await selCount() === 1, 'selected before refresh');
  fs.writeFileSync(`${work}/elsewhere.txt`, 'an agent at work\n');
  await refresh(page);
  await page.waitForTimeout(300);
  check(await selCount() === 1, 'another file changing keeps the selection');
  check(await page.locator('.diff header button:has-text("1 line")').first().isEnabled(), 'and it can still be staged');
  const poem = read('poem.txt');
  fs.writeFileSync(`${work}/poem.txt`, `${poem}eighteen\n`);
  await refresh(page);
  await page.waitForTimeout(300);
  check(await selCount() === 0, 'this file changing clears it');
  fs.writeFileSync(`${work}/poem.txt`, poem);
  fs.rmSync(`${work}/elsewhere.txt`);
  await refresh(page);

  // Whole-file only: untracked, renamed.
  await page.click('.diff button[aria-label="Close diff"]');
  await fileRow('Unstaged', 'notes.txt').click();
  await page.waitForSelector('.diff tr.dl.add');
  check(await page.locator('.diff .hunk-actions').count() === 0 && await page.locator('.diff tr.pick').count() === 0, 'untracked file: no hunk or line actions');
  await page.click('.diff button[aria-label="Close diff"]');
  await fileRow('Unstaged', 'renamed.txt').click();
  await page.waitForSelector('.diff tr.dl.add');
  check(await page.locator('.diff .hunk-actions').count() === 0 && await page.locator('.diff tr.pick').count() === 0, 'renamed file: no hunk or line actions');
  check(await page.locator('.diff header button:text-is("Stage file")').count() === 1, 'renamed file still has Stage file');

  // A discard confirmed after the file changed does nothing.
  await page.click('.diff button[aria-label="Close diff"]');
  await fileRow('Unstaged', 'README.md').click();
  await staleDiscard({ page, work, check, refresh });

  // Drag-select a range in README (unstaged, tracked).
  await page.click('.diff button[aria-label="Close diff"]');
  await fileRow('Unstaged', 'README.md').click();
  await page.waitForSelector('.diff tr.dl.add');
  const adds = page.locator('.diff tr.dl.add td.sign');
  const n = await adds.count();
  const a = await adds.first().boundingBox();
  const b = await adds.nth(n - 1).boundingBox();
  await page.mouse.move(a.x + 3, a.y + 3);
  await page.mouse.down();
  await page.mouse.move(b.x + 3, b.y + 3, { steps: 4 });
  await page.mouse.up();
  check(await selCount() === n, `drag selects all ${n} added lines`, await selCount());

  await page.keyboard.press('Escape');
  check(await selCount() === 0 && await page.locator('.diff').count() === 1, 'Esc clears the selection first');
  await page.keyboard.press('Escape');
  check(await page.locator('.diff').count() === 0, 'second Esc closes the diff');
}

// Split layout: picking lines works on either side, one click = one line.
export async function split({ page, check }) {
  await page.click('.diff .segmented button:text-is("Split")');
  await page.waitForSelector('.diff table.split');
  await page.locator('.diff td.ln.add.pick').first().click();
  check((await page.locator('.diff td.ln.add.sel').count()) === 1, 'split: one click selects one added line');
  await page.locator('.diff td.ln.del.pick').first().click();
  check((await page.locator('.diff td.ln.sel').count()) === 2, 'split: removed lines are picked on the left');
}

/** A discard confirmed after the file changed underneath does nothing. */
export async function staleDiscard({ page, work, check, refresh }) {
  await page.waitForSelector('.diff tr.dl.add');
  await page.locator('.diff tr.dl.add td.ln').first().click();
  await page.click('.diff header button:has-text("Discard 1 line")');
  await page.waitForSelector('.dialog');
  // Same number of lines, different content: the hunk header would not change.
  const before = fs.readFileSync(`${work}/README.md`, 'utf8');
  const edited = before.replace('Edited but not staged.', 'Edited, and changed again!');
  fs.writeFileSync(`${work}/README.md`, edited);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(600);
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.toast.error:has-text("Nothing was discarded")');
  check(fs.readFileSync(`${work}/README.md`, 'utf8') === edited, 'stale discard refused, file untouched');
}
