// Pull requests and their checks, from a stand-in for GitHub's `gh` (see
// fake-gh.mjs): listed in the sidebar, marked on branches and the toolbar,
// shown over the graph, checked out and created.
import fs from 'node:fs';
import path from 'node:path';
import { git, idle, open, refresh } from './lib.mjs';

const run = (name, conclusion, status = 'COMPLETED') => ({
  __typename: 'CheckRun',
  name,
  workflowName: 'CI',
  status,
  conclusion,
  detailsUrl: `https://github.com/acme/widgets/actions/runs/${name}`,
});
const pr = (number, title, head, extra = {}) => ({
  number,
  title,
  body: '',
  author: { login: 'grace' },
  url: `https://github.com/acme/widgets/pull/${number}`,
  isDraft: false,
  headRefName: head,
  headRepositoryOwner: { login: 'acme' },
  isCrossRepository: false,
  headRefOid: '',
  baseRefName: 'main',
  updatedAt: '2026-11-30T10:00:00Z',
  reviewDecision: '',
  statusCheckRollup: [],
  ...extra,
});

export default async function ({ page, port, work, check, ghState }) {
  const origin = path.join(path.dirname(work), 'origin.git');
  const loginSha = git(work, 'rev-parse', 'feature/login').trim();
  fs.writeFileSync(
    ghState,
    JSON.stringify({
      prs: [
        pr(7, 'Add a login form', 'feature/login', {
          body: 'Adds the form.\n\n<img src=x onerror="window.__prXss=1"> stays text.',
          headRefOid: loginSha,
          reviewDecision: 'APPROVED',
          statusCheckRollup: [run('lint', 'SUCCESS'), run('test', 'FAILURE')],
        }),
        pr(8, 'Rank search results', 'feature/search', { isDraft: true, statusCheckRollup: [run('test', '', 'IN_PROGRESS')] }),
        pr(9, 'Fix from a fork', 'main', { isCrossRepository: true, headRepositoryOwner: { login: 'someone' } }),
        pr(10, 'My fix, from my fork', 'fix', { isCrossRepository: true, headRepositoryOwner: { login: 'me' }, statusCheckRollup: [run('test', 'SUCCESS')] }),
      ],
    }),
  );
  // GitHub is where pull requests are read from; pushes still go to the
  // fixture's own bare repository, and nothing is fetched.
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  git(work, 'remote', 'set-url', '--push', 'origin', origin);
  // My fork as a second remote, with a branch of mine on it (nothing fetched).
  git(work, 'remote', 'add', 'fork', 'https://github.com/me/widgets.git');
  git(work, 'update-ref', 'refs/remotes/fork/fix', loginSha);
  git(work, 'branch', 'fix', loginSha);
  git(work, 'branch', '-q', '--set-upstream-to=fork/fix', 'fix');
  // A clean tree, so the pull request's branch can be checked out.
  git(work, 'reset', '-q', '--hard');
  git(work, 'clean', '-fdq');

  await open(page, port, work);
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (url) => {
      window.__opened.push(url);
      return null;
    };
  });
  await page.waitForSelector('.sidebar [data-section="prs"]');
  await page.click('.sidebar [data-section="prs"]');
  const item = (n) => page.locator(`.sidebar .side-pr-item[data-pr="${n}"]`);
  check((await page.locator('.sidebar .side-pr-item').count()) === 4, 'four open pull requests listed');
  check((await item(7).locator('.ci-fail').count()) === 1, 'a failed check marks the pull request as failing');
  check((await item(8).locator('.ci-pending').count()) === 1 && (await item(8).locator('.chip:text-is("draft")').count()) === 1, 'running checks, draft');

  // A local branch whose pull request is open is marked in the sidebar.
  await page.click('.sidebar [data-section="local"]');
  await page.click('.sidebar [data-folder="local:feature/"]');
  check((await page.locator('.sidebar [data-ref="refs/heads/feature/login"] .side-pr .ci-fail').count()) === 1, 'branch shows its pull request');
  // A local branch of the same name, not pushed yet, is taken to be the head.
  check((await page.locator('.sidebar [data-ref="refs/heads/feature/search"] .side-pr .ci-pending').count()) === 1, 'same-named local branch');
  check((await page.locator('.sidebar [data-ref="refs/heads/feature/search"] .side-pr').textContent()) === '#8 draft', 'a draft says so on the chip');
  check((await page.locator('.sidebar [data-ref="refs/heads/feature/login"] .side-pr').textContent()) === '#7', 'its number on the branch');
  check((await page.locator('.sidebar [data-ref="refs/heads/main"] .side-pr').count()) === 0, "a fork's branch named main is not ours");
  check((await page.locator('.sidebar [data-ref="refs/heads/fix"] .side-pr .ci-pass').count()) === 1, 'my branch on my fork shows its pull request');

  // The pull request view: description as text, checks with links.
  await item(7).click();
  await page.waitForSelector('.pr-view');
  check((await page.locator('.pr-view .pr-title').textContent()) === 'Add a login form' && (await page.locator('.pr-view .pr-number-chip').textContent()) === '#7', 'number and title');
  check((await page.locator('.pr-description').textContent()).includes('<img src=x onerror="window.__prXss=1"> stays text.'), 'description shown as text');
  check(!(await page.evaluate(() => window.__prXss)), 'markup in the description never runs');
  check((await page.locator('.pr-meta .chip:text-is("Approved")').count()) === 1, 'review state');
  check((await page.locator('.pr-check').count()) === 2 && (await page.locator('.pr-checks h3').textContent()).includes('1 failed, 1 passed'), 'checks listed');
  await page.click('.pr-check:has-text("CI / test") button');
  await page.click('.pr-view button:has-text("Open on GitHub")');
  check(
    JSON.stringify(await page.evaluate(() => window.__opened)) ===
      JSON.stringify(['https://github.com/acme/widgets/actions/runs/test', 'https://github.com/acme/widgets/pull/7']),
    'links open in the browser',
  );
  await page.click('.pr-view button:has-text("Show in graph")');
  check((await page.locator('.pr-view').count()) === 0, 'show in graph closes the view');

  // Check out the branch; the toolbar then shows its pull request and checks.
  await item(7).click();
  await page.click('.pr-view button:has-text("Check out branch")');
  await idle(page);
  check(git(work, 'branch', '--show-current').trim() === 'feature/login', 'pull request branch checked out');
  check((await page.locator('.toolbar .pr-chip.ci-fail:has-text("#7")').count()) === 1, 'toolbar shows the pull request with its checks');

  // A fork's pull request can't be checked out from here.
  await item(9).click({ button: 'right' });
  check(await page.locator('.menu-item:text-is("Check out branch")').isDisabled(), "a fork that isn't a remote here can't be checked out");
  await page.keyboard.press('Escape');
  await item(10).click({ button: 'right' });
  check(!(await page.locator('.menu-item:text-is("Check out branch")').isDisabled()), 'one on a remote here can');
  await page.keyboard.press('Escape');

  // Create a pull request for a new, unpushed branch: pushed first.
  git(work, 'checkout', '-q', '-b', 'e2e/pr', 'main');
  fs.writeFileSync(`${work}/pr.txt`, 'pull me\n');
  git(work, 'add', 'pr.txt');
  git(work, 'commit', '-q', '-m', 'Add the pull-me file');
  await refresh(page);
  // A slow GitHub: the list read after the push must not hide the new one.
  fs.writeFileSync(ghState, JSON.stringify({ ...JSON.parse(fs.readFileSync(ghState, 'utf8')), delay: 1500 }));
  await page.click('.sidebar button[aria-label="Create pull request for the current branch"]');
  check((await page.locator('.dialog h2').textContent()) === 'Pull request for e2e/pr', 'create dialog');
  check((await page.locator('.dialog input[type=text]').first().inputValue()) === 'Add the pull-me file', 'title from the latest commit');
  await page.fill('.dialog textarea', '-starts with a dash\nand has lines');
  await page.locator('.dialog label.check:has-text("draft") input').check();
  check((await page.locator('.dialog button[type=submit]').textContent()) === 'Push and open pull request', 'says it will push');
  await page.click('.dialog button[type=submit]');
  // Two remotes: publishing asks which one (origin by default).
  await page.waitForSelector('.dialog h2:text-is("Publish e2e/pr")');
  check((await page.locator('.dialog select').inputValue()) === 'origin', 'publishes to origin by default');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.pr-view .pr-number-chip:text-is("#100")');
  await idle(page);
  check((await page.locator('.pr-view .pr-title').textContent()) === 'Add the pull-me file', 'the new pull request is shown, not "no longer open"');
  const state = JSON.parse(fs.readFileSync(ghState, 'utf8'));
  const created = state.created?.[0] ?? {};
  check(git(origin, 'rev-parse', 'e2e/pr').trim() === git(work, 'rev-parse', 'HEAD').trim(), 'branch pushed before the pull request');
  check(
    created.repo === 'acme/widgets' && created.head === 'e2e/pr' && created.base === 'main' && created.draft === true,
    'gh asked to open it against the base branch',
    created,
  );
  check(created.title === 'Add the pull-me file' && created.body === '-starts with a dash\nand has lines', 'title and description passed as values', created);
  check((await page.locator('.toolbar .pr-chip:has-text("#100")').count()) === 1, 'the new pull request is the branch’s');
  check(await page.locator('.toast:has-text("Opened pull request #100")').count() === 1, 'toast');

  // When gh can't answer, the section says why.
  fs.writeFileSync(ghState, JSON.stringify({ fail: 'To get started with GitHub CLI, please run:  gh auth login' }));
  await page.click('.sidebar button[aria-label="Refresh pull requests"]');
  await page.waitForSelector('.sidebar .side-error');
  check((await page.locator('.sidebar .side-error').textContent()).includes('gh auth login'), 'login hint when gh is not logged in');
}
