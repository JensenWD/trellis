// Narrow windows: the message is what shrinks last. Under about 1150px the
// Branch / Tag column folds into badges ahead of the message; under 1050px
// the detail panel is a drawer over the graph, open while something is
// selected, closed by Escape or a click elsewhere.
import { open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await page.setViewportSize({ width: 1100, height: 800 });
  await open(page, port, work);
  const row = (subject) => page.locator(`.row:has-text("${subject}")`).first();
  const width = async (locator) => (await locator.boundingBox())?.width ?? 0;
  // Clicked at its message's start, as a person would: the row's middle may
  // be under the drawer.
  const pick = (subject) => row(subject).locator('.cell.subject').click({ position: { x: 8, y: 10 } });

  // 1100px: three columns still, the refs folded into the message.
  check((await page.locator('.main.narrow').count()) === 0 && (await page.locator('.main > .detail-slot > .detail').count()) === 1, 'the detail panel is a column');
  check((await width(page.locator('.app:not([hidden]) .center'))) >= 519, 'the graph keeps 520px', await width(page.locator('.center')));
  check((await page.locator('.row .cell.refs').count()) === 0, 'no Branch / Tag column');
  const badges = row('Validate login input').locator('.cell.subject .inline-refs');
  check((await badges.locator('.ref-badge').count()) === 1 && (await badges.innerText()).includes('login'), 'its badge leads the message', await badges.innerText());
  check((await width(row('Validate login input').locator('.cell.subject'))) >= 200, 'the message has room', await width(row('Validate login input').locator('.cell.subject')));

  // 1000px: a drawer, closed until something is selected.
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.waitForSelector('.main.narrow');
  check((await page.locator('.detail').count()) === 0, 'nothing selected: no panel, the graph has the room');
  // The drawer will cover part of that room: the refs stay folded.
  check((await page.locator('.row .cell.refs').count()) === 0, 'the Branch / Tag column stays folded');
  check((await width(row('Validate login input').locator('.cell.subject'))) >= 300, 'and the message has the room', await width(row('Validate login input').locator('.cell.subject')));
  const drawer = page.locator('.detail-drawer');
  await pick('Validate login input');
  await drawer.locator('.commit-panel h2').waitFor();
  await drawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const box = await drawer.boundingBox();
  const graph = await page.locator('.app:not([hidden]) .center').boundingBox();
  check(Math.round(box.x + box.width) === 1000 && box.x < graph.x + graph.width - 100, 'the drawer lies over the graph', { box, graph });
  check((await drawer.locator('h2').innerText()) === 'Validate login input', 'showing the selection');

  // Escape closes it; selecting opens it again.
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'detached' });
  check(true, 'Escape closes it');
  await pick('Add login form');
  await drawer.locator('h2:text-is("Add login form")').waitFor();
  // Another row: it stays open, showing that one.
  await pick('Validate login input');
  await drawer.locator('h2:text-is("Validate login input")').waitFor();
  check((await drawer.count()) === 1, 'selecting another row keeps it open');
  // Dragging the sidebar's border is not a click elsewhere.
  const split = await page.locator('.app:not([hidden]) .pane-split[data-pane="side"]').boundingBox();
  await page.mouse.move(split.x + split.width / 2, split.y + 200);
  await page.mouse.down();
  await page.mouse.move(split.x + split.width / 2 + 20, split.y + 200, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  check((await drawer.count()) === 1, 'resizing the sidebar keeps it open');
  // A click that selects nothing closes it.
  await page.locator('.app:not([hidden]) .repo-btn.static').click();
  await drawer.waitFor({ state: 'detached' });
  check(true, 'a click elsewhere closes it');

  // Escape belongs to the search box while you are in it.
  await pick('Validate login input');
  await drawer.waitFor();
  // (Clicking the search is a click elsewhere; its shortcut is not.)
  const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
  await page.keyboard.press(mac ? 'Meta+f' : 'Control+f');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);
  check((await drawer.count()) === 1, 'Escape in the search leaves the drawer open');

  // A file's diff hides the drawer; closing the diff brings it back.
  await drawer.locator('.file-row').first().click();
  await page.waitForSelector('.diff .diff-body');
  check((await drawer.count()) === 1 && !(await drawer.isVisible()), 'the diff takes the room (the panel stays, hidden)');
  await page.keyboard.press('Escape');
  await drawer.locator('h2:text-is("Validate login input")').waitFor();
  check(await page.locator('.diff').count() === 0, 'Escape closes the diff first, and the drawer is back');
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'detached' });
  check(true, 'then the drawer');
}
