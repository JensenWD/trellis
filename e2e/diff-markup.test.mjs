// File content is shown as text in every diff layout, with highlighting and
// word changes on, never interpreted as markup.
import { git, open, refresh } from './lib.mjs';

const OLD = '<p>Hello <img src=x onerror=window.__xss=1> &lt;world&gt;</p>';
const NEW = '<p>Goodbye <img src=x onerror=window.__xss=2> &lt;there&gt;</p>';

export default async function ({ page, port, work, check }) {
  const chunks = [];
  page.on('request', (r) => /\/prism-[^/]*\.js$/.test(r.url()) && chunks.push(r.url()));
  await open(page, port, work);
  check(chunks.length === 0, 'the highlighter is not loaded for the first paint');

  await page.locator('.row:has(.cell.subject:text-is("Bump app to v2"))').click();
  await page.locator('.file-row:has(.file-name:text-is("page.html"))').click();
  await page.waitForSelector('.diff');

  for (const layout of ['Inline', 'Split']) {
    await page.click(`.diff .segmented button:text-is("${layout}")`);
    // Wait for highlighted markup, so the assertions see the decorated path.
    await page.waitForSelector('.diff td.code span.tk-tag');
    const del = layout === 'Inline' ? '.diff tr.dl.del td.code' : '.diff td.code.del';
    const add = layout === 'Inline' ? '.diff tr.dl.add td.code' : '.diff td.code.add';
    check((await page.locator(del).first().textContent()) === OLD, `${layout}: removed line is the raw text`);
    check((await page.locator(add).first().textContent()) === NEW, `${layout}: added line is the raw text`);
    check((await page.locator(`${del} .wd`).count()) > 0 && (await page.locator(`${add} .wd`).count()) > 0, `${layout}: word changes shown`);
    check((await page.locator(`${add} .wd`).allTextContents()).includes('Goodbye'), `${layout}: the changed word is marked`);
    check((await page.locator('img').count()) === 0, `${layout}: no img element was created`);
    check((await page.evaluate(() => window.__xss)) === undefined, `${layout}: no handler ran`);
  }

  check(chunks.length === 1, 'the highlighter chunk loads when a diff opens', chunks);
  check(await page.evaluate(() => window.Prism?.manual === true), 'Prism never highlights the page by itself');

  // The layout is remembered.
  await page.reload();
  await page.waitForSelector('.row');
  await page.locator('.row:has(.cell.subject:text-is("Bump app to v2"))').click();
  await page.locator('.file-row:has(.file-name:text-is("page.html"))').click();
  await page.waitForSelector('.diff table.split');
  check(await page.locator('.diff .segmented button.on').innerText() === 'Split', 'split layout remembered');
  await page.click('.diff button[aria-label="Close diff"]');

  await limits({ page, work, check, git, refresh });
}

/** Very long lines and very large diffs are shown plain. */
export async function limits({ page, work, check, git, refresh }) {
  const fs = await import('node:fs');
  const long = 'x'.repeat(3000);
  fs.writeFileSync(`${work}/long.js`, `const a = 1;\nconst s = "${long}";\n`);
  const lines = (tag) => Array.from({ length: 6000 }, (_, i) => `const v${i} = "${tag}${i}";`).join('\n') + '\n';
  fs.writeFileSync(`${work}/big.js`, lines('old'));
  git(work, 'add', 'long.js', 'big.js');
  git(work, 'commit', '-qm', 'Long and big files', '--', 'long.js', 'big.js');
  fs.writeFileSync(`${work}/long.js`, `const a = 2;\nconst s = "${long}y";\n`);
  fs.writeFileSync(`${work}/big.js`, lines('new'));
  await refresh(page);

  await page.click('.row.wip');
  await page.locator('.file-row:has(.file-name:text-is("long.js"))').click();
  await page.click('.diff .segmented button:text-is("Inline")');
  await page.waitForSelector('.diff tr.dl.del td.code span.tk-keyword');
  const dels = page.locator('.diff tr.dl.del td.code');
  check((await dels.nth(0).locator('span').count()) > 0, 'short line highlighted');
  check((await dels.nth(1).locator('span').count()) === 0, 'very long line left plain');
  check((await dels.nth(1).textContent()) === `const s = "${long}";`, 'very long line shown in full');

  await page.locator('.file-row:has(.file-name:text-is("big.js"))').click();
  await page.waitForSelector('.diff tr.dl.add');
  await page.waitForTimeout(500);
  check((await page.locator('.diff td.code span').count()) === 0, 'very large diff shown plain');
}
