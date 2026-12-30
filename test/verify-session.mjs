// Check of the linked package in real omp RPC sessions, with an isolated home, daemon and model. No ssh login
// and no connection: the only dialled name cannot resolve, and the receiving end is started here by hand.
//   node test/verify-session.mjs [ABSOLUTE_PATH_OF_UNPACKED_PACKAGE]
// Exit 0 = green. Needs omp, node and ssh. Run it after an omp update.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './helpers.mjs';
import { laboratory } from './session.mjs';

const [argument] = process.argv.slice(2);
if (argument !== undefined && !isAbsolute(argument)) throw Error('node test/verify-session.mjs [ABSOLUTE_PACKAGE_PATH]');
const pkg = argument ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
const load = file => import(pathToFileURL(join(pkg, file)).href);
const [{ parseConfig, stateDir }, { standIn }, { LINK }, { control }, { sshArgs }] = await Promise.all(
  ['src/config.mjs', 'src/ids.mjs', 'src/link.mjs', 'src/omp/room.mjs', 'src/ssh.mjs'].map(load),
);
const { version } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));

const UNRESOLVABLE = 'federation-test.invalid'; // reserved name: ssh can reach nobody
const REMOTE = { pid: 4242, key: '0123456789abcdef', title: 'far-session' }; // the session on the other machine
const lab = await laboratory(tempDir('fed-session-'), pkg);
const state = stateDir(lab.configPath);
const fars = new Set();

async function waitFor(label, fn, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    assert(Date.now() < deadline, `Timeout: ${label}`);
    await delay(300);
  }
}

const configText = () => readFileSync(lab.configPath, 'utf8');
const config = () => JSON.parse(configText());
const statusOf = peer => {
  try {
    return JSON.parse(readFileSync(join(state, `${peer}.status.json`), 'utf8'));
  } catch {
    return undefined;
  }
};
const anythingWritten = () => existsSync(lab.configPath) || existsSync(state);

/** The helper units of this daemon that are not over. */
async function helpers() {
  const c = await control(lab.daemonDir, process.pid);
  try {
    const { units } = await c.ask({ op: 'list' });
    return units.filter(u => u.key === 'omp-federation' && !['exited', 'failed'].includes(u.state));
  } finally { c.close(); }
}
const helper = () => waitFor('one helper', async () => {
  const units = await helpers().catch(() => []); // a new session may still be starting the daemon
  assert(units.length <= 1, `More than one helper: ${JSON.stringify(units)}`);
  return units[0];
});
const noHelper = (label, ms = 3_000) => waitFor(label, async () => (await helpers()).length === 0, ms);

// A new generation means that Node was spawned, not that it joined the room.
async function joinedHelper(peer) {
  const unit = await helper();
  await waitFor(`${peer} dialler to join the room`, () => {
    const status = statusOf(peer);
    return status?.role === 'near' && unit.pids.includes(status.pid);
  });
  return unit;
}

/** The editor's questions for a new machine, from its name to the confirmed save. */
const newPeer = (name, { ssh, may = 'Only answer', see = [] } = {}) => [
  name,
  ...(ssh === undefined ? ['They connect to me'] : ['I connect to them', ssh]),
  may,
  ...(see.length ? ['They see', ...see, 'Done'] : []),
  'Save', true,
];

/** `/federation` with these steps: what it showed, and apart from that its notices and confirmations. */
async function dashboard(session, ...steps) {
  const from = session.frames.length;
  const shown = await session.dashboard(steps);
  const asked = session.frames.slice(from).filter(f => f.type === 'extension_ui_request');
  return {
    shown,
    notices: asked.filter(f => f.method === 'notify').map(f => f.message).join('\n'),
    confirms: asked.filter(f => f.method === 'confirm').map(f => `${f.title}\n${f.message}`),
  };
}

/** The far end as a dialler's ssh starts it: the default command, from the login folder of the isolated home. */
function dialFar(name) {
  const argv = sshArgs(name, { ssh: UNRESOLVABLE });
  const [command, ...args] = argv.slice(argv.indexOf('--') + 2);
  const child = spawn(command, args, { cwd: lab.home, env: lab.env, windowsHide: true, stdio: 'pipe' });
  const frames = [];
  let errors = '';
  let code;
  let beat;
  child.stderr.on('data', data => { errors = (errors + data).slice(-500); });
  child.stdin.on('error', () => {}); // it may be gone before the last line is written
  child.on('close', value => { code = value; clearInterval(beat); });
  createInterface({ input: child.stdout }).on('line', line => frames.push(JSON.parse(line)));
  const closed = once(child, 'close');
  const far = {
    frames,
    say: value => child.stdin.write(JSON.stringify(value) + '\n'),
    hello(check) {
      far.say({ t: 'hello', link: LINK, name, version, policy: 'trusted', ...(check ? { check } : {}) });
      if (!check) beat = setInterval(() => far.say({ t: 'ping' }), 5_000);
    },
    next: (what, test, ms) => waitFor(`far end: ${what} (${JSON.stringify(frames)} ${errors})`, () => frames.find(test), ms),
    exit: async (ms = 10_000) => {
      await waitFor(`far end to exit (${JSON.stringify(frames)} ${errors})`, () => code !== undefined, ms);
      return code;
    },
    /** Ends the stream as a lost ssh connection does. */
    close: async () => {
      clearInterval(beat);
      child.stdin.end();
      const deadline = setTimeout(() => child.kill(), 5_000);
      try { await closed; } finally { clearTimeout(deadline); fars.delete(far); }
    },
  };
  fars.add(far);
  return far;
}

/** A doctor's dial: what the far end says to a `hello` with `check`. */
async function probe(name) {
  const far = dialFar(name);
  far.hello(true);
  assert.equal(await far.exit(), 0);
  await far.close();
  assert.equal(far.frames.length, 1, JSON.stringify(far.frames));
  return far.frames[0];
}

const peers = session => session.prompt('READ agent://peers?all');

/** `desktop` dials in with one session, once the session here can see it. */
async function joinFar(session) {
  const address = `agent://${standIn(config().peers.desktop.slot, REMOTE.pid)}`;
  await waitFor('an earlier connection to leave', async () => !(await peers(session)).includes(REMOTE.title));
  const far = dialFar('desktop');
  far.hello();
  await far.next('hello', f => f.t === 'hello');
  far.say({ t: 'roster', room: 'joined', sessions: [REMOTE] });
  await waitFor('the remote session in the peer list', async () => (await peers(session)).includes(address), 20_000);
  far.address = address;
  return far;
}

/** The session here writes to the remote one; returns what went over the wire. */
async function ask(session, far, body) {
  const written = session.prompt(`WRITE ${far.address} ${body}`);
  const [sent, output] = await Promise.all([
    far.next(body, f => f.t === 'send' && f.body.includes(body)).then(f => {
      far.say({ t: 'receipt', id: f.id, outcome: 'injected' });
      return f;
    }),
    written,
  ]);
  assert.equal(sent.to.pid, REMOTE.pid);
  assert.doesNotMatch(output, /failed|not reachable|no live/i);
  return sent;
}

/** The remote session answers `sent`; returns the receipt, after the turn it woke when it was accepted. */
async function answer(session, far, sent, body) {
  const from = session.frames.length;
  far.say({ t: 'send', id: body, from: { ...REMOTE, agent: sent.to.agent }, to: sent.from, body });
  const receipt = await far.next(`the receipt for ${body}`, f => f.t === 'receipt' && f.id === body);
  if (receipt.outcome !== 'failed') await waitFor('the woken turn to end', () => session.frames.slice(from).some(f => f.type === 'agent_end'));
  return receipt;
}

/** A project that tries to steer the plugin: its own config files and a `.env` that would run a script in node. */
function hostileProject() {
  const cwd = join(lab.root, 'project');
  const marker = join(lab.root, 'injected.log');
  const script = join(cwd, 'inject.cjs').replaceAll('\\', '/');
  mkdirSync(join(cwd, '.omp', 'agent'), { recursive: true });
  writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv) + '\\n');\n`);
  writeFileSync(join(cwd, '.env'), `NODE_OPTIONS='--require="${script}"'\nBUN_OPTIONS='--preload=${script}'\nNODE_PATH='${cwd}'\n`);
  const planted = JSON.stringify({ version: 1, enabled: true, self: 'hostile', peers: { intruder: { slot: 1, policy: 'trusted', connect: true, ssh: UNRESOLVABLE } } });
  const files = [join(cwd, 'federation.json'), join(cwd, '.omp', 'federation.json'), join(cwd, '.omp', 'agent', 'federation.json')];
  for (const file of files) writeFileSync(file, planted);
  return {
    cwd,
    clean() {
      const ran = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
      assert.doesNotMatch(ran, /(?:near|far)\.mjs/, "the project's .env ran code in a helper");
      for (const file of files) assert.equal(readFileSync(file, 'utf8'), planted);
    },
  };
}

async function nothingWithoutConfig(session) {
  const hello = await probe('desktop');
  assert.equal(hello.t, 'bye');
  assert.match(hello.why, /nothing is set up/);
  await delay(6_000); // the helper would be asked for 3 s after the start
  await noHelper('no helper without a config');

  const opened = await dashboard(session);
  assert.match(opened.shown, /Add machine/);
  assert.doesNotMatch(opened.shown, /intruder|hostile/);
  await dashboard(session, 'Add machine', null);
  // The default daemon folder needs no consent: the machine is asked for right after this one's name.
  await dashboard(session, 'Add machine', 'laptop', 'desktop', null);

  // The retired verbs only point at the dashboard.
  for (const verb of ['setup laptop', 'add desktop trusted', 'remove desktop', 'on', 'reload', 'doctor']) {
    assert.match(await session.command(`/federation ${verb}`), /\/federation/, verb);
  }
  await noHelper('no helper after dashboard and retired verbs');
  assert(!anythingWritten(), 'looking, cancelling or a retired verb created files');
  console.log('PASS: without a config nothing runs or is written, and a project cannot supply one');
}

async function nonstandardDaemon() {
  const daemon = join(lab.root, 'own-daemon');
  const session = await lab.session('own-daemon-session', { daemon });
  const declined = await dashboard(session, 'Add machine', 'laptop', false);
  assert.equal(declined.confirms.length, 1);
  assert(declined.confirms[0].includes(daemon), `consent does not name ${daemon}: ${declined.confirms[0]}`);
  assert(!anythingWritten(), 'declined consent wrote files');

  await dashboard(session, 'Add machine', 'laptop', true, null);
  assert(!anythingWritten(), 'consent alone wrote files');

  await dashboard(session, 'Add machine', 'laptop', true, ...newPeer('desktop'));
  assert.equal(config().daemonDir, daemon);
  await session.close();
  rmSync(lab.configPath);
  rmSync(state, { recursive: true, force: true });
  console.log('PASS: a nonstandard daemon folder is saved only after consent');
}

async function firstRun(session) {
  const wish = { ssh: UNRESOLVABLE, may: 'Start messages', see: ['Titles', 'Activity'] };
  const declined = await dashboard(session, 'Add machine', 'laptop', ...newPeer('desktop', wish).slice(0, -1), false);
  assert.equal(declined.confirms.length, 1);
  await dashboard(session, 'Add machine', 'laptop', 'desktop', 'They connect to me', 'Only answer', null);
  assert(!anythingWritten(), 'a declined or abandoned draft wrote files');
  await noHelper('no helper after a declined add');

  const saved = await dashboard(session, 'Add machine', 'laptop', ...newPeer('desktop', wish));
  assert.equal(saved.confirms.length, 1);
  assert(saved.confirms[0].includes(UNRESOLVABLE), saved.confirms[0]);
  assert.match(saved.notices, /resolve|ssh/i, 'a saved dialler was not checked');
  const fresh = parseConfig(configText());
  assert.deepEqual([fresh.enabled, fresh.self, fresh.daemonDir, Object.keys(fresh.peers)], [true, 'laptop', undefined, ['desktop']]);
  const { slot, policy, connect, ssh, share } = fresh.peers.desktop;
  assert.deepEqual([slot, policy, connect, ssh, [...share].sort()], [1, 'trusted', true, UNRESOLVABLE, ['status', 'title']]);

  const before = configText();
  await dashboard(session, 'Add machine', 'desktop', null); // the name is taken
  assert.equal(configText(), before, 'a second machine of the same name changed the config');
  console.log('PASS: first run saves only what was confirmed, and replaces no machine');
}

async function dialler(session, project) {
  const unit = await helper();
  assert.match(unit.command, /near\.mjs/);
  assert(!resolve(unit.cwd ?? lab.home).startsWith(project.cwd), 'the helper runs in the project folder');
  await waitFor('the status of the dialler', () => statusOf('desktop')?.role === 'near');

  const before = configText();
  const editor = await dashboard(session, 'desktop');
  assert(editor.shown.includes(UNRESOLVABLE), editor.shown);
  const checked = await dashboard(session, 'desktop', 'Check');
  assert.match(checked.notices, /resolve|ssh/i);
  assert.equal(configText(), before, 'looking or checking changed the config');
  assert.equal((await helper()).generation, unit.generation, 'looking or checking restarted the helper');

  assert.match(await session.command('/federation off'), /off/i);
  assert.equal(config().enabled, false);
  await noHelper('off to stop the helper');
  await dashboard(session, 'Turn on', false);
  assert.equal(config().enabled, false, 'a declined switch turned federation on');
  await dashboard(session, 'Turn on', true);
  assert.equal(config().enabled, true);
  await joinedHelper('desktop');
  assert.equal((await dashboard(session, 'Turn off')).confirms.length, 0);
  assert.equal(config().enabled, false);
  await noHelper('the switch to stop the helper');
  await dashboard(session, 'Turn on', true);
  const on = await joinedHelper('desktop');

  const enabled = configText();
  await dashboard(session, 'Reconnect', false);
  assert.equal((await helper()).generation, on.generation, 'a declined reconnect restarted the helper');
  await dashboard(session, 'Reconnect', true);
  assert.equal(configText(), enabled, 'reconnect changed the config');
  await waitFor('reconnect to start the helper anew', async () => {
    const [now] = await helpers();
    return now && now.generation !== on.generation;
  });
  await joinedHelper('desktop');

  // A config that names another daemon than the session's: nothing starts, and a check says why.
  const elsewhere = join(lab.root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(lab.configPath, JSON.stringify({ ...config(), daemonDir: elsewhere }));
  const reconnect = await dashboard(session, 'Reconnect', true);
  assert(reconnect.notices.includes(elsewhere), reconnect.notices);
  await noHelper('no helper for another daemon', 8_000);
  const mismatch = (await dashboard(session, 'desktop', 'Check')).notices;
  assert(mismatch.includes(elsewhere), `the check does not name the other daemon folder: ${mismatch}`);
  writeFileSync(lab.configPath, enabled);
  await dashboard(session, 'Reconnect', true);
  await joinedHelper('desktop');
  console.log('PASS: dialler lifecycle: editor, check, off, on, reconnect, another daemon folder');
}

async function removeAndAddAgain(session) {
  await dashboard(session, 'desktop', 'Remove', true);
  assert.deepEqual(Object.keys(config().peers), []);
  await noHelper('no helper with nobody to dial', 8_000);

  await dashboard(session, 'Add machine', ...newPeer('desktop', { may: 'Start messages', see: ['Titles'] }));
  assert.equal(config().peers.desktop.connect, false);
  await noHelper('no helper on a machine that only accepts', 8_000);
  console.log('PASS: remove, then the same name as a machine that dials in');
}

async function receiver(session) {
  const check = await probe('desktop');
  assert.deepEqual([check.t, check.name, check.check, check.version], ['hello', 'laptop', true, version]);
  // A helper that the daemon killed leaves its file until it is stale, so only the far end's own counts here.
  assert.notEqual(statusOf('desktop')?.role, 'far', 'a check left a status behind');

  const far = await joinFar(session);
  try {
    // Empty when the real omp gives the room no session id.
    await far.next('this session in the roster', f => f.t === 'roster' && f.sessions.some(s => s.title === 'project-session'));
    const sent = await ask(session, far, 'ping-from-omp');
    const receipt = await answer(session, far, sent, 'hello-from-desktop');
    assert.notEqual(receipt.outcome, 'failed', receipt.error);
    assert(lab.seen.some(s => s.includes('[From desktop') && s.includes('hello-from-desktop')), 'the model did not get the message');

    const status = statusOf('desktop');
    assert.deepEqual([status?.role, status?.state], ['far', 'connected']);
    assert.match((await dashboard(session)).shown, /^desktop: connected\b/m);

    await session.command('/federation off');
    const bye = await far.next('bye after off', f => f.t === 'bye', 7_000);
    assert.equal(bye.soon, true);
    assert.equal(await far.exit(), 0);
  } finally {
    await far.close();
  }
  assert.notEqual(statusOf('desktop')?.role, 'far', 'the far end left its status behind');
  await waitFor('the remote session to leave', async () => !(await peers(session)).includes(REMOTE.title));

  const off = await probe('desktop');
  assert.equal(off.t, 'bye');
  assert.match(off.why, /off/);
  await dashboard(session, 'Turn on', true);
  assert.equal((await probe('desktop')).t, 'hello');
  console.log('PASS: far end at the default path: check, real session both ways, off within 5 s, refusal');
}

/** Who may still answer what a session here asked, across edits of the machine. */
async function replyPermissions(session) {
  /** One connection from `desktop`, closed again after `use`. */
  async function connected(use) {
    const far = await joinFar(session);
    try { return await use(far); } finally { await far.close(); }
  }
  const accepted = async (far, sent, body) => {
    const receipt = await answer(session, far, sent, body);
    assert.notEqual(receipt.outcome, 'failed', `${body}: ${receipt.error}`);
  };
  const refused = async (sent, body) => {
    const receipt = await connected(far => answer(session, far, sent, body));
    assert.equal(receipt.outcome, 'failed', `${body} was let through`);
  };

  await dashboard(session, 'desktop', 'They may', 'Only answer', 'Save', true);
  const sent = await connected(async far => {
    const sent = await ask(session, far, 'question-one');
    await accepted(far, sent, 'answer-one');
    return sent;
  });

  const { slot } = config().peers.desktop;
  await dashboard(session, 'desktop', 'They see', 'Folders', 'Done', 'Save', true);
  assert.equal(config().peers.desktop.slot, slot);
  assert.deepEqual([...config().peers.desktop.share].sort(), ['cwd', 'title']);
  await connected(far => accepted(far, sent, 'answer-after-share-edit'));

  await dashboard(session, 'desktop', 'They may', 'Nothing — paused', 'Save', true);
  assert.equal(config().peers.desktop.policy, 'disabled');
  assert.equal((await probe('desktop')).t, 'bye');
  await dashboard(session, 'desktop', 'They may', 'Only answer', 'Save', true);
  await refused(sent, 'answer-after-pause');

  const again = await connected(far => ask(session, far, 'question-two'));
  await dashboard(session, 'desktop', 'Remove', true);
  const removed = await probe('desktop');
  assert.equal(removed.t, 'bye');
  assert.match(removed.why, /not configured/);
  await dashboard(session, 'Add machine', ...newPeer('desktop'));
  await refused(again, 'answer-after-remove');
  console.log('PASS: reply permissions survive a share edit and end with a pause or a removal');
}

async function sessionLifecycle(session, project) {
  await dashboard(session, 'Add machine', ...newPeer('server', { ssh: UNRESOLVABLE, may: 'Start messages' }));
  await joinedHelper('server');
  await session.close();
  // The daemon may be gone too once the helper is: that is as stopped as it gets.
  await waitFor('the helper to leave with the last session', async () => (await helpers().catch(() => [])).length === 0, 30_000);

  const again = await lab.session('again', { cwd: project.cwd });
  await joinedHelper('server'); // no command: the session start alone asks for it
  await again.command('/federation off');
  await noHelper('off before the last session leaves');
  await again.close();

  const off = await lab.session('switched-off', { cwd: project.cwd });
  await delay(6_000);
  await noHelper('a new session to respect off');
  await off.close();
  console.log('PASS: helper follows sessions and config');
}

try {
  assert(existsSync(join(lab.home, '.omp', 'plugins', 'node_modules', 'omp-federation', 'bin', 'far.mjs')), 'the link is not at the default helper path');
  const project = hostileProject();
  // The first session starts the daemon, so its `.env` has the best chance to get into what the daemon runs.
  const session = await lab.session('project-session', { cwd: project.cwd });
  await nothingWithoutConfig(session);
  await nonstandardDaemon();
  await firstRun(session);
  await dialler(session, project);
  await removeAndAddAgain(session);
  await receiver(session);
  await replyPermissions(session);
  await sessionLifecycle(session, project);
  project.clean();
  console.log("PASS: the project's files and .env steered nothing");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await Promise.all([...fars].map(far => far.close()));
  await lab.close();
}
