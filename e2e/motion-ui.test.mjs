// Movement that says what happened: a sidebar section folds open and shut,
// Fetch, Pull and Push spin while they run and then show a check, their
// counts roll, toasts and tabs fold away when closed, and buttons give a
// little when pressed. The other tests run with motion off; this one turns
// it on, and records every animation started from script.
import path from 'node:path';
import { git, idle, refresh } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  const hotfix = path.join(path.dirname(work), 'work-hotfix');
  await page.addInitScript(() => {
    window.__moves = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      window.__moves.push({ id: options?.id ?? '', cls: String(this.className), frames: JSON.stringify(frames), duration: options?.duration });
      return animate.call(this, frames, options);
    };
  });
  const moves = () => page.evaluate(() => window.__moves);
  const clear = () => page.evaluate(() => void (window.__moves = []));
  const css = (sel, prop) => page.locator(sel).first().evaluate((el, p) => getComputedStyle(el)[p], prop);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Two tabs, so that one can close.
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForSelector('.welcome');
  await page.evaluate((paths) => localStorage.setItem('trellis.tabs', JSON.stringify({ paths, active: paths[0] })), [work, hotfix]);
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForSelector('.app:not([hidden]) .row');
  await idle(page);

  // ---- a sidebar section folds open and shut ----
  const local = page.locator('.app:not([hidden]) [data-section="local"]');
  const fold = page.locator('.app:not([hidden]) .side-section:has([data-section="local"]) > .side-fold');
  check((await fold.count()) === 0, 'a closed section holds no items');
  await local.click();
  check((await fold.getAttribute('class')).includes('unfolding'), 'opening, it unfolds');
  check((await css('.side-fold.unfolding', 'animationName')) === 'unfold', 'its height grows from nothing');
  check((await css('.side-fold.unfolding', 'animationDuration')) === '0.18s', 'over 180ms', await css('.side-fold.unfolding', 'animationDuration'));
  const chevron = '.app:not([hidden]) [data-section="local"] .side-chevron';
  check(/transform/.test(await css(chevron, 'transitionProperty')), 'its chevron turns rather than swapping');
  await page.waitForTimeout(300);
  check(!(await fold.getAttribute('class')).includes('unfolding'), 'and settles open');
  const turned = await css(chevron, 'transform');
  check(/^matrix\(\s*[-0-9.e]+,\s*1,\s*-1,/.test(turned), 'pointing down', turned);
  await local.click();
  check((await fold.count()) === 1 && (await fold.getAttribute('class')).includes('folding'), 'closing, the items stay while they fold away');
  check(await fold.evaluate((el) => el.inert), 'out of reach meanwhile');
  await fold.waitFor({ state: 'detached', timeout: 1000 });
  check(true, 'then they are gone');
  check((await css(chevron, 'transform')) === 'none', 'the chevron turns back');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await local.click();
  check((await fold.getAttribute('class')).trim() === 'side-fold', 'with reduced motion it opens at once');
  await local.click();
  check((await fold.count()) === 0, 'and closes at once');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // ---- Fetch spins while it runs, then shows a check ----
  await page.evaluate(() => {
    window.__fetch = [];
    const btn = document.querySelector('.app:not([hidden]) .tool-btn[aria-label="Fetch"]');
    new MutationObserver(() => {
      const icon = btn.querySelector('svg');
      const style = getComputedStyle(icon);
      window.__fetch.push({ at: performance.now(), cls: btn.className, spin: style.animationName, done: icon.classList.contains('tool-done'), colour: style.color });
    }).observe(btn, { attributes: true, subtree: true, childList: true });
  });
  await page.click('.app:not([hidden]) .tool-btn[aria-label="Fetch"]');
  await page.waitForSelector('.app:not([hidden]) .tool-btn.done .tool-done');
  await page.waitForSelector('.app:not([hidden]) .tool-btn[aria-label="Fetch"]:not(.done)', { timeout: 2000 });
  const seen = await page.evaluate(() => window.__fetch);
  const running = seen.find((s) => s.cls.includes('running'));
  check(running?.spin === 'spin', 'its icon spins while it runs', seen);
  const shown = seen.find((s) => s.done);
  const hidden = seen.find((s) => shown && s.at > shown.at && !s.done);
  const held = hidden && hidden.at - shown.at;
  check(held > 450 && held < 1000, 'then a check shows for 600ms', held);
  const [accent, green] = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    const read = (v) => ((probe.style.color = `var(${v})`), getComputedStyle(probe).color);
    const both = [read('--accent'), read('--add')];
    probe.remove();
    return both;
  });
  check(shown?.colour === green && shown.colour !== accent, 'in green, not teal', shown);

  // ---- a count rolls to its new number ----
  const push = '.app:not([hidden]) .tool-btn[aria-label="Push"] .tool-badge';
  const before = Number(await page.locator(push).innerText());
  check((await page.locator(`${push} .roll`).count()) === 0, 'a count that has not changed sits still');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'One more');
  await refresh(page);
  await page.waitForSelector(`${push} .roll:text-is("${before + 1}")`);
  check((await css(`${push} .roll`, 'animationName')) === 'roll-in', 'Push’s count rolls up to the new number');
  check((await css(push, 'overflow')) === 'hidden', 'inside its badge');

  // ---- a toast folds away when dismissed ----
  await clear();
  const toast = page.locator('.toast:not(.leaving)').first();
  await toast.waitFor();
  const toasts = await page.locator('.toast').count();
  await toast.locator('button[aria-label="Dismiss"]').click();
  const leaving = page.locator('.toast.leaving');
  check((await leaving.count()) === 1, 'a dismissed toast stays while it leaves');
  check((await leaving.getAttribute('aria-hidden')) === 'true' && (await leaving.evaluate((el) => el.inert)), 'unseen by assistive tech and out of reach');
  let list = await moves();
  const leave = list.find((m) => m.id === 'leave' && m.cls.includes('toast'));
  check(leave && /maxHeight/.test(leave.frames) && /opacity/.test(leave.frames) && leave.duration === 140, 'it fades and folds up over --dur-2', list);
  check(leave && /"marginBottom":"-8px"/.test(leave.frames), 'taking the gap below it along', leave);
  await leaving.waitFor({ state: 'detached', timeout: 1000 });
  check((await page.locator('.toast').count()) === toasts - 1, 'then it is gone');

  // ---- a tab folds away when closed ----
  await clear();
  await page.locator('.tab[role="tab"]').nth(1).hover();
  await page.locator('.tab[role="tab"]').nth(1).locator('.tab-close').click();
  check((await page.locator('.tab[role="tab"]').count()) === 1, 'a closed tab is no longer a tab at once');
  check((await page.locator('.tab.leaving').count()) === 1, 'but stays a moment');
  list = await moves();
  const closing = list.find((m) => m.id === 'leave' && m.cls.includes('tab'));
  check(closing && /maxWidth/.test(closing.frames) && /"marginRight":"-2px"/.test(closing.frames) && closing.duration === 140, 'folding sideways, with the gap after it', list);
  await page.locator('.tab.leaving').waitFor({ state: 'detached', timeout: 1000 });
  check(true, 'then it is gone');

  // ---- buttons give a little when pressed ----
  for (const sel of ['.app:not([hidden]) .tool-btn[aria-label="Fetch"]', '.tab-add']) {
    const b = await page.locator(sel).boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(200);
    const pressed = await css(sel, 'transform');
    // Released elsewhere, so that it is not a click.
    await page.mouse.move(b.x + b.width / 2, b.y + 200);
    await page.mouse.up();
    check(/^matrix\(0\.97, 0, 0, 0\.97/.test(pressed), `${sel.split(' ').pop()} scales to .97 when pressed`, pressed);
  }

  // The same notice again counts up on the one shown: no copy folds away.
  const fetchBtn = '.app:not([hidden]) .tool-btn[aria-label="Fetch"]:not(:disabled)';
  await page.click(fetchBtn);
  await page.waitForSelector('.toast:not(.leaving)');
  await page.waitForSelector(fetchBtn);
  await page.click(fetchBtn);
  await page.waitForSelector('.toast .toast-count');
  check((await page.locator('.toast.leaving').count()) === 0, 'a repeated notice counts up without a copy folding away');
  await page.locator('.toast:not(.leaving) button[aria-label="Dismiss"]').click();
  await page.locator('.toast').waitFor({ state: 'detached', timeout: 1000 });

  // The last tab goes with its strip, at once, as the welcome screen shows.
  await page.locator('.tab[role="tab"]').hover();
  await page.locator('.tab[role="tab"] .tab-close').click();
  await page.waitForSelector('.welcome');
  check((await page.locator('.tabs').count()) === 0, 'closing the last tab takes the strip away with it');
  await page.goto(`http://127.0.0.1:${port}/?repo=${encodeURIComponent(work)}`);
  await page.waitForSelector('.app:not([hidden]) .row');
  await idle(page);

  // ---- with reduced motion, things just go ----
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.click('.app:not([hidden]) .tool-btn[aria-label="Fetch"]');
  const next = page.locator('.toast:not(.leaving)').first();
  await next.waitFor();
  await next.locator('button[aria-label="Dismiss"]').click();
  check((await page.locator('.toast.leaving').count()) === 0, 'a dismissed toast goes at once');
}
