// A pull request's page: its title is the page's title, not a line in the
// header strip. (Reading, checking out and creating them: pulls.test.mjs.)
import fs from 'node:fs';
import path from 'node:path';
import { git, open } from './lib.mjs';

export default async function ({ page, port, work, check, ghState }) {
  const origin = path.join(path.dirname(work), 'origin.git');
  const title = 'Add a login form, with validation of every field and a message saying what is wrong';
  fs.writeFileSync(
    ghState,
    JSON.stringify({
      prs: [
        {
          number: 7,
          title,
          body: '## Summary\n\nAdds the form.',
          author: { login: 'grace' },
          url: 'https://github.com/acme/widgets/pull/7',
          isDraft: false,
          headRefName: 'feature/login',
          headRepositoryOwner: { login: 'acme' },
          isCrossRepository: false,
          headRefOid: git(work, 'rev-parse', 'feature/login').trim(),
          baseRefName: 'main',
          updatedAt: '2026-11-30T10:00:00Z',
          reviewDecision: '',
          statusCheckRollup: [],
        },
      ],
    }),
  );
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  git(work, 'remote', 'set-url', '--push', 'origin', origin);

  await open(page, port, work);
  await page.click('.sidebar [data-section="prs"]');
  // Its row's menu leads each item with an icon.
  await page.locator('.side-pr-item[data-pr="7"]').click({ button: 'right' });
  const rowMenu = page.locator('.menu:not(.submenu) > .menu-item');
  await rowMenu.first().waitFor();
  const bare = await rowMenu.evaluateAll((items) => items.filter((i) => !i.querySelector('.menu-lead svg')).map((i) => i.textContent));
  check((await rowMenu.count()) > 1 && bare.length === 0, 'every item in a pull request’s menu has an icon', bare);
  await page.keyboard.press('Escape');
  await page.click('.side-pr-item[data-pr="7"]');
  const heading = page.locator('.pr-view .pr-main > h2.pr-title');
  await heading.waitFor();
  check((await heading.textContent()) === title, 'the title heads the page');
  check((await page.locator('.pr-view > header .pr-title').count()) === 0, 'not in the header strip');
  const size = await heading.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  check(size >= 15 && size <= 16, 'at the size of a page title', size);
  const summary = await page.locator('.pr-description .md-h2').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  check(size >= summary, 'no smaller than the headings in its description', [size, summary]);
  check((await heading.evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace !== 'nowrap')), 'a long title wraps rather than being cut off');
}
