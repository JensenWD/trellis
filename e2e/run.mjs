// Browser tests: each test file gets a fresh fixture repository and its own
// dev server, and is driven in headless Chrome.
//
//   pnpm e2e                 # every test
//   pnpm e2e conflicts       # tests whose file name contains "conflicts"
//
// Needs Google Chrome (or set TRELLIS_CHROME to a Chromium-based browser).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { checker } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const server = path.join(root, 'target/debug/trellis-devserver');
const chrome =
  process.env.TRELLIS_CHROME ??
  {
    darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    linux: '/usr/bin/google-chrome',
    win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  }[process.platform];

const filter = process.argv[2] ?? '';
const tests = fs
  .readdirSync(here)
  .filter((f) => f.endsWith('.test.mjs') && f.includes(filter))
  .sort();

function startServer(port, fixture) {
  return new Promise((resolve, reject) => {
    const child = spawn(server, ['--port', String(port), '--fixture', fixture, '--dist', path.join(root, 'dist')], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      // GitHub lookups go to a stand-in, never to github.com.
      // Its pull requests come from a file the test writes (see fake-gh.mjs).
      // Connecting agents edits settings in the fixture, never your own.
      env: {
        ...process.env,
        TRELLIS_GH: path.join(here, 'fake-gh.mjs'),
        TRELLIS_GH_STATE: path.join(fixture, 'gh-state.json'),
        CLAUDE_CONFIG_DIR: path.join(fixture, 'claude-config'),
        CODEX_HOME: path.join(fixture, 'codex-home'),
        GEMINI_CLI_HOME: path.join(fixture, 'gemini-home'),
        COPILOT_HOME: path.join(fixture, 'copilot-home'),
        // Ghostty is driven through a stand-in (see fake-osascript.mjs).
        TRELLIS_OSASCRIPT: path.join(here, 'fake-osascript.mjs'),
        TRELLIS_OSASCRIPT_STATE: path.join(fixture, 'osascript-state.json'),
      },
    });
    let out = '';
    const onData = (d) => {
      out += d;
      const m = /\?repo=(.+)/.exec(out);
      if (m) resolve({ child, work: m[1].trim() });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => reject(new Error(`dev server exited (${code}): ${out}`)));
  });
}

let failed = 0;
let port = 5400 + Math.floor(Math.random() * 400);
const browser = await chromium.launch({ executablePath: chrome, headless: true });
for (const file of tests) {
  console.log(`\n${file}`);
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-e2e-'));
  const { child, work } = await startServer(++port, fixture);
  const ghState = path.join(fixture, 'gh-state.json');
  // Motion is off, as for someone who asked the system for less of it: the
  // tests see each change at once. motion.test.mjs turns it back on.
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, reducedMotion: 'reduce' });
  // Tests never reach the internet (author pictures, for one); a test that
  // needs a remote host stubs it with page.route.
  await context.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (route) => route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errors.push(m.text()));
  // A missing author picture is an expected 404 (Gravatar's d=404).
  const expected404 = (url) => url.endsWith('/favicon.ico') || new URL(url).hostname !== '127.0.0.1';
  page.on('response', (r) => r.status() >= 400 && !expected404(r.url()) && errors.push(`HTTP ${r.status()} ${r.url()}`));
  // A command that never reached the server. The app carries on without its
  // answer (and asks again where that matters), so this is a note, not a
  // failure: it explains a later one.
  page.on('requestfailed', (r) => r.url().endsWith('/invoke') && console.log(`  note request failed: ${r.failure()?.errorText} ${r.postData()?.slice(0, 80)}`));
  page.on('dialog', (d) => {
    errors.push(`unexpected native dialog: ${d.message()}`);
    void d.dismiss();
  });
  const { check, failures } = checker();
  try {
    const test = await import(path.join(here, file));
    await test.default({ page, port, work, check, ghState });
  } catch (e) {
    check(false, `threw: ${e.stack ?? e}`);
  }
  check(errors.length === 0, 'no page errors', errors);
  failed += failures();
  await context.close();
  child.kill();
  fs.rmSync(fixture, { recursive: true, force: true });
}
await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : `\nAll ${tests.length} browser test file(s) passed`);
process.exitCode = failed ? 1 : 0;
