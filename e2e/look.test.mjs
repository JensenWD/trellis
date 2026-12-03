// How things look at rest: the rules of the design review that are a matter
// of style rather than behaviour, read from the computed styles.
import { open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  const style = (locator, prop) => locator.evaluate((el, p) => getComputedStyle(el)[p], prop);

  // ---- ref badges: only the current branch is filled ----
  const badge = (ref) => page.locator(`.row .cell.refs .ref-badge[data-ref="${ref}"]`).first();
  const current = badge('refs/heads/main');
  const other = badge('refs/heads/feature/search');
  const remote = badge('refs/remotes/origin/main');
  const lane = (locator) => locator.evaluate((el) => getComputedStyle(el).getPropertyValue('--c').trim());
  const rgb = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
  };
  check((await style(current, 'backgroundColor')) === rgb(await lane(current)), 'the current branch is filled with its lane colour');
  const chip = await style(other, 'backgroundColor');
  check(chip !== rgb(await lane(other)), 'another branch is not filled', chip);
  check((await style(other, 'color')) === rgb(await lane(other)), 'its text is its lane colour');
  check(chip === (await style(remote, 'backgroundColor')), 'local and remote refs share one neutral chip');
  check((await style(remote, 'borderTopStyle')) !== 'dashed', 'a remote ref has no dashed border', await style(remote, 'borderTopStyle'));
  check((await remote.locator('svg').count()) === 1 && (await remote.locator('svg.lucide-cloud').count()) === 1, 'its cloud tells it apart');
  const heights = await Promise.all([current, other, remote].map((b) => b.evaluate((el) => el.getBoundingClientRect().height)));
  check(new Set(heights).size === 1, 'filled and plain badges are the same height', heights);

  // ---- teal means "current" and "primary action", not "you can click this" ----
  await page.locator('.row:has(.cell.subject:text-is("Validate login input"))').click();
  const parent = page.locator('.commit-parents button');
  await parent.waitFor();
  const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
  check((await style(parent, 'color')) === (await style(page.locator('.commit-parents'), 'color')), 'a parent hash is the colour of the text around it');
  check((await style(parent, 'color')) !== rgb(accent), 'not teal');
  check((await style(parent, 'textDecorationLine')) === 'none', 'no underline at rest');
  await parent.hover();
  check((await style(parent, 'textDecorationLine')) === 'underline', 'an underline on hover');

  await page.locator('.commit-panel .file-row:has(.file-name:text-is("login.txt"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("File history")');
  const show = page.locator('.history-actions .link').first();
  await show.waitFor();
  check((await style(show, 'color')) === (await style(page.locator('.history-item.active'), 'color')), "a file history's links are plain text");
  await page.keyboard.press('Escape');

  // ---- icon buttons: a 28px target; a section's actions show when wanted ----
  const close = page.locator('.tab-close').first();
  const size = await close.evaluate((el) => [el.getBoundingClientRect().width, el.getBoundingClientRect().height]);
  check(size[0] === 28 && size[1] === 28, 'an icon button is 28px square', size);
  await page.mouse.move(700, 900);
  const add = page.locator('.side-section:has([data-section="local"]) button[aria-label="Create branch"]');
  check((await style(add, 'opacity')) === '0', "a section's actions are out of sight at rest");
  await page.locator('[data-section="local"]').hover();
  check((await style(add, 'opacity')) === '1', 'hovering the section shows them');
  await page.mouse.move(700, 900);
  await page.locator('.side-filter').focus();
  await page.keyboard.press('Tab');
  check(await page.locator('[data-section="local"]').evaluate((el) => el === document.activeElement), 'the keyboard reaches the section');
  check((await style(add, 'opacity')) === '1', 'and shows them');
  await page.keyboard.press('Tab');
  check(await add.evaluate((el) => el === document.activeElement), 'they can be tabbed to');
  await page.locator('.side-filter').focus();
  const queuePlus = page.locator('.queue-tools button[aria-label="New agent workspace"]');
  check((await style(queuePlus, 'opacity')) === '0', "the agents' actions too");
  const eye = page.locator('.side-section:has([data-section="remote"]) button[aria-label="Hide remote branches in graph"]');
  await page.locator('[data-section="remote"]').hover();
  await eye.click();
  await page.mouse.move(700, 900);
  check((await style(page.locator('.side-section:has([data-section="remote"]) .icon-btn.on'), 'opacity')) === '1', 'one switched on stays in sight');
  await page.locator('.side-section:has([data-section="remote"]) .icon-btn.on').click();

  // ---- raised surfaces: a lit top edge sets them apart from the scrim ----
  const lit = (shadow) => /rgba\(255, 255, 255, 0\.04\) 0px 1px 0px 0px inset/.test(shadow);
  await page.locator('.row:has(.cell.subject:text-is("Add login form"))').click({ button: 'right' });
  const menu = page.locator('.menu').first();
  check(lit(await style(menu, 'boxShadow')), 'a menu has a 1px inner highlight', await style(menu, 'boxShadow'));
  await page.keyboard.press('Escape');
  await page.click('.tool-btn:has-text("Branch")');
  const dialog = page.locator('.dialog');
  check(lit(await style(dialog, 'boxShadow')), 'so does a dialog', await style(dialog, 'boxShadow'));
  await page.keyboard.press('Escape');

  // ---- the agents queue: row titles at weight 500 ----
  const title = page.locator('.agent-queue .ws-title').first();
  check((await style(title, 'fontWeight')) === '500', "a queue row's title is weight 500", await style(title, 'fontWeight'));

  // ---- mono text is 1px smaller than the text beside it ----
  await page.locator('.row:has(.cell.subject:text-is("Validate login input"))').click();
  const hash = page.locator('.commit-parents button.mono');
  await hash.waitFor();
  const px = async (l) => parseFloat(await style(l, 'fontSize'));
  check((await px(hash)) === (await px(page.locator('.commit-parents'))) - 1, 'a parent hash is 1px smaller than its line', [await px(hash), await px(page.locator('.commit-parents'))]);
  await page.locator('.commit-panel .file-row:has(.file-name:text-is("login.txt"))').click({ button: 'right' });
  await page.click('.menu-item:text-is("File history")');
  const meta = page.locator('.history-item .history-meta').first();
  await meta.waitFor();
  check((await px(meta.locator('.mono'))) === (await px(meta)) - 1, "so is a hash in a file's history", [await px(meta.locator('.mono')), await px(meta)]);
  await page.keyboard.press('Escape');
}
