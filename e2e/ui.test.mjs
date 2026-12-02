// Interface details: one badge for a branch that matches its remote copy,
// rich text in commit messages and pull request descriptions (never HTML),
// panes resized by dragging, and notifications at the top that say what
// happened.
import fs from 'node:fs';
import path from 'node:path';
import { git, idle, open, refresh } from './lib.mjs';

const BODY = `This is **bold**, *italic*, _also italic_, ~~gone~~ and \`some_code\`.
A snake_case_name and 2 * 3 * 4 stay as they are.

- first point
- second point with a [link](https://example.com/docs)
  - nested

\`\`\`
fn main() {}
\`\`\`

Bare https://example.com/bare. and javascript:alert(1) and [bad](javascript:alert(1)).
<img src=x onerror="window.__xss=1"> <script>window.__xss=2</script>

Co-authored-by: Ann Example <ann@example.com>`;

const PR_BODY = `<!-- template: please fill in -->
## Summary

Adds **login**. See [the issue](https://github.com/acme/widgets/issues/3).

- [x] tests
- [ ] docs

| Part | State |
| --- | :---: |
| form | done |

> quoted

<details><summary>Screenshot</summary>
<img alt="the form" src="https://example.com/shot.png">
</details>

<a href="javascript:alert(1)" onclick="window.__prXss=1">click</a>`;

export default async function ({ page, port, work, check, ghState }) {
  // ---- a branch and its remote copy on the same commit: one badge -----------------
  const loginSha = git(work, 'rev-parse', 'feature/login').trim();
  fs.writeFileSync(
    ghState,
    JSON.stringify({
      prs: [
        {
          number: 7,
          title: 'Add a login form',
          body: PR_BODY,
          author: { login: 'grace' },
          url: 'https://github.com/acme/widgets/pull/7',
          isDraft: false,
          headRefName: 'feature/login',
          headRepositoryOwner: { login: 'acme' },
          isCrossRepository: false,
          headRefOid: loginSha,
          baseRefName: 'main',
          updatedAt: '2026-11-30T10:00:00Z',
          reviewDecision: '',
          statusCheckRollup: [],
        },
      ],
    }),
  );
  const origin = git(work, 'remote', 'get-url', 'origin').trim();
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  git(work, 'remote', 'set-url', '--push', 'origin', origin);
  // A commit whose message is written in Markdown.
  fs.writeFileSync(path.join(work, 'rich.txt'), 'rich\n');
  git(work, 'add', 'rich.txt');
  git(work, 'commit', '-qm', `Write a rich message\n\n${BODY}`, '--', 'rich.txt');

  await open(page, port, work);
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (url) => {
      window.__opened.push(url);
      return null;
    };
  });
  const login = page.locator('.row .ref-badge[data-ref="refs/heads/feature/login"]').first();
  check((await login.getAttribute('data-synced')) === 'refs/remotes/origin/feature/login', 'feature/login and origin/feature/login fold into one badge');
  check((await page.locator('.row .ref-badge[data-ref="refs/remotes/origin/feature/login"]').count()) === 0, 'the remote copy has no badge of its own');
  check((await login.locator('> span').textContent()) === 'feature/login', 'named once');
  check((await login.locator('svg').count()) === 2 && (await login.locator('svg.synced-icon').count()) === 1, 'with the branch icon and the cloud icon');
  // main and origin/main are on different commits: two badges.
  check((await page.locator('.row .ref-badge[data-ref="refs/remotes/origin/main"]').count()) === 1, 'a remote copy elsewhere keeps its badge');
  check(!(await page.locator('.row .ref-badge[data-ref="refs/heads/main"]').getAttribute('data-synced')), 'and the local branch has none folded in');
  // Its menu has the remote copy's own actions too.
  await login.click({ button: 'right' });
  check((await page.locator('.menu-item:text-is("Checkout feature/login")').count()) === 1, 'menu: the branch');
  check((await page.locator('.menu-item:text-is("Delete feature/login from origin…")').count()) === 1, 'menu: the remote copy');
  await page.click('.menu-item:text-is("Hide origin/feature/login in graph")');
  await idle(page);
  check(!(await page.locator('.row .ref-badge[data-ref="refs/heads/feature/login"]').first().getAttribute('data-synced')), 'a hidden remote copy leaves a plain local badge');
  await page.click('.graph-filter button:has-text("Show all")').catch(() => undefined);
  await idle(page);

  // ---- rich text in a commit message ------------------------------------------------------
  const head = git(work, 'rev-parse', 'HEAD').trim();
  await page.click(`.row[data-id="${head}"]`);
  const body = page.locator('.detail .commit-body');
  await body.waitFor();
  check((await body.locator('strong').first().textContent()) === 'bold', 'bold');
  check(JSON.stringify(await body.locator('em').allTextContents()) === JSON.stringify(['italic', 'also italic']), 'italic, both ways', await body.locator('em').allTextContents());
  check((await body.locator('del').textContent()) === 'gone', 'struck through');
  check((await body.locator('code').first().textContent()) === 'some_code', 'inline code');
  check((await body.textContent()).includes('A snake_case_name and 2 * 3 * 4 stay as they are.'), 'underscores in words and lone stars stay text');
  check((await body.locator(':scope > ul > li').count()) === 2 && (await body.locator('ul ul li').textContent()) === 'nested', 'lists, nested');
  check((await body.locator('pre.md-code').textContent()) === 'fn main() {}', 'code block');
  check((await body.locator('.md-link').count()) === 2, 'two http links, nothing else', await body.locator('.md-link').allTextContents());
  check((await body.locator('a[href]').count()) === 0, 'no real hrefs: nothing can navigate the window');
  check((await body.textContent()).includes('[bad](javascript:alert(1))') === false && (await body.textContent()).includes('bad'), 'a javascript: link is plain text');
  check((await body.textContent()).includes('<img src=x onerror="window.__xss=1"> <script>window.__xss=2</script>'), 'HTML shown as text');
  check((await body.locator('img, script').count()) === 0 && !(await page.evaluate(() => window.__xss)), 'and never run');
  check((await body.textContent()).includes('Co-authored-by: Ann Example <ann@example.com>'), 'trailers kept as written');
  await body.locator('.md-link:text-is("link")').click();
  check((await page.evaluate(() => window.__opened)).includes('https://example.com/docs'), 'a link opens outside the app');
  check(page.url().startsWith(`http://127.0.0.1:${port}/`), 'and the window stays put');

  // ---- rich text in a pull request description ----------------------------------------------
  await page.waitForSelector('.sidebar [data-section="prs"]');
  await page.click('.sidebar [data-section="prs"]');
  await page.click('.sidebar .side-pr-item[data-pr="7"]');
  const pr = page.locator('.pr-description');
  await pr.waitFor();
  check((await pr.locator('.md-h2').textContent()) === 'Summary', 'heading');
  check(!(await pr.textContent()).includes('template'), 'template comments left out');
  check((await pr.locator('li.md-task input:checked').count()) === 1 && (await pr.locator('li.md-task input').count()) === 2, 'task list');
  check((await pr.locator('table th').count()) === 2 && (await pr.locator('table td').nth(1).getAttribute('style'))?.includes('center'), 'table, aligned');
  check((await pr.locator('blockquote').textContent()) === 'quoted', 'quote');
  check((await pr.locator('.md-image').textContent()) === 'the form', 'a picture is a link to it, never fetched');
  check((await pr.locator('img').count()) === 0, 'no image element');
  check((await pr.textContent()).includes('<a href="javascript:alert(1)" onclick="window.__prXss=1">click</a>'), 'raw links shown as text');
  check(!(await page.evaluate(() => window.__prXss)), 'and never run');
  await page.click('button[aria-label="Close pull request"]');

  // ---- panes, resized by dragging ---------------------------------------------------------
  const width = (sel) => page.locator(sel).first().evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const drag = async (handle, dx, dy = 0) => {
    const box = await page.locator(handle).first().boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 4 });
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.mouse.up();
  };
  const app = '.app:not([hidden])';
  check((await width(`${app} .sidebar`)) === 264 && (await width(`${app} .main > :last-child`)) === 384, 'default widths');
  await drag(`${app} .pane-split[data-pane="side"]`, 100);
  check((await width(`${app} .sidebar`)) === 364, 'the sidebar follows the drag', await width(`${app} .sidebar`));
  await drag(`${app} .pane-split[data-pane="detail"]`, -120);
  check((await width(`${app} .main > :last-child`)) === 504, 'so does the detail panel', await width(`${app} .main > :last-child`));
  await drag(`${app} .pane-split[data-pane="side"]`, 5000);
  const graph = await width(`${app} .center`);
  check(graph >= 360, 'the graph always keeps its room', graph);
  await page.locator(`${app} .pane-split[data-pane="side"]`).dblclick();
  check((await width(`${app} .sidebar`)) === 264, 'double-click restores the default');
  await page.locator(`${app} .pane-split[data-pane="side"]`).focus();
  await page.keyboard.press('ArrowRight');
  check((await width(`${app} .sidebar`)) === 280, 'arrow keys move it too');
  await page.reload();
  await page.waitForSelector('.row');
  check((await width(`${app} .sidebar`)) === 280 && (await width(`${app} .main > :last-child`)) === 504, 'sizes are remembered');
  // Inside the uncommitted-changes panel: unstaged above, staged below.
  await page.click('.row.wip');
  await page.waitForSelector('.wip-panel .wip-staged');
  const heights = () =>
    page.evaluate(() => [...document.querySelectorAll('.wip-panel .file-group')].slice(0, 2).map((g) => Math.round(g.getBoundingClientRect().height)));
  const [u0, s0] = await heights();
  await drag(`${app} .pane-split[data-pane="wip"]`, 0, 80);
  const [u1, s1] = await heights();
  check(Math.abs(u1 - u0 - 80) <= 3 && Math.abs(s0 - s1 - 80) <= 3, 'unstaged and staged files share the space as dragged', { u0, s0, u1, s1 });

  // ---- notifications: at the top, saying what happened ---------------------------------------
  await page.click('.tool-btn:has-text("Branch")');
  await page.fill('.dialog input[type=text]', 'notes/today');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  const done = page.locator('.toast:has-text("Created branch notes/today and checked it out")');
  await done.waitFor();
  const box = await done.boundingBox();
  const toolbar = await page.locator(`${app} .toolbar`).boundingBox();
  check(box.y >= toolbar.y + toolbar.height && box.y < 200, 'at the top, under the toolbar', { box, toolbar });
  check((await done.locator('.toast-detail').textContent()) === 'Undo with ⌘Z.', 'and how to undo it');
  await page.click('.tool-btn:has-text("Branch")');
  await page.fill('.dialog input[type=text]', 'bad..name');
  await page.click('.dialog button[type=submit]');
  await idle(page);
  const failed = page.locator('.toast.error:has-text("Couldn\'t create branch bad..name")');
  await failed.waitFor();
  check(((await failed.locator('.toast-detail').textContent()) ?? '').length > 0, "a failure names what failed, with git's reason under it");
  await refresh(page);
}
