// Tab groups: tabs kept together under a name (a project of several
// repositories). Made from a tab's menu and named inline; collapsed by a
// click on the header, which then counts its tabs' agents (a workspace shown
// by more than one of its tabs counts once); open, the tabs count their own
// and the header none. Saved with the tabs; dragged into and out of;
// ungrouped and closed from the header's menu.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, idle } from './lib.mjs';

const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'target/debug/trellis');

export default async function ({ page, port, work, check }) {
  const dir = path.dirname(work);
  const hotfix = path.join(dir, 'work-hotfix');
  // A repository of its own (a clone), and a second worktree of work's.
  const other = path.join(dir, 'other');
  const extra = `${work}-extra`;
  git(work, 'worktree', 'add', '-q', '-b', 'extra', extra, 'main');
  // An agent at work in each repository: this test runner is its process.
  for (const [cwd, task] of [
    [work, 'Speed up startup'],
    [other, 'Write the release notes'],
  ])
    execFileSync(cli, ['session', 'start', '--agent', 'codex', '--task', task, '--pid', String(process.pid)], { cwd });

  const home = `http://127.0.0.1:${port}/`;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const tabs = page.locator('.tab');
  const names = () => page.locator('.tab .tab-name').allInnerTexts();
  const active = () => page.locator('.tab.active .tab-name').innerText();
  const head = page.locator('.group-head');
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('trellis.tabs') ?? '{}'));
  const top = page.locator('.menu:not(.submenu)');
  const sub = page.locator('.menu.submenu');
  const item = (menu, label) => menu.locator(`.menu-item:text-is("${label}"), .menu-item:has(.menu-label:text-is("${label}"))`);
  const shown = async () => {
    await page.waitForSelector('.app:not([hidden]) .row');
    await idle(page);
  };
  const tabNamed = (name) => page.locator(`.tab:has(.tab-name:text-is("${name}"))`);
  const working = (where) => where.locator('.attn-badge.working');
  /** Presses on tab `from`, moves to `x` in steps, runs `during`, releases. */
  async function drag(from, x, during) {
    const b = await from.boundingBox();
    const y = b.y + b.height / 2;
    await page.mouse.move(b.x + b.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 8 });
    await page.waitForSelector('.tab.dragging');
    if (during) await during();
    await page.mouse.up();
    await page.waitForSelector('.tab.dragging', { state: 'detached' });
  }

  // Four tabs: work, its two other worktrees, and the clone.
  await page.goto(home);
  await page.waitForSelector('.welcome');
  await page.evaluate((paths) => localStorage.setItem('trellis.tabs', JSON.stringify({ paths, active: paths[0] })), [work, extra, other, hotfix]);
  await page.goto(home);
  await shown();
  check(same(await names(), ['work', 'work-extra', 'other', 'work-hotfix']), 'four tabs', await names());
  // Every worktree of work's lists its agent, so each tab counts one.
  await page.waitForFunction(() => document.querySelectorAll('.tab .attn-badge.working').length === 4, null, { timeout: 15000 });
  check(true, 'each tab counts one agent at work');

  // A new group from a tab's menu: its name opens to edit.
  await tabNamed('work').click({ button: 'right' });
  await top.waitFor();
  check((await item(top, 'Add tab to group').count()) === 0, 'no "Add tab to group" before there is a group');
  await item(top, 'Add tab to new group').click();
  const nameInput = page.locator('.group-head .tab-rename');
  await nameInput.waitFor();
  check((await nameInput.inputValue()) === 'Group 1', 'the new group is named Group 1, ready to rename');
  check((await nameInput.getAttribute('aria-label')) === 'Group name', 'the editor is labelled for a group');
  check(await nameInput.evaluate((el) => el === document.activeElement), 'and has the focus');
  await nameInput.fill('Widgets');
  await page.keyboard.press('Enter');
  check((await head.locator('.group-name').innerText()) === 'Widgets', 'the group takes the name');
  check((await head.getAttribute('aria-expanded')) === 'true', 'open');

  // More tabs into it, from the menu's submenu.
  for (const name of ['work-extra', 'other']) {
    await tabNamed(name).click({ button: 'right' });
    await item(top, 'Add tab to group').hover();
    await sub.waitFor();
    check((await sub.locator('.menu-item .menu-lead svg').count()) === 1, `the submenu lists the group, with an icon (${name})`);
    await item(sub, 'Widgets').click();
  }
  const members = () => page.locator('.tab-group .tab .tab-name').allInnerTexts();
  check(same(await members(), ['work', 'work-extra', 'other']), 'three tabs in the group, together', await members());
  check(same(await names(), ['work', 'work-extra', 'other', 'work-hotfix']), 'the group leads the strip', await names());
  check((await page.locator('.tab-group').getAttribute('aria-label')) === 'Widgets', 'the run of tabs is named for the group');

  // Open: each tab counts its own agents, the header none.
  check((await head.locator('.attn-badge').count()) === 0, 'an open group shows no count of its own');
  check((await working(page.locator('.tab-group')).count()) === 3, 'its tabs show theirs');

  // Collapsed: the header counts them, a workspace once however many tabs
  // show it (work and work-extra list the same worktrees).
  await head.click();
  check((await head.getAttribute('aria-expanded')) === 'false', 'a click collapses it');
  check(same(await names(), ['work-hotfix']), 'only the tab outside it is left', await names());
  check((await active()) === 'work-hotfix', 'the tab in front was in the group: the nearest one outside it comes forward');
  await page.waitForSelector('.group-head .attn-badge.working');
  check((await working(head).textContent()) === '2', 'the header counts the two agents at work, the shared one once', await working(head).textContent());
  check((await working(head).getAttribute('data-tip')) === 'Agents: 2 working', 'and says so');
  const tip = await head.getAttribute('data-tip');
  check(tip === 'Widgets\nwork\nwork-extra\nother', "its tooltip lists the group's tabs", tip);

  // Saved, collapsed, with its name and tabs; and restored so.
  const s = await saved();
  check(same(s.paths, [work, extra, other, hotfix]), 'the tab order is saved as before', s.paths);
  check(same(s.groups, [{ name: 'Widgets', collapsed: true, paths: [work, extra, other] }]), 'the group is saved', s.groups);
  await page.reload();
  await shown();
  check((await head.locator('.group-name').innerText()) === 'Widgets' && (await head.getAttribute('aria-expanded')) === 'false', 'restored, named and collapsed');
  check((await active()) === 'work-hotfix', 'with the same tab in front');
  await page.waitForSelector('.group-head .attn-badge.working');
  check((await working(head).textContent()) === '2', 'still counting');

  // A collapsed group is dragged past whole: the bar before or after its header.
  const shut = await head.boundingBox();
  await drag(tabNamed('work-hotfix'), shut.x + 2, async () => {
    check((await page.locator('.group-head.drop-before').count()) === 1, 'before a collapsed group: the bar before its header');
  });
  check(same((await saved()).paths, [hotfix, work, extra, other]), 'dropped before the collapsed group', (await saved()).paths);
  const shut2 = await head.boundingBox();
  await drag(tabNamed('work-hotfix'), shut2.x + shut2.width - 2, async () => {
    check((await page.locator('.group-head.drop-after').count()) === 1, 'past a collapsed group at the end: the bar after its header');
  });
  check(same((await saved()).paths, [work, extra, other, hotfix]), 'dropped after it', (await saved()).paths);
  check(same((await saved()).groups[0].paths, [work, extra, other]), 'the group unchanged', (await saved()).groups);

  // Shortcuts go through the tabs in sight.
  await page.keyboard.press('Control+Tab');
  check((await active()) === 'work-hotfix', 'Ctrl+Tab skips the collapsed tabs');
  await page.keyboard.press('Control+1');
  check((await active()) === 'work-hotfix', 'Ctrl+1 is the first tab in sight');

  // The keyboard opens it again.
  await head.focus();
  await page.keyboard.press('Enter');
  check((await head.getAttribute('aria-expanded')) === 'true', 'Enter on the header opens it');
  check((await head.locator('.attn-badge').count()) === 0, 'and its count goes back to the tabs');
  await page.keyboard.press('Control+2');
  check((await active()) === 'work-extra', 'open, its tabs count for Ctrl+1–9 again');
  await shown();

  // Collapsing it with no tab outside to go to leaves the tab in front.
  // (First, F2 renames the group from its header.)
  await head.focus();
  await page.keyboard.press('F2');
  await nameInput.fill('Widget platform');
  await page.keyboard.press('Enter');
  check((await head.locator('.group-name').innerText()) === 'Widget platform', 'F2 renames the group');
  check(await head.evaluate((el) => el === document.activeElement), 'and the focus goes back to the header');
  await head.focus();
  await page.keyboard.press('F2');
  await nameInput.fill('  ');
  await page.keyboard.press('Enter');
  check((await head.locator('.group-name').innerText()) === 'Widget platform', 'an empty name keeps the one it had');

  // Dragging a tab between two of the group's joins it; next to its own
  // group's tabs it stays; the bar marks a drop at the group's edge.
  const groupOf = async () => (await saved()).groups?.[0]?.paths ?? [];
  let into = await tabNamed('work-extra').boundingBox();
  await drag(tabNamed('work-hotfix'), into.x + into.width * 0.25, async () => {
    const c = await page.locator('.tab-group .tab').evaluateAll((els) => els.map((e) => e.className));
    check(c[1].includes('drop-before'), 'the bar is between two of its tabs', c);
  });
  check(same(await groupOf(), [work, hotfix, extra, other]), 'dropped inside the group, it joins it', await groupOf());
  check(same(await names(), ['work', 'work-hotfix', 'work-extra', 'other']), 'where it was dropped', await names());

  // Out again from its menu: it goes just past the group.
  await tabNamed('work-hotfix').click({ button: 'right' });
  await top.waitFor();
  check((await item(top, 'Move tab to group').count()) === 0, 'no other group to move it to');
  await item(top, 'Remove from group').click();
  check(same(await groupOf(), [work, extra, other]), 'Remove from group', await groupOf());
  check(same(await names(), ['work', 'work-extra', 'other', 'work-hotfix']), 'it goes just past the group', await names());

  // Dropped before the group's header: outside it, the bar before the header.
  const first = await head.boundingBox();
  await drag(tabNamed('work-hotfix'), first.x + 2, async () => {
    check((await page.locator('.group-head.drop-before').count()) === 1, 'the bar is before the whole group');
  });
  check(same(await names(), ['work-hotfix', 'work', 'work-extra', 'other']), 'dropped before the group', await names());
  check(same(await groupOf(), [work, extra, other]), 'and not in it', await groupOf());

  // Moving by the menu steps over a whole group; from its end, out of it.
  await tabNamed('work-hotfix').click({ button: 'right' });
  await item(top, 'Move tab right').click();
  check(same(await names(), ['work', 'work-extra', 'other', 'work-hotfix']), 'Move tab right steps over the group', await names());
  await tabNamed('other').click({ button: 'right' });
  await item(top, 'Move tab right').click();
  check(same(await groupOf(), [work, extra]), 'from the group’s end, Move tab right takes it out', await groupOf());
  check(same(await names(), ['work', 'work-extra', 'other', 'work-hotfix']), 'where it was', await names());
  await tabNamed('other').click({ button: 'right' });
  await item(top, 'Add tab to group').hover();
  await item(sub, 'Widget platform').click();

  // Collapsing the group of the tab in front, with nothing outside it to go to.
  await tabNamed('work-hotfix').click({ button: 'right' });
  await item(top, 'Add tab to group').hover();
  await item(sub, 'Widget platform').click();
  await tabNamed('work').click();
  await shown();
  await head.click();
  check((await tabs.count()) === 0, 'every tab in the group: collapsed, none show');
  check(await head.evaluate((el) => el.classList.contains('holds-active')), 'the header stands for the tab in front');
  check((await page.locator('.app:not([hidden]) .repo-btn:not(.static) .repo-name').innerText()) === 'work', 'whose repository is still shown');
  await page.reload();
  await page.waitForSelector('.group-head');
  check((await head.getAttribute('aria-expanded')) === 'false' && (await tabs.count()) === 0, 'after a reload the group is still collapsed');
  check(await head.evaluate((el) => el.classList.contains('holds-active')), 'around the same tab in front');
  await shown();
  await head.click();
  await tabNamed('work-hotfix').click({ button: 'right' });
  await item(top, 'Remove from group').click();

  // The header's menu: every item with an icon; Ungroup keeps the tabs.
  await head.click({ button: 'right' });
  await top.waitFor();
  const labels = await top
    .locator(':scope > .menu-item')
    .evaluateAll((items) => items.map((i) => i.querySelector('.menu-label')?.childNodes[0].textContent ?? i.textContent.trim()));
  check(
    same(labels, ['Collapse group', 'Rename group…', 'Open repository in group…', 'Ungroup', 'Close group and its 3 tabs']),
    'the header menu',
    labels,
  );
  const bare = await top
    .locator(':scope > .menu-item')
    .evaluateAll((items) => items.filter((i) => !i.querySelector('.menu-lead svg')).map((i) => i.textContent));
  check(bare.length === 0, 'every item has an icon', bare);
  await item(top, 'Ungroup').click();
  check((await head.count()) === 0, 'Ungroup removes the group');
  check(same(await names(), ['work', 'work-extra', 'other', 'work-hotfix']), 'and keeps its tabs where they were', await names());
  check(same((await saved()).groups, []), 'nothing saved for it');

  // Close group closes its tabs (the group goes with them).
  await tabNamed('work-extra').click({ button: 'right' });
  await item(top, 'Add tab to new group').click();
  await page.keyboard.press('Enter');
  check((await head.locator('.group-name').innerText()) === 'Group 1', 'a new group, named Group 1');
  await tabNamed('other').click({ button: 'right' });
  await item(top, 'Add tab to group').hover();
  await item(sub, 'Group 1').click();
  await tabNamed('other').click();
  await shown();
  // Collapsed first: its tabs, never in sight, don't show to fold away
  // (closed tabs fold away only with motion on; these tests run without).
  await head.click();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await head.click({ button: 'right' });
  await item(top, 'Close group and its 2 tabs').click();
  check((await page.locator('.tabs .tab:not([role="tab"])').count()) === 0, 'closing a collapsed group shows nothing folding away');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  check(same(await names(), ['work', 'work-hotfix']), 'Close group closes its tabs', await names());
  check((await head.count()) === 0 && same((await saved()).groups, []), 'and the group is gone');
  check((await active()) === 'work-hotfix', 'the tab in front was in it: the next one comes forward');

  // A group of one tab: moved or dragged, the tab takes its group along;
  // taken out of it, it stays where it is.
  const session = (groups) =>
    page.evaluate(
      ([paths, groups]) => localStorage.setItem('trellis.tabs', JSON.stringify({ paths, active: paths[0], groups })),
      [[work, extra, other, hotfix], groups],
    );
  await session([{ name: 'Solo', collapsed: false, paths: [extra] }]);
  await page.reload();
  await shown();
  await tabNamed('work-extra').click({ button: 'right' });
  await item(top, 'Move tab left').click();
  check(same(await names(), ['work-extra', 'work', 'other', 'work-hotfix']), 'Move tab left moves a lone grouped tab', await names());
  check(same((await saved()).groups, [{ name: 'Solo', collapsed: false, paths: [extra] }]), 'and its group goes with it', (await saved()).groups);
  const past = await tabNamed('other').boundingBox();
  await drag(tabNamed('work-extra'), past.x + past.width - 4);
  check(same(await names(), ['work', 'other', 'work-extra', 'work-hotfix']), 'dragged', await names());
  check(same((await saved()).groups, [{ name: 'Solo', collapsed: false, paths: [extra] }]), 'its group goes with it', (await saved()).groups);
  await tabNamed('work-extra').click({ button: 'right' });
  await item(top, 'Remove from group').click();
  check(same(await names(), ['work', 'other', 'work-extra', 'work-hotfix']), 'taken out of its group, it stays where it was', await names());
  check(same((await saved()).groups, []), 'and the group is gone');

  // A group collapsed while one of its tabs folds away: the fold finishes
  // (it does not wait, to play again when the group opens).
  await session([{ name: 'Pair', collapsed: false, paths: [other, hotfix] }]);
  await page.reload();
  await shown();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await tabNamed('work-hotfix').click({ button: 'middle' });
  await head.click();
  await page.waitForTimeout(500);
  await head.click();
  check((await page.locator('.tabs .tab:not([role="tab"])').count()) === 0, 'opened again, nothing folds away');
  check(same(await names(), ['work', 'work-extra', 'other']), 'the closed tab is gone', await names());
  await page.emulateMedia({ reducedMotion: 'reduce' });
}
