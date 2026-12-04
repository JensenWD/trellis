// Measured movement (src/motion.tsx): files travelling between the staging
// lists, queue rows changing places, commits arriving in the graph and the
// HEAD mark sliding on a checkout. The other tests run with motion off; this
// one turns it on, and records every animation started from script.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandSidebar, git, idle, open, refresh } from './lib.mjs';

const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'target/debug/trellis');
const trellis = (cwd, ...args) => JSON.parse(execFileSync(cli, args, { cwd, encoding: 'utf8' }));

export default async function ({ page, port, work, check }) {
  const hotfix = path.join(path.dirname(work), 'work-hotfix');
  const agent = `${work}-agent`;
  git(work, 'worktree', 'add', '-q', '-b', 'agent/search', agent, 'main');
  trellis(agent, 'session', 'start', '--agent', 'claude-code', '--task', 'Tune search', '--pid', String(process.pid));
  for (const name of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(work, name), `${name}\n`);

  await page.addInitScript(() => {
    window.__moves = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      const cls = typeof this.className === 'string' ? this.className : this.className.baseVal;
      window.__moves.push({
        id: options?.id ?? '',
        on: this.dataset?.flip ?? this.dataset?.id ?? this.dataset?.ref ?? cls,
        cls,
        frames: JSON.stringify(frames),
        width: this.style?.width ?? '',
      });
      return animate.call(this, frames, options);
    };
  });
  const moves = () => page.evaluate(() => window.__moves);
  const clear = () => page.evaluate(() => void (window.__moves = []));
  const settled = () => page.waitForTimeout(500);
  const has = (list, id, on) => list.some((m) => m.id === id && (on === undefined || m.on === on));

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await open(page, port, work);
  await page.waitForSelector(`.agent-queue .ws-item[data-worktree="${agent}"]`);
  await settled();
  check((await moves()).length === 0, 'nothing moves on the first load', await moves());

  // ---- staging: the file travels, its neighbours close the gap ----
  await page.click('.row.wip');
  await page.waitForSelector('.file-row[data-flip="unstaged:a.txt"]');
  await settled();
  await clear();
  const stage = async (name, verb = 'Stage') => {
    await page.locator(`.file-row[data-path="${name}"]`).hover();
    await page.click(`button[aria-label="${verb} ${name}"]`);
    await page.waitForSelector(`.file-row[data-flip="${verb === 'Stage' ? 'staged' : 'unstaged'}:${name}"]`);
  };
  await stage('a.txt');
  let list = await moves();
  check(has(list, 'travel'), 'a staged file travels to the other list as a copy', list);
  check(
    list.some((m) => m.id === 'wait' && m.on === 'staged:a.txt' && m.frames.includes('hidden')),
    'the row itself waits unseen for its copy',
    list,
  );
  check(
    list.some((m) => m.id === 'flip' && m.on === 'unstaged:b.txt' && m.frames.includes('translate')),
    'the rows it left close the gap',
    list,
  );
  await idle(page);
  await settled();
  check((await page.locator('.flip-copy').count()) === 0, 'the copy is gone once it lands');
  check(
    await page.locator('.file-row[data-flip="staged:a.txt"]').evaluate((el) => getComputedStyle(el).visibility === 'visible'),
    'and the row shows',
  );

  await clear();
  await page.click('.file-row[data-flip="unstaged:b.txt"]');
  await page.waitForSelector('.diff');
  await page.keyboard.press('Escape');
  await settled();
  check((await moves()).length === 0, 'selecting a file moves nothing', await moves());

  // A tab in the background keeps its layout, but nothing there moves: a
  // copy would fly across the tab in front.
  await clear();
  await page.locator('.file-row[data-path="a.txt"]').hover();
  await page.locator('.app:not([hidden])').evaluate((el) => {
    el.setAttribute('data-test-app', '');
    el.querySelector('button[aria-label="Unstage a.txt"]').click();
    el.hidden = true;
  });
  await page.waitForSelector('.file-row[data-flip="unstaged:a.txt"]', { state: 'attached' });
  await page.waitForTimeout(100);
  check((await moves()).length === 0, 'nothing moves in a tab that is not shown', await moves());
  await page.locator('[data-test-app]').evaluate((el) => (el.hidden = false));
  await stage('a.txt');
  await idle(page);
  await settled();
  await clear();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await stage('a.txt', 'Unstage');
  await idle(page);
  check((await moves()).length === 0, 'with reduced motion a file just changes lists', await moves());
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await stage('a.txt');
  await idle(page);
  await settled();

  // ---- the graph: a commit arrives ----
  await clear();
  const headRow = await page.locator('.row.commit:has(.node-head)').getAttribute('data-id');
  git(work, 'commit', '-qm', 'Arrive');
  const sha = git(work, 'rev-parse', 'HEAD').trim();
  await refresh(page);
  await page.waitForSelector(`.row[data-id="${sha}"]`);
  list = await moves();
  check(
    list.some((m) => m.id === 'row' && m.on === sha && m.frames.includes('clipPath')),
    'a new commit opens where it lands',
    list,
  );
  check(has(list, 'node'), 'and its node pops', list);
  check(
    list.some((m) => m.id === 'row' && m.on === headRow && m.frames.includes('translateY')),
    'the rows under it slide down',
    list,
  );
  // The fixture's stash sits between the uncommitted changes and HEAD, so the
  // new commit lands a row above the old one and the HEAD mark crosses to it.
  // (Without the stash it lands on the row HEAD was on, and nothing slides.)
  // The ring is measured at rest, not mid-pop: it ends as wide as HEAD's ring is.
  const ring = list.filter((m) => m.id === 'head' && m.cls === 'head-ghost')[1];
  check(ring && parseFloat(ring.width) > 14, 'the HEAD ring slides up to it at its full size', ring);
  check(
    ring && JSON.parse(ring.frames).every((f) => 'transform' in f && !('top' in f) && !('width' in f)),
    'carried by a transform, laying nothing out on the way',
    ring,
  );
  await settled();

  await clear();
  await page.locator('.graph-scroll').evaluate((el) => (el.scrollTop = 200));
  await page.waitForTimeout(200);
  await page.locator('.graph-scroll').evaluate((el) => (el.scrollTop = 0));
  await page.click(`.row[data-id="${headRow}"]`);
  await settled();
  check((await moves()).length === 0, 'scrolling and selecting move nothing', await moves());

  // A filter redraws the graph: that is not commits arriving.
  await page.click('.row.wip');
  await clear();
  await expandSidebar(page);
  await settled();
  await clear();
  await page.locator('.sidebar [data-ref="refs/heads/feature/search"]').click({ button: 'right' });
  await page.click('.menu-item:text-is("Hide in graph")');
  await page.waitForSelector('.graph-filter');
  await idle(page);
  check(!has(await moves(), 'row') && !has(await moves(), 'node'), 'hiding a branch moves no rows', await moves());
  await page.click('.graph-filter button:text-is("Show all")');
  await idle(page);
  await settled();
  check(!has(await moves(), 'row'), 'nor does showing it again', await moves());

  // The uncommitted-changes row arrives like a commit: the rows under it
  // must not start on top of it.
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'Clean');
  await refresh(page);
  await page.waitForSelector('.row.wip', { state: 'detached' });
  await settled();
  await clear();
  fs.writeFileSync(path.join(work, 'd.txt'), 'd\n');
  await refresh(page);
  await page.waitForSelector('.row.wip');
  list = await moves();
  check(
    list.some((m) => m.id === 'row' && m.cls.includes('wip') && m.frames.includes('clipPath')),
    'the uncommitted-changes row opens as the rows under it slide',
    list,
  );
  await settled();

  // ---- a checkout: the HEAD mark slides ----
  await clear();
  git(work, 'checkout', '-q', 'feature/login');
  await refresh(page);
  await page.waitForSelector('.ref-badge.current[data-ref="refs/heads/feature/login"]');
  list = await moves();
  check(list.filter((m) => m.id === 'head' && m.cls === 'head-ghost').length === 2, 'the badge fill and the node ring cross the rows', list);
  check(
    list.some((m) => m.id === 'head' && m.on === 'refs/heads/feature/login'),
    'the new badge shows as its fill lands',
    list,
  );
  await settled();
  check((await page.locator('.head-ghost').count()) === 0, 'the travelling marks are removed');
  git(work, 'checkout', '-q', 'main');
  await refresh(page);
  await settled();

  // ---- the queue: an agent starts waiting ----
  const order = () => page.locator('.agent-queue .ws-item').evaluateAll((els) => els.map((e) => e.getAttribute('data-worktree')));
  check(JSON.stringify(await order()) === JSON.stringify([hotfix, agent]), 'stopped first, then working', await order());
  check((await page.locator('.ws-call').count()) === 0, 'no row calls for you at rest');
  // An agent at work: its dot pulses for as long as it does, so the pulse
  // may only move and fade (nothing that repaints the row each frame).
  const pulse = () =>
    page.locator('.agent-queue .ws-dot.ws-live').first().evaluate((el) => {
      const anim = el.getAnimations({ subtree: true }).find((a) => a.animationName === 'ws-pulse');
      const props = anim ? [...new Set(anim.effect.getKeyframes().flatMap((f) => Object.keys(f)))] : [];
      return { on: anim?.effect.pseudoElement ?? null, props: props.filter((p) => !['offset', 'easing', 'composite', 'computedOffset'].includes(p)).sort() };
    });
  const beat = await pulse();
  check(beat.on === '::after' && JSON.stringify(beat.props) === JSON.stringify(['opacity', 'transform']), 'a working agent’s dot pulses by transform and opacity alone', beat);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check((await pulse()).on === null, 'and holds still with reduced motion', await pulse());
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await clear();
  trellis(agent, 'session', 'update', '--status', 'waiting');
  await page.click('button[aria-label="Refresh workspaces"]');
  const waiting = `.agent-queue .ws-item[data-worktree="${agent}"][data-attention="needs-you"]`;
  await page.waitForSelector(`${waiting} .ws-call`);
  list = await moves();
  check((await order())[0] === agent, 'it moves to the top');
  check(
    list.some((m) => m.id === 'flip' && m.on === agent && m.frames.includes('translate')) &&
      list.some((m) => m.id === 'flip' && m.on === hotfix && m.frames.includes('translate')),
    'the rows slide to their new places',
    list,
  );
  check(
    await page.locator(`${waiting} .ws-call`).evaluate((el) => getComputedStyle(el).animationName === 'call-tint'),
    'its row tints once',
  );
  check(
    await page.locator(`${waiting} .ws-ring`).evaluate((el) => getComputedStyle(el).animationName === 'call-ring'),
    'and its dot rings',
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check(
    await page.locator(`${waiting} .ws-call`).evaluate((el) => getComputedStyle(el).display === 'none'),
    'with reduced motion there is no tint',
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Once played it is taken away, and a tab coming back into view starts
  // nothing.
  await page.waitForSelector('.ws-call', { state: 'detached' });
  check((await page.locator('.ws-call, .ws-ring').count()) === 0, 'the call is taken away once played');
  await clear();
  await page.locator('.app:not([hidden])').evaluate((el) => {
    el.hidden = true;
    void el.offsetWidth;
    el.hidden = false;
  });
  await settled();
  const running = await page.evaluate(() => document.getAnimations().filter((a) => /call-/.test(a.animationName ?? '')).length);
  check(running === 0 && (await moves()).length === 0, 'coming back into view replays nothing', { running, moves: await moves() });
}
