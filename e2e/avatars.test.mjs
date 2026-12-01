// Commits are drawn as their author's picture: GitHub's for noreply
// addresses, Gravatar's (by SHA-256 of the address) otherwise, initials when
// there is none. The picture servers are stubbed; nothing reaches the network.
import { createHash } from 'node:crypto';
import { idle, git, open } from './lib.mjs';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

export default async function ({ page, port, work, check }) {
  const fixtureHash = createHash('sha256').update('fixture@example.com').digest('hex');
  const requests = [];
  await page.route('https://gravatar.com/**', (route) => {
    requests.push(route.request().url());
    const known = route.request().url().includes(fixtureHash);
    return known ? route.fulfill({ status: 200, contentType: 'image/png', body: PNG }) : route.fulfill({ status: 404, body: '' });
  });
  await page.route('https://avatars.githubusercontent.com/**', (route) => {
    requests.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });

  // Two more authors: a GitHub noreply address, and one with no picture.
  const commit = (name, email, message, parent) =>
    git(work, '-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m', message).trim();
  const octo = commit('Octo Cat', '123456+octocat@users.noreply.github.com', 'From GitHub', 'main');
  const nobody = commit('No Picture', 'nobody@example.com', 'Without a picture', octo);
  git(work, 'branch', 'people', nobody);

  await open(page, port, work);
  await page.waitForSelector('.row .avatar img.loaded');
  const row = (subject) => page.locator(`.row:has(.cell.subject:text-is("${subject}"))`);

  check((await row('Tune startup performance').locator('.avatar img.loaded').count()) === 1, 'Gravatar picture drawn as the commit node');
  check(requests.some((u) => u.startsWith(`https://gravatar.com/avatar/${fixtureHash}?`) && u.includes('d=404')), 'Gravatar is asked by hash');
  check(requests.every((u) => !u.includes('@') && !u.includes('%40')), 'no address is ever sent');
  check(requests.some((u) => u.startsWith('https://avatars.githubusercontent.com/u/123456?')), 'GitHub noreply address uses its GitHub avatar');
  await page.waitForFunction(() => document.querySelector('.row[data-id] .avatar') !== null);
  const nobodyRow = row('Without a picture');
  await page.waitForTimeout(300);
  check((await nobodyRow.locator('.avatar').textContent()) === 'NP' && (await nobodyRow.locator('.avatar img').count()) === 0, 'no picture: initials');
  check((await row("Merge branch 'feature/login'").locator('.avatar').count()) === 0, 'merge commits stay small dots');
  check((await page.locator('.row.wip .avatar, .row.stash .avatar').count()) === 0, 'working tree and stash nodes unchanged');

  // Nodes are drawn a little larger than the lanes' dots.
  const box = await row('Tune startup performance').locator('.avatar').boundingBox();
  check(Math.round(box.width) === 22, 'picture is 22px', box.width);

  // On a GitHub repository, the account's GitHub picture wins (found through
  // gh by commit id; a stand-in answers here).
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  await page.reload();
  await page.waitForSelector('.row');
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.row .avatar img.loaded')].some((img) => img.src.startsWith('https://avatars.githubusercontent.com/u/9')),
  );
  const src = await row('Tune startup performance').locator('.avatar img').getAttribute('src');
  check(src?.startsWith('https://avatars.githubusercontent.com/u/9'), 'GitHub account picture used', src);
  git(work, 'remote', 'set-url', 'origin', `${work}/../origin.git`);

  // The commit panel shows the author's picture too.
  await row('From GitHub').click();
  await page.waitForSelector('.detail .author-line .avatar img.loaded');
  check(true, 'commit panel shows the picture');

  // Pictures can be turned off (remembered): commits become dots again.
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Hide author pictures")');
  check((await page.locator('.row .avatar').count()) === 0, 'pictures off');
  const before = requests.length;
  await page.reload();
  await page.waitForSelector('.row');
  await idle(page);
  check((await page.locator('.row .avatar').count()) === 0, 'still off after a reload');
  check(requests.length === before, 'nothing fetched while off');
  await page.locator('.graph-head').click({ button: 'right' });
  await page.click('.menu-item:text-is("Show author pictures")');
  await page.waitForSelector('.row .avatar img.loaded');
  check(true, 'pictures back on');
}
