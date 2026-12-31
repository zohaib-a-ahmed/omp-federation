// Opt-in. The accepting host must run POSIX sh and have the same checkout
// and unpacked release. Neither side uses the user's omp rooms or home.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { laboratory } from './session.mjs';
import { standIn } from '../src/ids.mjs';
import { control } from '../src/omp/room.mjs';

const args = process.argv.slice(2);
const receiver = args[0] === '--accept';
const [alias, localPackage, checkout, remotePackage] = args;
const safePath = /^\/[a-zA-Z0-9_./-]+$/;
if (!receiver && (!/^[a-zA-Z0-9_][\w.@-]*$/.test(alias ?? '') || !safePath.test(checkout) || !safePath.test(remotePackage))) {
  throw Error('node test/trial-ssh.mjs SSH_ALIAS LOCAL_PACKAGE ABS_REMOTE_REPO ABS_REMOTE_PACKAGE');
}
const pkg = resolve(localPackage);
const root = mkdtempSync(join(pkg, '..', 'trial-'));
let lab;
async function shutdown() {
  const active = lab;
  lab = undefined;
  await active?.close();
}
const unit = { kind: 'proc', scope: { kind: 'global' }, key: 'omp-federation' };
async function waitFor(label, fn, ms = 20000) {
  const deadline = Date.now() + ms;
  do {
    if (await fn()) return;
    await delay(400);
  } while (Date.now() < deadline);
  throw Error(`Timeout: ${label}`);
}
function configure(self, name, peer) {
  assert(isAbsolute(lab.daemonDir) && lab.daemonDir.startsWith(root));
  writeFileSync(lab.configPath, JSON.stringify({ version: 1, enabled: true, daemonDir: lab.daemonDir, self, peers: { [name]: peer } }));
}
const list = session => session.prompt('READ agent://peers?all');
const write = (session, id, text) => session.prompt(`WRITE agent://${id} ${text}`);
const mentioned = (frames, text) => frames.some(f => f.type === 'message_end' && JSON.stringify(f).includes(text));
const tell = value => process.stdout.write(JSON.stringify(value) + '\n');

async function accept() {
  const helper = join(root, 'accept.mjs');
  // The test controller may drop this one SSH stream, never an unrelated process.
  writeFileSync(helper, `import { watch } from 'node:fs';
watch(${JSON.stringify(root)}, (_, file) => {
  if (file === 'drop-' + process.pid) process.exit(0);
});
process.argv.push('--config', ${JSON.stringify(lab.configPath)});
await import(${JSON.stringify(pathToFileURL(join(pkg, 'bin/far.mjs')).href)});
`);
  // The SSH login has a different home. Explicitly approve an isolated room;
  // never allow the test receiver to fall back to the login user's daemon.
  const daemon = join(root, 'receiver-room');
  const primary = await lab.session('remote-primary', { daemon });
  await primary.dashboard(['Add machine', true, 'This machine', 'server', 'Peer name', 'laptop', 'They may',
    'Titles', 'Activity', 'Save', true]);
  const saved = JSON.parse(readFileSync(lab.configPath, 'utf8'));
  assert.equal(saved.daemonDir, daemon);
  assert.equal(saved.peers.laptop.connect, false);
  assert.deepEqual(saved.peers.laptop.share, ['title', 'status']);
  const other = await lab.session('remote-other', { daemon });
  tell({ helper, primary: primary.pid, other: other.pid, slot: saved.peers.laptop.slot });
  /** The pid of the process that serves the connection there is now; a new connection has another one. */
  const far = () => {
    try {
      const status = JSON.parse(readFileSync(join(lab.agentDir, 'federation.state', 'laptop.status.json'), 'utf8'));
      return status.role === 'far' ? status.pid : null;
    } catch {
      return null;
    }
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const { op, id, text } = JSON.parse(line);
    switch (op) {
      case 'list': tell(await list(primary)); break;
      case 'received': await waitFor(text, () => mentioned(primary.frames, text)); tell(true); break;
      case 'write': tell(await write(primary, id, text)); break;
      case 'other': tell(await write(other, id, text)); break;
      case 'off': tell(await primary.command('/federation off')); break;
      case 'enable': tell(await primary.dashboard(['Turn on', true])); break;
      case 'far': tell(far()); break;
      case 'disconnect': {
        const pid = far();
        assert(Number.isInteger(pid) && pid > 1);
        writeFileSync(join(root, `drop-${pid}`), '');
        tell(true);
        break;
      }
      default: throw Error('Unknown test operation');
    }
  }
}

/** The generation of the dialler's one running helper. */
async function generation() {
  const c = await control(lab.daemonDir, process.pid);
  try {
    const { units } = await c.ask({ op: 'list' });
    const running = units.filter(u => u.key === unit.key && u.state === 'running');
    assert.equal(running.length, 1);
    return running[0].generation;
  } finally { c.close(); }
}

async function exercise(request, info) {
  // Preconfigure a non-default helper to keep SSH out of the receiver's real home.
  // Simulate Node missing from that login's PATH and fix it in the dashboard.
  configure('laptop', 'server', { slot: 7, policy: 'reply-only', connect: true, ssh: alias, node: 'missing-node-for-omp-trial', helper: info.helper, replies: { hours: 1, perRequest: 2, perHour: 5 } });
  const a = await lab.session('private-one'), b = await lab.session('private-two');
  const repair = await a.dashboard(['server', 'Check', 'Node path', '-', 'Save', true]);
  assert.match(repair, /not found|not available|not on|not installed|command not found|missing/i);
  const saved = JSON.parse(readFileSync(lab.configPath, 'utf8')).peers.server;
  assert.equal(saved.node, undefined);
  assert.equal(saved.helper, info.helper);
  assert.equal(saved.replies.perRequest, 2);
  console.log('PASS: dashboard receiver setup and dialler Node repair preserve advanced settings');
  const there = standIn(7, info.primary), here = standIn(info.slot, a.pid);
  const roster = async () => (await list(a)).includes(`agent://${there}`);
  try { await waitFor('server roster', roster, 30000); }
  catch (error) { console.error(await a.dashboard([])); throw error; }
  const diagnostic = await a.dashboard(['server', 'Check']);
  assert.match(diagnostic, /server: ok /, diagnostic);
  assert(await roster(), 'a doctor check must not replace the live link');
  console.log('PASS: doctor completed a second, non-joining SSH handshake');
  const remoteList = await request('list');
  assert(!remoteList.includes(`agent://${here}`));
  assert((await list(a)).includes('remote-primary'));
  const notFound = await a.prompt(`READ agent://${there}`);
  assert.match(notFound, /cannot|no session|not available|not found|no live/i);
  console.log('PASS: asymmetric peer listing, cannot read remote transcript');
  const denied = /no live|not in|not found|only answer|cannot|no such|not delivered|not reachable|too many|wait until|no more|failed|refused/i;
  assert.match(await request('write', here, 'unsolicited'), denied);
  const send = async text => {
    const result = await write(a, there, text);
    assert.doesNotMatch(result, /failed|not reachable|no live/i);
    await request('received', 0, text);
  };
  await send('question-one');
  const shared = await request('list');
  assert(shared.includes(`agent://${here}`));
  assert(!shared.includes('private-one') && !shared.includes(`agent://${standIn(info.slot, b.pid)}`));
  assert.match(await request('other', here, 'unauthorized-sender'), denied);
  assert.match(await request('write', standIn(info.slot, b.pid), 'wrong-destination'), denied);
  const reply = async text => {
    const result = await request('write', here, text);
    await waitFor(`answer ${text} (${result})`, () => mentioned(a.frames, text));
  };
  await reply('answer-one');
  assert(lab.seen.some(r => r.last.includes('[From server') && r.last.includes('answer-one')));
  console.log('PASS: native write wakes the correct session, requester-only visibility and reply scoping');
  await request('disconnect');
  await waitFor('retire disconnected peer', async () => !await roster());
  await waitFor('reconnect', roster);
  await reply('answer-two');
  assert.match(await request('write', here, 'over-quota'), denied);
  assert(!a.frames.some(f => f.type === 'message_end' && /unauthorized-sender|unsolicited|over-quota/.test(JSON.stringify(f))));
  assert(!mentioned(b.frames, 'wrong-destination'));
  console.log('PASS: SSH reconnect preserves outstanding grant and quota');
  const before = await generation();
  const stop = await request('off');
  assert.match(stop, /off|disabled/i);
  await waitFor('receiver off', async () => !await roster());
  // The dialler was refused and now waits ten minutes: only the machine's Reconnect ends that here.
  const status = join(lab.agentDir, 'federation.state', 'server.status.json');
  await waitFor('the refusal', () => /switched off/.test(JSON.parse(readFileSync(status, 'utf8')).detail), 30000);
  await request('enable');
  // Not connected, so it does not ask: the harness fails on a confirmation that has no step.
  await a.dashboard(['server', 'Reconnect']);
  await waitFor('reloaded', roster, 35000);
  const connected = await request('far');
  await a.dashboard(['server', 'Reconnect', false]);
  assert.equal(await request('far'), connected, 'a declined reconnect replaced the connection');
  await a.dashboard(['server', 'Reconnect', true]);
  await waitFor('a new connection', async () => {
    const now = await request('far');
    return now && now !== connected && await roster();
  }, 35000);
  assert.equal(await generation(), before, 'reconnect restarted the helper');
  await a.command('/federation off');
  await waitFor('dialler off', async () => !await roster());
  await a.dashboard(['Turn on', true]);
  await waitFor('dialler on', roster);
  console.log('PASS: off at each end, enable, and a reconnect of one machine that keeps the helper');
  await generation(); // still one helper
  const logs = execFileSync('omp', ['ps', 'logs', 'omp-federation', '--lines', '10'], { cwd: root, env: lab.env, encoding: 'utf8', timeout: 10000 });
  assert.match(logs, /server connected/);
  console.log('PASS: two local sessions share one daemon helper; logs available through omp ps');
}

async function dial() {
  const ssh = spawn('ssh', ['-T', '-a', '-x', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oUpdateHostKeys=no', '-oClearAllForwardings=yes', '-oConnectTimeout=10', '--', alias, 'node', `${checkout}/test/trial-ssh.mjs`, '--accept', remotePackage], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const exited = once(ssh, 'close');
  const lines = createInterface({ input: ssh.stdout })[Symbol.asyncIterator]();
  const request = async (op, id, text) => {
    if (op) ssh.stdin.write(JSON.stringify({ op, id, text }) + '\n');
    const timeout = setTimeout(() => ssh.kill(), 90000);
    try {
      const next = await lines.next();
      if (next.done) throw Error(`Test host exited during ${op ?? 'startup'}`);
      return JSON.parse(next.value);
    } finally { clearTimeout(timeout); }
  };
  try { await exercise(request, await request()); }
  finally {
    // Retire the dialler before deleting the receiver's isolated state.
    try { await shutdown(); }
    finally {
      ssh.stdin.end();
      const deadline = setTimeout(() => ssh.kill(), 75000);
      const [code] = await exited;
      clearTimeout(deadline);
      assert.equal(code, 0, 'remote teardown');
    }
  }
}

try {
  lab = await laboratory(root, pkg);
  await (receiver ? accept() : dial());
} finally {
  try { await shutdown(); }
  finally { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); }
}
