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
}
