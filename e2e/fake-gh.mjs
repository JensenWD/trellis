#!/usr/bin/env node
// Stands in for GitHub's `gh` command in browser tests: answers the
// author-picture query with a picture for every commit it is asked about.
const query = process.argv.find((a) => a.startsWith('query='))?.slice(6) ?? '';
const asked = [...query.matchAll(/c(\d+): object\(oid: "([0-9a-f]{40})"\)/g)];
const repository = Object.fromEntries(
  asked.map(([, i]) => [`c${i}`, { author: { user: { avatarUrl: `https://avatars.githubusercontent.com/u/${900 + Number(i)}?v=4` } } }]),
);
process.stdout.write(JSON.stringify({ data: { repository } }));
