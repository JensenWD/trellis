#!/usr/bin/env node
// Stands in for GitHub's `gh` command in browser tests; nothing reaches
// GitHub. It answers:
//   api graphql   the author-picture query: a picture for every commit asked about
//   pr list       the pull requests in $TRELLIS_GH_STATE (a JSON file the test writes)
//   pr create     records the call there and adds the new pull request
//   repo view     the default branch
//   pr view       a pull request's comments and reviews ($TRELLIS_GH_STATE's `conversation[number]`)
//   api repos/…/pulls/<n>/comments   its review comments (`inline[number]`)
import fs from 'node:fs';

const args = process.argv.slice(2);
const statePath = process.env.TRELLIS_GH_STATE;
const load = () => {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return {};
  }
};
const flag = (name) => {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
};

if (args[0] === 'api' && args[1] === 'graphql') {
  const query = args.find((a) => a.startsWith('query='))?.slice(6) ?? '';
  const asked = [...query.matchAll(/c(\d+): object\(oid: "([0-9a-f]{40})"\)/g)];
  const repository = Object.fromEntries(
    asked.map(([, i]) => [`c${i}`, { author: { user: { avatarUrl: `https://avatars.githubusercontent.com/u/${900 + Number(i)}?v=4` } } }]),
  );
  process.stdout.write(JSON.stringify({ data: { repository } }));
} else if (args[0] === 'pr' && args[1] === 'list') {
  const state = load();
  // A slow GitHub, to catch answers that arrive after newer requests.
  if (state.delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.delay);
  if (state.fail) {
    process.stderr.write(state.fail);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(state.prs ?? []));
} else if (args[0] === 'pr' && args[1] === 'view') {
  const state = load();
  process.stdout.write(JSON.stringify(state.conversation?.[args[2]] ?? { comments: [], reviews: [] }));
} else if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/comments/.test(args[1] ?? '')) {
  const number = args[1].split('/')[4];
  process.stdout.write(JSON.stringify(load().inline?.[number] ?? []));
} else if (args[0] === 'repo' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({ defaultBranchRef: { name: load().defaultBranch ?? 'main' } }));
} else if (args[0] === 'pr' && args[1] === 'create') {
  const state = load();
  const repo = flag('--repo');
  const number = 100 + (state.created?.length ?? 0);
  const call = {
    repo,
    base: flag('--base'),
    head: flag('--head'),
    title: flag('--title'),
    body: flag('--body'),
    draft: args.includes('--draft'),
  };
  state.created = [...(state.created ?? []), call];
  state.prs = [
    ...(state.prs ?? []),
    {
      number,
      title: call.title,
      body: call.body,
      author: { login: 'me' },
      url: `https://github.com/${repo}/pull/${number}`,
      isDraft: call.draft,
      headRefName: call.head.split(':').pop(),
      headRepositoryOwner: { login: repo.split('/')[0] },
      isCrossRepository: false,
      headRefOid: '',
      baseRefName: call.base,
      updatedAt: '2026-12-01T12:00:00Z',
      reviewDecision: '',
      statusCheckRollup: [],
    },
  ];
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write(`\nCreating pull request for ${call.head} into ${call.base} in ${repo}\n\nhttps://github.com/${repo}/pull/${number}\n`);
} else {
  process.stderr.write(`fake gh: unsupported ${args.join(' ')}`);
  process.exit(1);
}
