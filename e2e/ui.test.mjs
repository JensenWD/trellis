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

Wrap the label in <span> so Vec<Span> and <!-- markers stay.
After the marker, this line is still here.

${'# a' + ' '.repeat(100000) + 'b'}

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

\`\`\`html
<p>kept</p> <!-- kept in code -->
\`\`\`

Inline \`<!-- also kept -->\` and <!-- dropped --> a <span>span</span> shown bare.

<details><summary>Screenshot</summary>
<img alt="the form" src="https://example.com/shot.png">
</details>

<a href="javascript:alert(1)" onclick="window.__prXss=1">click</a>`;

// A review comment as CodeRabbit writes them: Markdown inside HTML blocks.
const CODERABBIT = `**Actionable comments posted: 1**

<details>
<summary>🧹 Nitpick comments (1)</summary><blockquote>

<details>
<summary>src/login.ts (1)</summary><blockquote>

\`12-14\`: **Trim the name before saving.**

Leading spaces end up in the record &amp; break lookups.

</blockquote></details>

</blockquote></details>

<details open>
<summary>📜 Review details</summary>

<table><tr><th align="left">File</th><th>Change</th></tr>
<tr><td><code>src/login.ts</code></td><td>Adds <b>trim</b> &lt;here&gt; and <a href="https://example.com/rule">a rule</a></td></tr></table>

</details>

<sub>Reply <kbd>@coderabbitai</kbd> to <a href="javascript:alert(1)" onclick="window.__crXss=1">chat</a>.</sub> <script>window.__crXss=2</script>

<!-- This is an auto-generated comment by CodeRabbit -->`;

// HTML where it is not structure: in a table cell, in code at any depth.
const EDGES = `| a | b |
|---|---|
| x | <div align="center">y</div> |

Example:

    <div>
    <p>hi</p>
    </div>

1. Add:
    \`\`\`html
    <section>kept</section>
    \`\`\`

<pre>if (a < 10 && b > 5) {}</pre>

&constructor; and <b>use \`</b>\` to close</b>`;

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
      conversation: {
        7: {
          comments: [
            { author: { login: 'ann' }, body: 'Nice, **ship it**. <img src=x onerror="window.__cXss=1">', createdAt: '2026-11-30T12:00:00Z', url: 'https://github.com/acme/widgets/pull/7#issuecomment-1' },
            { author: { login: 'coderabbitai' }, body: CODERABBIT, createdAt: '2026-11-30T12:05:00Z', url: 'https://github.com/acme/widgets/pull/7#issuecomment-2' },
            { author: { login: 'edgar' }, body: EDGES, createdAt: '2026-11-30T12:10:00Z', url: 'https://github.com/acme/widgets/pull/7#issuecomment-3' },
          ],
          reviews: [
            { author: { login: 'bob' }, body: 'One thing to fix.', state: 'CHANGES_REQUESTED', submittedAt: '2026-11-30T11:00:00Z' },
            { author: { login: 'bob' }, body: '', state: 'COMMENTED', submittedAt: '2026-11-30T11:00:01Z' },
          ],
        },
      },
      inline: {
        7: [
          { id: 41, user: { login: 'bob' }, body: 'Use `trim()` here', created_at: '2026-11-30T10:59:00Z', html_url: 'https://github.com/acme/widgets/pull/7#discussion_r41', path: 'src/login.ts', line: 12, diff_hunk: '@@ -1,2 +1,3 @@\n const a = 1;\n+const name = input;' },
          { id: 42, in_reply_to_id: 41, user: { login: 'grace' }, body: 'Done.', created_at: '2026-11-30T11:30:00Z', html_url: 'https://github.com/acme/widgets/pull/7#discussion_r42', path: 'src/login.ts', line: 12 },
        ],
      },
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
  check((await page.locator('.menu-item:text-is("Check out feature/login")').count()) === 1, 'menu: the branch');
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
  check((await body.textContent()).includes('Wrap the label in <span> so Vec<Span> and <!-- markers stay.'), 'a commit message keeps its tags and comment markers', (await body.textContent()).slice(-400));
  check((await body.textContent()).includes('After the marker, this line is still here.'), 'and everything after them');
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
  check((await pr.locator('pre.md-code').textContent()) === '<p>kept</p> <!-- kept in code -->', 'but a comment in a code block is code', await pr.locator('pre.md-code').allTextContents());
  check((await pr.textContent()).includes('<!-- also kept -->') && !(await pr.textContent()).includes('dropped'), 'and in inline code');
  check((await pr.textContent()).includes('a span shown bare.'), 'layout tags in a description are dropped, their text kept');
  check((await pr.locator('li.md-task input:checked').count()) === 1 && (await pr.locator('li.md-task input').count()) === 2, 'task list');
  check((await pr.locator('table th').count()) === 2 && (await pr.locator('table td').nth(1).getAttribute('style'))?.includes('center'), 'table, aligned');
  check((await pr.locator('blockquote').textContent()) === 'quoted', 'quote');
  check(!/mono|Menlo|Consolas/i.test(await pr.locator('table td').first().evaluate((td) => getComputedStyle(td).fontFamily)), "a table in text isn't styled as a diff");
  check((await pr.locator('.md-image').textContent()) === 'the form', 'a picture is a link to it, never fetched');
  check((await pr.locator('img').count()) === 0, 'no image element');
  check((await pr.textContent()).includes('click') && (await pr.locator('.md-link:text-is("click")').count()) === 0, 'a javascript: link shows its text, not a link');
  check((await pr.locator('a[href], [onclick]').count()) === 0, 'no address or handler from the text reaches the page');
  check((await pr.locator('details.md-details summary').textContent()) === 'Screenshot', 'details in a description fold');
  check(!(await page.evaluate(() => window.__prXss)), 'and never run');
  // The pull request takes the detail panel's room.
  check((await page.locator(`.app:not([hidden]) .main.wide`).count()) === 1 && (await page.locator('.app:not([hidden]) .main > .detail-slot > .detail').count()) === 0, 'no detail panel while a pull request is shown');
  // Its conversation: comments, reviews and threads on the diff, oldest first.
  await page.waitForSelector('.pr-conversation h3:has-text("6 comments")');
  const kinds = await page.locator('.pr-conversation > .pr-comment, .pr-conversation > .pr-thread').evaluateAll((els) => els.map((e) => e.className.split(' ')[0]));
  check(JSON.stringify(kinds) === JSON.stringify(['pr-thread', 'pr-comment', 'pr-comment', 'pr-comment', 'pr-comment']), 'a thread, a review, comments, oldest first', kinds);
  const thread = page.locator('.pr-thread');
  check((await thread.locator('.pr-thread-where').textContent()).includes('src/login.ts:12'), 'the thread says where');
  check((await thread.locator('.pr-thread-hunk .add').textContent()) === '+const name = input;', 'with the diff it is on');
  check(JSON.stringify(await thread.locator('.pr-comment-head strong').allTextContents()) === JSON.stringify(['bob', 'grace']), 'and its reply');
  check((await thread.locator('.pr-comment-body code').textContent()) === 'trim()', 'comments are rich text');
  check((await page.locator('.pr-comment.review-changes_requested .pr-comment-verdict').textContent()) === 'requested changes', 'a review says what it decided');
  check((await page.locator('.pr-comment-comment strong:has-text("ship it")').count()) === 1, 'a comment');
  check(!(await page.evaluate(() => window.__cXss)) && (await page.locator('.pr-conversation img').count()) === 0, 'markup in comments never runs');

  // CodeRabbit's HTML: folded sections, quotes, a table, bold, code, links.
  const rabbit = page.locator('.pr-comment:has(.pr-comment-head strong:text-is("coderabbitai")) .pr-comment-body');
  const said = await rabbit.textContent();
  check(!/<\/?(details|summary|blockquote|table|td|b|code|sub|kbd)\b/.test(said), 'no HTML tags shown as text', said);
  check((await rabbit.locator('strong').first().textContent()) === 'Actionable comments posted: 1', 'Markdown around the HTML');
  const summaries = await rabbit.locator('summary').allTextContents();
  check(JSON.stringify(summaries) === JSON.stringify(['🧹 Nitpick comments (1)', 'src/login.ts (1)', '📜 Review details']), 'every <details> folds under its summary', summaries);
  check((await rabbit.locator('details details').count()) === 1, 'nested as written');
  check((await rabbit.locator('> details').first().getAttribute('open')) === null && (await rabbit.locator('> details').nth(1).getAttribute('open')) !== null, 'closed unless written open');
  const nit = rabbit.locator('details details blockquote');
  check((await nit.locator('code').textContent()) === '12-14' && (await nit.locator('strong').textContent()) === 'Trim the name before saving.', 'Markdown inside the HTML', await nit.innerHTML());
  check((await nit.textContent()).includes('in the record & break lookups'), 'character references read');
  await rabbit.locator('summary:text-is("🧹 Nitpick comments (1)")').click();
  check((await rabbit.locator('> details').first().getAttribute('open')) !== null, 'a summary opens its section');
  const table = rabbit.locator('table');
  check((await table.locator('th').count()) === 2 && (await table.locator('th').first().getAttribute('style'))?.includes('left'), 'an HTML table, aligned');
  check((await table.locator('td code').textContent()) === 'src/login.ts' && (await table.locator('td strong').textContent()) === 'trim', 'code and bold in its cells');
  check((await table.locator('td').nth(1).textContent()).includes('<here>'), 'escaped brackets as brackets');
  await table.locator('.md-link:text-is("a rule")').click();
  check((await page.evaluate(() => window.__opened)).includes('https://example.com/rule'), 'an HTML link opens outside the app');
  check((await rabbit.locator('sub kbd').textContent()) === '@coderabbitai', 'small print and keys');
  check(said.includes('chat') && (await rabbit.locator('.md-link:text-is("chat")').count()) === 0, 'a javascript: link is only its text');
  check(said.includes('<script>window.__crXss=2</script>') && (await page.locator('.pr-conversation script').count()) === 0, 'a script is text');
  check(!said.includes('auto-generated'), 'comments left out');
  check(!(await page.evaluate(() => window.__crXss)) && (await rabbit.locator('[onclick], a[href]').count()) === 0, 'and nothing in it runs');

  const edges = page.locator('.pr-comment:has(.pr-comment-head strong:text-is("edgar")) .pr-comment-body');
  check((await edges.locator('table').count()) === 1 && (await edges.locator('table tr').count()) === 2 && (await edges.locator('table td').last().textContent()) === 'y', 'a block tag in a table cell keeps the table whole', await edges.innerHTML());
  const code = await edges.locator('pre.md-code').allTextContents();
  check(code.includes('<div>\n<p>hi</p>\n</div>'), 'an indented code block stays code, every line', code);
  check(code.includes('<section>kept</section>') && (await edges.locator('section, .md-p').count()) === 0, 'a fence in a list item stays code', code);
  check(code.includes('if (a < 10 && b > 5) {}'), 'a < that starts no tag stays in <pre>', code);
  check((await edges.textContent()).includes('&constructor;'), 'a reference named like a JavaScript built-in is text');
  check((await edges.locator('strong').textContent()) === 'use </b> to close' && (await edges.locator('strong code').textContent()) === '</b>', 'a closing tag in code closes nothing');
  await page.click('button[aria-label="Close pull request"]');
  check((await page.locator('.app:not([hidden]) .main > .detail-slot > .detail').count()) === 1, 'the detail panel comes back');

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
  check((await width(`${app} .sidebar`)) === 264 && (await width(`${app} .main > .detail-slot > .detail`)) === 384, 'default widths');
  await drag(`${app} .pane-split[data-pane="side"]`, 100);
  check((await width(`${app} .sidebar`)) === 364, 'the sidebar follows the drag', await width(`${app} .sidebar`));
  await drag(`${app} .pane-split[data-pane="detail"]`, -120);
  check((await width(`${app} .main > .detail-slot > .detail`)) === 504, 'so does the detail panel', await width(`${app} .main > .detail-slot > .detail`));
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
  check((await width(`${app} .sidebar`)) === 280 && (await width(`${app} .main > .detail-slot > .detail`)) === 504, 'sizes are remembered');
  // A narrower window shrinks the side panels before the graph.
  await page.setViewportSize({ width: 1000, height: 950 });
  check((await width(`${app} .center`)) >= 360, 'a narrow window leaves the graph its room', await width(`${app} .center`));
  await page.setViewportSize({ width: 1500, height: 950 });
  check((await width(`${app} .sidebar`)) === 280, 'and the panels come back as wide as they were');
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

  // A merge that stops on conflicts says so, and what to do next.
  const clash = `${work}-clash`;
  git(work, 'worktree', 'add', '-q', '-b', 'clash', clash, 'HEAD');
  fs.writeFileSync(path.join(clash, 'rich.txt'), 'theirs\n');
  git(clash, 'commit', '-qam', 'Theirs');
  git(work, 'worktree', 'remove', clash);
  fs.writeFileSync(path.join(work, 'rich.txt'), 'ours\n');
  git(work, 'commit', '-qm', 'Ours', '--', 'rich.txt');
  git(work, 'reset', '-q'); // git won't merge over staged changes
  await refresh(page);
  await page.locator('.row .ref-badge[data-ref="refs/heads/clash"]').click({ button: 'right' });
  await page.click('.menu-item:text-is("Merge clash into notes/today")');
  await idle(page);
  const stopped = page.locator('.toast.error:has-text("Merging clash into notes/today stopped on conflicts")');
  await stopped.waitFor();
  check((await stopped.locator('.toast-detail').textContent()).startsWith('Resolve the conflicted files, then continue or abort.'), 'a merge stopped on conflicts says so, and what next');
  check((await page.locator('.banner:has-text("Merge in progress")').count()) === 1, 'with the banner to continue or abort');
}
