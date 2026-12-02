#!/usr/bin/env node
// Stands in for macOS's `osascript` in browser tests, as Ghostty would
// answer Trellis's scripts (core/src/terminal.rs); no real terminal is
// touched. $TRELLIS_OSASCRIPT_STATE (a JSON file the test writes) holds
// `terminals` ([{ id, title, dir, pid }]), optionally `error` (what osascript
// would print, failing), and gets `calls` ([{ do: 'focus', id } or
// { do: 'newTab', dir }]) appended.
import fs from 'node:fs';

const file = process.env.TRELLIS_OSASCRIPT_STATE;
const state = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const args = process.argv.slice(2);
const source = args[args.indexOf('-e') + 1] ?? '';
const argv = args.slice(args.indexOf('--') + 1);
const record = (call) => {
  state.calls = [...(state.calls ?? []), call];
  fs.writeFileSync(file, JSON.stringify(state));
};

if (state.error) {
  process.stderr.write(`execution error: ${state.error}\n`);
  process.exit(1);
}
if (source.includes('app.terminals().map')) {
  process.stdout.write(`${state.terminals ? JSON.stringify(state.terminals) : 'null'}\n`);
} else if (source.includes('app.focus(')) {
  const found = (state.terminals ?? []).some((t) => t.id === argv[0]);
  if (found) record({ do: 'focus', id: argv[0] });
  process.stdout.write(found ? 'ok\n' : 'gone\n');
} else if (source.includes('newTab(')) {
  record({ do: 'newTab', dir: argv[0] });
  process.stdout.write('ok\n');
} else {
  process.stderr.write('fake-osascript: a script it does not know\n');
  process.exit(1);
}
