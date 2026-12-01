// The conflict editor: text, CRLF, binary and modify/delete conflicts, then continue.
import fs from 'node:fs';
import { git, idle, open, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const bytes = (p) => fs.readFileSync(`${work}/${p}`);
  const write = (p, b) => fs.writeFileSync(`${work}/${p}`, b);

  // Setup: a diff3 merge with text, CRLF, binary and modify/delete conflicts.
  git(work, 'reset', '--hard', '-q'); git(work, 'clean', '-fdq');
  git(work, 'config', 'merge.conflictStyle', 'diff3');
  write('crlf.txt', 'a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nk\r\nl\r\nm\r\nend\r\n');
  write('blob.bin', Buffer.from('bin\0base')); write('dm.txt', 'one\n');
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'Conflict base');
  git(work, 'checkout', '-qb', 'other');
  write('crlf.txt', 'a\r\nB-other\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nk\r\nl\r\nm\r\nEND-other\r\n');
  write('blob.bin', Buffer.from('bin\0theirs')); fs.rmSync(`${work}/dm.txt`); write('src/search.txt', 'search from other\n');
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'Other side');
  git(work, 'checkout', '-q', 'main');
  write('crlf.txt', 'a\r\nB-main\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nk\r\nl\r\nm\r\nEND-main\r\n');
  write('blob.bin', Buffer.from('bin\0ours')); write('dm.txt', 'one changed\n'); write('src/search.txt', 'search from main\n');
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'Main side');
  try { git(work, 'merge', 'other'); } catch { /* conflicts expected */ }

  await open(page, port, work);
  check(await page.locator('.banner:has-text("Merge in progress")').count() === 1, 'merge banner shown');
  await page.click('.banner button:text-is("Resolve…")');
  await page.waitForSelector('.conflict-view');
  const path = await page.locator('.conflict-view .diff-path').innerText();
  check(['blob.bin', 'crlf.txt', 'dm.txt', 'src/search.txt'].includes(path), 'Resolve… opens a conflicted file', path);
  await page.click('.conflict-view button[aria-label="Close conflict editor"]');

  await page.click('.row.wip');
  const row = (name) => page.locator(`.file-group:has(header:has-text("Unstaged")) .file-row:has(.file-name:text-is("${name}"))`);

  // Text conflict (add/add, diff3).
  await row('search.txt').click();
  await page.waitForSelector('.conflict');
  const labels = await page.locator('.conflict .conflict-side .conflict-label').allInnerTexts();
  check(labels[0] === 'HEAD' && labels[1] === 'other', 'sides labelled from the marker lines', labels);
  check(await page.locator('.conflict details.conflict-base').count() === 1, 'diff3 base shown');
  const save = page.locator('.conflict-view header button:text-is("Save and mark resolved")');
  check(await save.isDisabled(), 'save disabled until every conflict has a choice');
  await page.click('.conflict button:text-is("Both: HEAD first")');
  check((await page.locator('.conflict-result pre').innerText()) === 'search from main\nsearch from other', 'result preview');
  await save.click();
  await idle(page);
  check(bytes('src/search.txt').toString() === 'search from main\nsearch from other\n', 'take both written');
  check(git(work, 'status', '--porcelain', '--', 'src/search.txt').startsWith('M '), 'resolved file staged', git(work, 'status', '--porcelain', '--', 'src/search.txt'));
  check(await page.locator('.conflict-view').count() === 0, 'editor closes after saving');

  // CRLF, two conflicts: take one side, edit the other.
  await row('crlf.txt').click();
  await page.waitForSelector('.conflict');
  check(await page.locator('.conflict').count() === 2, 'two conflicts in crlf.txt');
  check(await page.locator('.conflict-view .conflict-fold').count() === 1, 'unchanged lines between conflicts fold');
  await page.locator('.conflict').nth(0).locator('button:text-is("Take other")').click();
  await page.locator('.conflict').nth(1).locator('button:text-is("Edit result")').click();
  const area = page.locator('.conflict').nth(1).locator('textarea');
  check((await area.inputValue()) === 'END-main', 'edit starts from the current side', await area.inputValue());
  await area.fill('END-merged\nplus one');
  await page.locator('.conflict-view header button:text-is("Save and mark resolved")').click();
  await idle(page);
  const crlf = bytes('crlf.txt').toString();
  check(crlf === 'a\r\nB-other\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\nk\r\nl\r\nm\r\nEND-merged\r\nplus one\r\n', 'CRLF kept, edited text converted', crlf);

  // A stale file is refused on save.
  // (blob.bin and dm.txt are next; first prove the fingerprint check with a text file.)
  git(work, 'checkout', '-m', '--', 'crlf.txt');
  await refresh(page);
  await row('crlf.txt').click();
  await page.waitForSelector('.conflict');
  write('crlf.txt', bytes('crlf.txt').toString() + 'outside edit\r\n');
  for (const c of await page.locator('.conflict').all()) await c.locator('.conflict-side.ours button').click();
  await page.locator('.conflict-view header button:text-is("Save and mark resolved")').click();
  await page.waitForSelector('.toast.error');
  check((await page.locator('.toast.error').innerText()).includes('changed since it was opened'), 'stale file refused');
  check(bytes('crlf.txt').toString().endsWith('outside edit\r\n'), 'stale file left alone');
  await page.click('.conflict-view button[aria-label="Close conflict editor"]');
  git(work, 'checkout', '-m', '--', 'crlf.txt');
  git(work, 'checkout', '--theirs', '--', 'crlf.txt'); git(work, 'add', 'crlf.txt');

  // Binary: whole file only, labelled from the operation.
  await refresh(page);
  await row('blob.bin').click();
  await page.waitForSelector('.conflict-whole');
  check((await page.locator('.conflict-whole p').innerText()).includes('Binary'), 'binary file: whole-file choices');
  await page.click('.conflict-whole button:text-is("Take other")');
  await idle(page);
  check(bytes('blob.bin').equals(Buffer.from('bin\0theirs')), 'binary took the other side');

  // Modify/delete from the context menu, with confirmation.
  await row('dm.txt').click({ button: 'right' });
  const items = await page.locator('.menu .menu-item').allInnerTexts();
  check(items.includes('Take main (whole file)') && items.includes('Take other (whole file: deletes it)'), 'menu names both sides', items);
  await page.click('.menu .menu-item:text-is("Take other (whole file: deletes it)")');
  await page.waitForSelector('.dialog');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  check(!fs.existsSync(`${work}/dm.txt`), 'taking the deleting side removed the file');

  // Continue.
  check((await page.locator('.banner').innerText()).includes('All conflicts are resolved'), 'banner: all resolved');
  await page.click('.banner button:text-is("Continue")');
  await idle(page);
  check(await page.locator('.banner').count() === 0, 'merge finished');
  check(git(work, 'log', '-1', '--format=%P').trim().split(' ').length === 2, 'merge commit created');
  check(git(work, 'show', 'HEAD:src/search.txt') === 'search from main\nsearch from other\n', 'resolution committed');
}
