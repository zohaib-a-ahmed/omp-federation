// Real omp processes and native read/write tools. The loopback provider only
// translates two test instructions; it never forwards prompts to a service.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from '../src/omp/room.mjs';

// The line the extension adds to the system prompt: the only part of a system prompt that the tests keep.
const GUIDE = /Federation: To find a session on another machine.*/g;

function provider(seen) {
  return createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { messages, system = [], tools = [], model } = JSON.parse(raw);
    const last = messages.at(-1);
    const json = JSON.stringify(last);
    // `guide`: one entry per copy of the guide. `main`: a request of the session's own model, which has its
    // tools, and not a side task of omp.
    const guide = [system].flat().map(b => typeof b === 'string' ? b : b.text).join('\n').match(GUIDE) ?? [];
    seen.push({ last: json, guide, main: tools.some(t => t.name.replace(/^_/, '') === 'write') });
    const text = typeof last.content === 'string' ? last.content : last.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    const command = !json.includes('"tool_result"') && /^(READ|WRITE) (agent:\/\/(?:peers\?all|\d+))(?: ([^\n]*))?$/m.exec(text);
    const tool = command && tools.find(t => t.name.replace(/^_/, '') === command[1].toLowerCase());
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: `msg_${seen.length}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    if (tool) {
      const input = { path: command[2], i: 'Testing federated peers' };
      if (command[1] === 'WRITE') input.content = command[3];
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${seen.length}`, name: tool.name, input: {} } });
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    res.end();
  });
}

// Omp's dialog requests; each one blocks the command until it is answered.
const DIALOGS = ['select', 'confirm', 'input', 'editor'];

/** The text a dialog or notice puts in front of the user; checklist rows carry their mark. */
function screen(frame) {
  const options = frame.options?.map((label, i) => {
    const mark = frame.selectionMarker === 'checkbox' && i < (frame.markableCount ?? frame.options.length) ? (frame.checkedIndices?.includes(i) ? '[x] ' : '[ ] ') : '';
    const about = frame.optionDetails?.[i]?.description;
    return `${mark}${label}${about ? `: ${about}` : ''}`;
  }) ?? [];
  return [frame.title, frame.message, frame.placeholder, ...options].filter(Boolean).join('\n');
}

/** What `step` answers to this dialog, or undefined when it does not fit it. */
function reply(frame, step) {
  if (frame.method === 'confirm') return typeof step === 'boolean' ? { confirmed: step } : undefined;
  if (frame.method === 'input') return typeof step === 'string' ? { value: step } : undefined;
  if (frame.method !== 'select') return undefined;
  const found = frame.options.filter(label => step instanceof RegExp ? step.test(label) : label === step || label.startsWith(`${step}  ·  `));
  return found.length === 1 ? { value: found[0] } : undefined;
}

export async function laboratory(root, packageDir) {
  if (!isAbsolute(root) || !isAbsolute(packageDir) || readdirSync(root).length) throw Error('Use a new, empty, absolute test directory and an absolute plugin path');
  const home = join(root, 'home'), agentDir = join(home, '.omp', 'agent'), daemonDir = join(home, '.omp', 'run', 'daemon');
  const tmp = join(root, 'tmp');
  for (const dir of [agentDir, daemonDir, tmp]) mkdirSync(dir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|SystemDrive|ComSpec|PATHEXT|USER|USERNAME|WINDIR|ProgramFiles|ProgramData|SSH_AUTH_SOCK|LANG)$/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp, APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local'), PI_CODING_AGENT_DIR: agentDir, OMP_DAEMON_DIR: daemonDir, OMP_DAEMON_IDLE_GRACE_MS: '3500', BUN_INSTALL_CACHE_DIR: join(tmp, 'cache') });
  writeFileSync(join(agentDir, 'config.yml'), 'collab:\n  autoStart: "off"\n  relayUrl: ""\n  webUrl: ""\n');
  execFileSync('omp', ['plugin', 'link', packageDir], { env, cwd: root, windowsHide: true, timeout: 30000, stdio: 'pipe' });
  const seen = [], server = provider(seen), children = new Set(), daemons = new Set([daemonDir]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(join(agentDir, 'models.yml'), `providers:
  fixture:
    baseUrl: http://127.0.0.1:${server.address().port}
    api: anthropic-messages
    apiKey: local-only
    models:
      - {id: claude-opus-5-6, name: Fixture, contextWindow: 200000, maxTokens: 8000, input: [text], reasoning: false}
`);
  /** `daemon` is the daemon folder of this session, for the test of a nonstandard one. */
  async function session(name, { cwd = join(root, name), daemon = daemonDir } = {}) {
    mkdirSync(cwd, { recursive: true });
    daemons.add(daemon);
    const child = spawn('omp', ['--mode', 'rpc', '--offline', '--no-context-files', '--model', 'fixture/claude-opus-5-6'], { env: { ...env, OMP_DAEMON_DIR: daemon }, cwd, windowsHide: true, stdio: 'pipe' });
    const frames = [], pending = new Set();
    let error = '', answer;
    child.stderr.on('data', data => { error = (error + data).slice(-500); });
    const say = data => child.stdin.write(JSON.stringify(data) + '\n');
    const until = (test, timeout = 20000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(null), timeout);
      function finish(frame) {
        if (frame && !test(frame)) return;
        clearTimeout(timer);
        pending.delete(finish);
        if (frame) resolve(frame);
        else reject(Error(`${name}: waiting for ${test}, exit=${child.exitCode}, ${error}`));
      }
      pending.add(finish);
    });
    const exited = once(child, 'close');
    child.on('close', () => { for (const fn of pending) fn(null); });
    const close = async () => {
      if (child.exitCode == null && !child.signalCode) child.stdin.end();
      const deadline = setTimeout(() => child.kill(), 8000);
      try { await exited; } finally { clearTimeout(deadline); children.delete(close); }
    };
    children.add(close);
    createInterface({ input: child.stdout }).on('line', line => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      frames.push(frame);
      // A dialog nobody is answering is dismissed: never consent, and never a hung command.
      if (frame.type === 'extension_ui_request' && DIALOGS.includes(frame.method)) say({ type: 'extension_ui_response', id: frame.id, ...(answer?.(frame) ?? { cancelled: true }) });
      for (const fn of pending) fn(frame);
    });
    await until(f => f.type === 'ready', 45000);
    say({ id: 'name', type: 'set_session_name', name });
    async function prompt(message) {
      const from = frames.length, id = `p${from}`;
      const done = until(f => f.id === id && (f.type === 'prompt_result' || (f.type === 'response' && (!f.success || f.data?.agentInvoked === false))), 40000);
      say({ id, type: 'prompt', message });
      const result = await done;
      if (result.success === false || result.status === 'error') throw Error(JSON.stringify(result.error));
      return frames.slice(from).filter(f => f.type === 'tool_execution_end').flatMap(f => f.result?.content?.map(c => c.text) ?? []).join('\n');
    }
    /** A command that acts without asking: returns its notice, and fails if it opened a dialog. */
    async function command(message) {
      let asked;
      answer = frame => { asked ??= frame; };
      const notice = until(f => f.type === 'extension_ui_request' && f.method === 'notify', 40000);
      try {
        const [frame] = await Promise.all([notice, prompt(message)]);
        if (asked) throw Error(`${name}: ${message} asked:\n${screen(asked)}`);
        return frame.message;
      } finally { answer = undefined; }
    }
    /**
     * Opens `/federation` and answers its dialogs with `steps`, one step per dialog, in order: a string is the
     * exact label of an option or the text of an input, a RegExp picks the one option whose label it matches,
     * a boolean answers a confirm, null presses Escape. When the steps are used up, menus are dismissed until
     * the command ends. It rejects on a step that does not fit its dialog, on a step nothing asked for, and on
     * an input or confirm without a step. Returns every title, message, option and notice that was shown.
     */
    async function dashboard(steps) {
      const left = [...steps], from = frames.length;
      let wrong;
      const shown = () => frames.slice(from).filter(f => f.type === 'extension_ui_request' && (f.method === 'notify' || DIALOGS.includes(f.method))).map(screen).join('\n\n');
      const fail = why => Error(`${name}: ${why}\n${shown()}`);
      answer = frame => {
        if (wrong) return;
        if (!left.length) {
          if (frame.method !== 'select') wrong = `no step for this ${frame.method}: ${frame.title}`;
          return;
        }
        const step = left.shift();
        if (step === null) return;
        const response = reply(frame, step);
        if (!response) wrong = `step ${String(step)} does not fit this ${frame.method}: ${frame.title}`;
        return response;
      };
      try {
        await prompt('/federation').catch(cause => { throw fail(wrong ?? cause.message); });
        // The end of the command and its last dialog may arrive in either order.
        if (left.length && !wrong) await until(() => wrong || !left.length, 5000).catch(() => {});
        if (wrong) throw fail(wrong);
        if (left.length) throw fail(`nothing asked for ${left.map(String).join(', ')}`);
        return shown();
      } finally { answer = undefined; }
    }
    return { child, pid: child.pid, frames, until, say, prompt, command, dashboard, close };
  }
  async function close() {
    try {
      await Promise.all([...children].map(fn => fn()));
      // Inspect only the test daemons. Give them an uninterrupted idle interval.
      const started = [...daemons].filter(dir => existsSync(join(dir, 'token')));
      if (started.length) {
        // Opening control repeatedly restarts omp's idle countdown. Allow
        // the bridge and its room to retire before the daemon's own grace.
        await delay(35000);
        for (const dir of started) {
          const c = await control(dir, process.pid).catch(() => null);
          if (c) {
            const { units } = await c.ask({ op: 'list' }).finally(() => c.close());
            throw Error(`Isolated daemon still up in ${dir}: ${units.map(u => `${u.key}:${u.state}`).join(', ')}`);
          }
        }
      }
    } finally { server.close(); server.closeAllConnections(); }
  }
  return { root, home, agentDir, daemonDir, configPath: join(agentDir, 'federation.json'), env, seen, session, close };
}
