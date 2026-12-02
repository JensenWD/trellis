// One selection lights one thing: what was clicked takes the fill, other refs
// at the same commit get a tick at the edge, and the selected graph row an
// accent edge of its own.
import { expandSidebar, open } from './lib.mjs';

export default async function ({ page, port, work, check }) {
  await open(page, port, work);
  await expandSidebar(page);
  const ref = (name) => page.locator(`.sidebar [data-ref="${name}"]`);
  const classes = async (name) => (await ref(name).getAttribute('class')).split(/\s+/);

  // Picked in the sidebar: that ref is the selection, its remote copy is related.
  await ref('refs/heads/feature/login').click();
  check((await classes('refs/heads/feature/login')).includes('active'), 'the clicked ref is filled');
  const remote = await classes('refs/remotes/origin/feature/login');
  check(remote.includes('related') && !remote.includes('active'), 'its remote copy is only marked');
  check((await page.locator('.row.selected .cell.subject').innerText()) === 'Validate login input', 'the commit is selected in the graph');
  const edge = await page.locator('.row.selected').evaluate((el) => getComputedStyle(el).boxShadow);
  check(/inset/.test(edge) && /2px/.test(edge), 'the selected row has an accent edge', edge);

  // Picked in the graph: no ref takes the fill.
  await page.locator('.row:has(.cell.subject:text-is("Validate login input"))').click();
  const local = await classes('refs/heads/feature/login');
  check(local.includes('related') && !local.includes('active'), 'clicking the row leaves the sidebar marked, not filled');
  check((await page.locator('.sidebar .side-item.active').count()) === 0, 'nothing in the sidebar is filled');
  const tick = await ref('refs/heads/feature/login').evaluate((el) => getComputedStyle(el, '::before').width);
  check(tick === '3px', 'the mark is a 3px tick', tick);

  // The commit's panel: its subject is the one heading, hash and refs one
  // line, then who, when and its parent without a label column.
  const panel = page.locator('.detail.commit-panel');
  await panel.locator('h2').waitFor();
  check((await panel.locator('h2').allTextContents()).join('|') === 'Validate login input', 'the subject is the only heading');
  const line = await panel.locator('.commit-line').innerText();
  check(/^[0-9a-f]{7}/.test(line) && line.includes('feature/login') && line.includes('origin/feature/login'), 'hash and refs on one line', line);
  check((await panel.locator('.author-line .commit-author').innerText()) === 'Ada Fixture' && (await panel.locator('.author-line > .dim').count()) === 1, 'the author, with the date beside');
  check(/^Parent [0-9a-f]{7}$/.test(await panel.locator('.commit-parents').innerText()), 'its parent, in words');
  check((await panel.locator('dl, dt').count()) === 0, 'no label column');
}
