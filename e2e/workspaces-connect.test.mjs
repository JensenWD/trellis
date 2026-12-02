// Connecting agents from the workspace list: the hooks Trellis writes to each
// agent's settings (in the fixture, see run.mjs), those very hook commands
// run the way the agents run them, and disconnecting and repairing.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { idle, open } from './lib.mjs';

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Notification', 'PostToolUse', 'Stop', 'SessionEnd'];

export default async function ({ page, port, work, check }) {
  const dir = path.dirname(work);
  const hotfix = path.join(dir, 'work-hotfix');
  const settings = path.join(dir, 'claude-config', 'settings.json');
  const read = () => JSON.parse(fs.readFileSync(settings, 'utf8'));
  const commands = (event) => (read().hooks?.[event] ?? []).flatMap((g) => g.hooks.map((h) => h.command));
  // Their settings before Trellis touches them.
  const theirs = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } };
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify(theirs, null, 2));
  // The crashed agent the fixture leaves in the hotfix worktree is not this test's subject.
  fs.rmSync(path.join(work, '.git/worktrees/work-hotfix/trellis-agent.json'), { force: true });

  await open(page, port, work);
  await page.click('.sidebar [data-section="worktrees"]');
  const row = page.locator('.sidebar .ws-connect');
  await row.waitFor();
  check((await row.textContent()) === 'Connect agents…', 'the list offers to connect while nothing is', await row.textContent());
  // It offers every agent Trellis knows.
  await row.click();
  const offered = await page.locator('.menu-item').allTextContents();
  check(['Claude Code', 'Codex', 'Gemini CLI', 'Copilot CLI'].every((n) => offered.some((t) => t.startsWith(`Connect ${n}…`))), 'every agent is offered', offered);
  await page.keyboard.press('Escape');
  const pick = async (label) => {
    await row.click();
    await page.click(`.menu-item:has-text("${label}")`);
  };

  // Cancelling changes nothing.
  await pick('Connect Claude Code…');
  await page.waitForSelector('.dialog h2:text-is("Connect Claude Code")');
  const text = await page.locator('.dialog').textContent();
  check(text.includes('/claude-config/settings.json and keeps') && text.includes('settings.json.trellis-backup'), 'the dialog names the file it changes and the backup', text);
  check(text.includes('first line of your latest prompt'), 'and says what the hooks record');
  await page.click('.dialog button:text-is("Cancel")');
  check(JSON.stringify(read()) === JSON.stringify(theirs), 'cancelling leaves the settings alone');

  await pick('Connect Claude Code…');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.toast:has-text("Claude Code is connected")');
  await row.waitFor({ state: 'detached' });
  const made = read();
  check(made.model === 'opus' && commands('Stop')[0] === 'true', 'what was in the settings stays', made);
  check(EVENTS.every((e) => commands(e).filter((c) => c.includes('/trellis\' hook claude-code')).length === 1), 'one Trellis hook per event', made.hooks);
  check(fs.readFileSync(`${settings}.trellis-backup`, 'utf8') === JSON.stringify(theirs, null, 2), 'the previous file is the backup');

  // The installed commands, run as Claude Code runs them: through a shell,
  // in the session's folder, with the hook's JSON on standard input.
  const fire = (event, extra = {}) => {
    const input = JSON.stringify({ session_id: 'e2e-session', cwd: hotfix, hook_event_name: event, ...extra });
    for (const command of commands(event)) {
      const out = execFileSync('/bin/sh', ['-c', command], { cwd: hotfix, input, encoding: 'utf8' });
      if (out !== '') throw new Error(`the ${event} hook printed ${JSON.stringify(out)}`);
    }
  };
  const item = page.locator(`.sidebar [data-worktree="${hotfix}"]`);
  const reload = async () => {
    await page.click('button[aria-label="Refresh workspaces"]');
    await idle(page);
  };
  fire('SessionStart', { source: 'startup' });
  await reload();
  check(
    (await item.getAttribute('data-liveness')) === 'idle' && (await item.getAttribute('data-attention')) === 'working',
    'a session that just started, with nothing asked yet, does not need you yet',
    await item.getAttribute('data-liveness'),
  );
  check((await item.locator('.ws-sub').textContent()).startsWith('claude-code'), 'it is named', await item.textContent());

  fire('UserPromptSubmit', { prompt: 'Fix the flaky upload test\nand tell me why it was flaky' });
  await reload();
  check((await item.getAttribute('data-liveness')) === 'live', 'working after a prompt', await item.getAttribute('data-liveness'));
  check((await item.locator('.ws-title').textContent()) === 'Fix the flaky upload test', 'its task is the first line of the prompt', await item.textContent());

  // Asking for a permission is waiting for you; the tool running after it is work.
  fire('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
  await reload();
  check((await item.getAttribute('data-attention')) === 'needs-you', 'a permission prompt needs you', await item.getAttribute('data-attention'));
  fire('PostToolUse', { tool_name: 'Bash' });
  await reload();
  check((await item.getAttribute('data-liveness')) === 'live', 'working again once the tool ran');

  fire('Stop');
  await reload();
  check((await item.getAttribute('data-liveness')) === 'waiting', 'waiting for input after it stops');
  check((await item.getAttribute('data-tip')).includes('Waiting for your input'), 'and the tooltip says so', await item.getAttribute('data-tip'));

  fire('SessionEnd', { reason: 'other' });
  await reload();
  check((await item.getAttribute('data-liveness')) === 'done', 'finished when the session ends', await item.getAttribute('data-liveness'));

  // Outside a repository the hook does nothing, silently.
  const input = JSON.stringify({ session_id: 'x', hook_event_name: 'SessionStart' });
  execFileSync('/bin/sh', ['-c', commands('SessionStart')[0]], { cwd: '/', input });

  // Disconnecting takes out exactly what connecting put in.
  await page.click('button[aria-label="More worktree actions"]');
  await page.click('.menu-item:text-is("Disconnect Claude Code…")');
  await page.click('.dialog button[type=submit]');
  await page.waitForSelector('.toast:has-text("Claude Code is disconnected")');
  check(JSON.stringify(read()) === JSON.stringify(theirs), 'disconnecting restores their settings', read());
  await row.waitFor();

  // Hooks written by hand from older instructions: offered as a repair, and replaced.
  const old = { ...theirs, hooks: { ...theirs.hooks, SessionEnd: [{ hooks: [{ type: 'command', command: '/old/bin/trellis session end' }] }] } };
  fs.writeFileSync(settings, JSON.stringify(old, null, 2));
  await page.click('.sidebar [data-section="worktrees"]');
  await page.click('.sidebar [data-section="worktrees"]');
  await page.waitForSelector('.sidebar .ws-connect .side-label:text-is("Reconnect Claude Code…")');
  await row.click();
  await page.waitForSelector('.dialog h2:text-is("Reconnect Claude Code")');
  check((await page.locator('.dialog').textContent()).includes('already there are replaced'), 'the dialog says the old hooks are replaced');
  await page.click('.dialog button[type=submit]');
  await row.waitFor({ state: 'detached' });
  check(EVENTS.every((e) => commands(e).filter((c) => c.includes('trellis')).length === 1) && !JSON.stringify(read()).includes('/old/bin'), 'repaired', read().hooks);

  // Settings Trellis can't read are never rewritten.
  fs.writeFileSync(settings, '{ "hooks": ');
  await page.click('.sidebar [data-section="worktrees"]');
  await page.click('.sidebar [data-section="worktrees"]');
  await page.waitForSelector('.sidebar .ws-connect .side-label:text-is("Connect agents…")');
  await pick('Connect Claude Code…');
  await page.waitForSelector('.dialog h2:has-text("Claude Code can’t be connected")');
  check((await page.locator('.dialog').textContent()).includes('not valid JSON'), 'a broken settings file is explained');
  await page.click('.dialog button[type=submit]');
  check(fs.readFileSync(settings, 'utf8') === '{ "hooks": ', 'and left as it is');
  fs.rmSync(settings);

  // The other agents: each through the menu, into its own file, in its own
  // shape, and its hooks run as it runs them (each names its event).
  const others = [
    { id: 'codex', name: 'Codex', file: path.join(dir, 'codex-home', 'hooks.json'), events: ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt', 'SessionEnd'], timeout: ['timeout', 3], wait: 'Stop' },
    { id: 'gemini-cli', name: 'Gemini CLI', file: path.join(dir, 'gemini-home', '.gemini', 'settings.json'), events: ['SessionStart', 'BeforeAgent', 'Notification', 'AfterTool', 'AfterAgent', 'SessionEnd'], timeout: ['timeout', 5000], wait: 'AfterAgent' },
    { id: 'copilot-cli', name: 'Copilot CLI', file: path.join(dir, 'copilot-home', 'hooks', 'trellis.json'), events: ['sessionStart', 'userPromptSubmitted', 'notification', 'postToolUse', 'agentStop', 'sessionEnd'], timeout: ['timeoutSec', 5], wait: 'agentStop', own: true },
  ];
  for (const a of others) {
    await page.click('button[aria-label="More worktree actions"]');
    await page.click(`.menu-item:has-text("Connect ${a.name}…")`);
    await page.waitForSelector(`.dialog h2:text-is("Connect ${a.name}")`);
    const said = await page.locator('.dialog').textContent();
    // The fixture folder, named the way the dialog names it (/var is /private/var).
    check(said.includes(path.relative(path.dirname(dir), a.file)), `${a.name}: the dialog names its file`, said);
    if (a.id === 'codex') check(said.includes('/hooks'), 'Codex: the dialog says to trust the hooks', said);
    if (a.own) check(said.includes('a file of their own'), `${a.name}: a file of Trellis's own`, said);
    await page.click('.dialog button[type=submit]');
    await page.waitForSelector(`.toast:has-text("${a.name} is connected")`);
    const made = JSON.parse(fs.readFileSync(a.file, 'utf8'));
    const hooks = (event) => (a.own ? made.hooks[event] ?? [] : (made.hooks[event] ?? []).flatMap((g) => g.hooks));
    const command = (h) => (a.own ? h.bash : h.command);
    check(!a.own || made.version === 1, `${a.name}: a versioned file`, made);
    check(
      a.events.every((e) => hooks(e).length === 1 && command(hooks(e)[0]).endsWith(`' hook ${a.id} ${e} >/dev/null 2>&1 || true`) && hooks(e)[0][a.timeout[0]] === a.timeout[1]),
      `${a.name}: one hook per event, naming it, with its timeout`,
      made,
    );
    const run = (event, extra = {}) => {
      const id = a.id === 'copilot-cli' ? { sessionId: `${a.id}-e2e` } : { session_id: `${a.id}-e2e` };
      const out = execFileSync('/bin/sh', ['-c', command(hooks(event)[0])], { cwd: hotfix, input: JSON.stringify({ ...id, cwd: hotfix, ...extra }), encoding: 'utf8' });
      if (out !== '') throw new Error(`${a.name} ${event} printed ${JSON.stringify(out)}`);
    };
    run(a.events[0], { source: 'startup' });
    run(a.events[1], { prompt: `Teach ${a.name} to land the migration` });
    await reload();
    check((await item.getAttribute('data-liveness')) === 'live', `${a.name}: working after a prompt`, await item.getAttribute('data-liveness'));
    check((await item.locator('.ws-sub').textContent()).startsWith(a.id), `${a.name}: named`, await item.textContent());
    check((await item.locator('.ws-title').textContent()) === `Teach ${a.name} to land the migration`, `${a.name}: its task`);
    run(a.wait);
    await reload();
    check((await item.getAttribute('data-attention')) === 'needs-you', `${a.name}: waiting for you once its turn ends`, await item.getAttribute('data-attention'));
    run(a.events.at(-1));
    await reload();
    check((await item.getAttribute('data-liveness')) === 'done', `${a.name}: finished when its session ends`);

    await page.click('button[aria-label="More worktree actions"]');
    await page.click(`.menu-item:has-text("Disconnect ${a.name}…")`);
    await page.click('.dialog button[type=submit]');
    await page.waitForSelector(`.toast:has-text("${a.name} is disconnected")`);
    check(a.own ? !fs.existsSync(a.file) : JSON.stringify(JSON.parse(fs.readFileSync(a.file, 'utf8'))) === '{}', `${a.name}: nothing of Trellis's is left`);
  }
}
