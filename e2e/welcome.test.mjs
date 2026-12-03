// The welcome screen: each recent repository says where it is and on what
// branch, with its agents' state (all of them, not the first few), and a
// repository can be cloned from there into a new tab.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, idle } from './lib.mjs';

const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'target/debug/trellis');

export default async function ({ page, port, work, check }) {
  const fixture = path.dirname(work);
  // An agent at work in a worktree of the fixture, so it has a state to show.
  const agent = `${work}-agent`;
  git(work, 'worktree', 'add', '-q', '-b', 'agent/search', agent, 'main');
  execFileSync(cli, ['session', 'start', '--agent', 'claude-code', '--task', 'Tune search', '--pid', String(process.pid)], { cwd: agent });
  // Nine repositories opened before it: it is tenth in the list.
  const others = [];
  for (let i = 1; i <= 9; i++) {
    const dir = path.join(fixture, `other-${i}`);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', `branch-${i}`);
    git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'Start');
    others.push(fs.realpathSync(dir));
  }

  // The last session's tab (the first recent) comes back; close it to see the welcome screen.
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.evaluate((list) => {
    localStorage.setItem('trellis.recent', JSON.stringify(list));
    localStorage.setItem('trellis.tabs', JSON.stringify({ paths: [list[0]], active: list[0] }));
  }, [...others, work]);
  await page.reload();
  await page.waitForSelector('.tab');
  await page.locator('.tab').hover();
  await page.locator('.tab-close').click();
  await page.waitForSelector('.welcome');

  const item = (p) => page.locator(`.recent-item[data-path="${p}"]`);
  await page.waitForSelector(`.recent-item[data-path="${work}"] .recent-where:has-text(" · main")`);
  check((await item(work).locator('.recent-where').textContent()) === `${work} · main`, 'a recent says where it is and its branch', await item(work).locator('.recent-where').textContent());
  check((await item(others[3]).locator('.recent-where').textContent()).endsWith(' · branch-4'), "each its own branch");
  // The space before the dot is drawn, not dropped at the start of the branch's own box.
  const space = await item(work).locator('.recent-head').evaluate((el) => {
    const range = document.createRange();
    range.setStart(el.firstChild, 0);
    range.setEnd(el.firstChild, 1);
    return range.getBoundingClientRect().width;
  });
  check(space > 2, 'the path and its branch are spaced apart', space);
  await page.waitForSelector(`.recent-item[data-path="${work}"] .recent-attn`, { timeout: 15000 });
  check((await item(work).locator('.recent-attn').innerText()) === '1 working', 'the tenth recent shows its agents too', await item(work).locator('.recent-attn').innerText());

  // ---- clone ----
  const into = path.join(fixture, 'clones');
  fs.mkdirSync(into);
  await page.click('.welcome button:has-text("Clone…")');
  const dialog = page.locator('.dialog[aria-label="Clone repository"]');
  await dialog.waitFor();
  check((await dialog.locator('input').nth(1).inputValue()) === path.dirname(others[0]), 'it offers the folder the last repository is in', await dialog.locator('input').nth(1).inputValue());
  check(await dialog.locator('button:text-is("Clone")').isDisabled(), 'nothing to clone until an address is given');
  await dialog.locator('input').nth(0).fill(path.join(fixture, 'origin.git'));
  await dialog.locator('input').nth(1).fill(into);
  await dialog.locator('button:text-is("Clone")').click();
  await page.waitForSelector('.tab.active:has-text("origin")', { timeout: 30000 });
  await page.waitForSelector('.app:not([hidden]) .row');
  await idle(page);
  const root = fs.realpathSync(path.join(into, 'origin'));
  check(fs.existsSync(path.join(root, 'README.md')), 'it is cloned into a new folder named after the repository');
  check((await page.locator('.tab.active').getAttribute('data-tip')) === root, 'and opened in a tab');
  check((await page.locator('.toast:has-text("Cloned origin")').count()) === 1, 'saying so');

  // From the tab strip too; a folder that is there already is refused.
  await page.click('.tab-add');
  await page.click('.menu-item:has-text("Clone repository…")');
  await dialog.waitFor();
  check((await dialog.locator('input').nth(1).inputValue()) === into, 'next time, beside the last clone');
  await dialog.locator('input').nth(0).fill(path.join(fixture, 'origin.git'));
  await dialog.locator('button:text-is("Clone")').click();
  await page.waitForSelector('.toast.error:has-text("Couldn\'t clone")');
  check((await page.locator('.toast.error .toast-detail').innerText()).includes('already exists'), 'cloning over an existing folder is refused', await page.locator('.toast.error .toast-detail').innerText());
  check((await page.locator('.tab').count()) === 1, 'and opens nothing');
}
