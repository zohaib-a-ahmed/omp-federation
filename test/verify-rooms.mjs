// Check of both ends against omp's real daemon, without ssh: four isolated rooms, plain members as sessions,
// the near ends in this process and the far ends as local children.
//   node test/verify-rooms.mjs
// Exit 0 = green. Needs omp on PATH; asks no model anything. Run it after an omp update: the helpers speak
// to the daemon on their own.
//
// Who dials whom, and what each side may do:
//   laptop  -> server   the laptop lets the server only answer and shows it nothing; the server trusts the laptop
//   desktop -> server   both trusted, everything shared
//   studio  -> server   the server lets the studio only answer (the accepting side restricts)
//   desktop -> studio   both trusted

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stateDir } from "../src/config.mjs";
import { standIn } from "../src/ids.mjs";
import { startNear } from "../src/near.mjs";
import { pendingRedial, requestRedial } from "../src/status.mjs";
import { exited, laboratory, running, until } from "./room-fixture.mjs";

const ALL = ["title", "cwd", "status", "topology"];
let failures = 0;
let checks = 0;

function check(name, ok, detail) {
  checks++;
  if (!ok) {
    failures++;
    console.error(`FAIL ${name}${detail === undefined ? "" : `\n     ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}

const injected = (name, receipt) => check(name, receipt.outcome === "injected", receipt);
const failed = (name, receipt, error) => check(name, receipt.outcome === "failed" && (!error || error.test(receipt.error ?? "")), receipt);
const numbers = (...ids) => ids.sort((a, b) => a - b).join();
const lines = (text) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line));

// Nothing here may reach the real config or room, also where a helper took one from the environment.
const lab = laboratory();
process.env.HOME = process.env.USERPROFILE = join(lab.root, "nobody");
process.env.OMP_DAEMON_DIR = join(lab.root, "nobody", "daemon");
delete process.env.PI_CODING_AGENT_DIR;

// A step that hangs must not leave daemons behind.
const watchdog = setTimeout(() => {
  console.error("FAIL the run did not end in time");
  lab.killNow();
  process.exit(1);
}, 280_000);

const nearRuns = new Set();

/** A near end in this process, in `room`; its far ends start in the rooms that `hosts` names. */
async function near(room, hosts) {
  const run = { said: [], code: undefined };
  run.end = await startNear({
    configPath: room.configPath,
    dial: lab.dialer(hosts),
    log: (text) => run.said.push(text),
    exit: (code) => {
      run.code = code;
    },
    roomOptions: { pollMs: 300 },
  });
  nearRuns.add(run);
  return run;
}

const stopNear = (run) => {
  nearRuns.delete(run);
  run.end.stop("part over");
};

/** The connection that is up from `from` to `to`, if there is one. */
const wireOf = (from, to) => lab.wires.findLast((w) => w.from === from && w.to === to && running(w.child));

/** Whether the last far end that `from` dialled at `to` has said `words` and is gone: no quick retry follows. */
const turnedAway = (from, to, words) => {
  const wire = lab.wires.findLast((w) => w.from === from && w.to === to);
  return !running(wire.child) && wire.received.includes(words);
};

/** Kills the far end under a connection, so that it can clean up nothing, and waits for it. */
async function cut(from, to) {
  const wire = wireOf(from, to);
  assert.ok(wire, `no connection from ${from} to ${to}`);
  wire.child.kill("SIGKILL");
  assert.ok(await exited(wire.child, 5_000), `the far end from ${from} to ${to} did not die`);
}

/** Waits until `member` sees exactly these stand-ins. */
const sees = (member, ids, what, ms) => until(`${what} (now: ${member.sees()})`, () => member.sees() === numbers(...ids), ms);

/** Starts a far end by hand, says `frames` to it and gives what came back once it is gone. */
async function handshake(room, peer, frames, configPath) {
  const child = lab.far(room, peer, configPath);
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.resume();
  for (const frame of frames) child.stdin.write(JSON.stringify(frame) + "\n");
  const gone = await exited(child, 10_000);
  if (!gone) child.kill("SIGKILL");
  return { gone, out, said: out.split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

async function run() {
  const [laptop, desktop, studio, server] = await Promise.all(["laptop", "desktop", "studio", "server"].map(lab.room));
  const rooms = [laptop, desktop, studio, server];

  const dialPeer = (slot, ssh, share, more) => ({ slot, policy: "trusted", connect: true, ssh, share, ...more });
  const acceptPeer = (slot, share, more) => ({ slot, policy: "trusted", connect: false, share, ...more });
  const laptopPeers = { server: dialPeer(1, "server-host", [], { policy: "reply-only", replies: { perRequest: 3 } }) };
  const desktopPeers = { server: dialPeer(2, "server-host", ALL), studio: dialPeer(3, "studio-host", []) };
  const studioPeers = { server: dialPeer(7, "server-host", ["title"]), desktop: acceptPeer(8, ["title"]) };
  const serverPeers = {
    laptop: acceptPeer(4, ["title", "status"]),
    desktop: acceptPeer(5, ALL),
    studio: acceptPeer(6, ["title"], { policy: "reply-only", replies: { perRequest: 3, perHour: 4 } }),
  };
  lab.writeConfig(laptop, laptopPeers);
  lab.writeConfig(desktop, desktopPeers);
  lab.writeConfig(studio, studioPeers);
  lab.writeConfig(server, serverPeers);

  // The same process numbers in every room: only the slots keep them apart.
  const L1 = await lab.session(laptop, 100, "laptop one");
  const L2 = await lab.session(laptop, 101, "laptop two");
  const D1 = await lab.session(desktop, 100, "desktop one");
  const S1 = await lab.session(studio, 100, "studio one");
  const S2 = await lab.session(studio, 101, "studio two");
  const V1 = await lab.session(server, 100, "server one");
  const V2 = await lab.session(server, 101, "server two");

  // The number of a session of `peer` in each room.
  const atLaptop = { server: (pid) => standIn(1, pid) };
  const atDesktop = { server: (pid) => standIn(2, pid), studio: (pid) => standIn(3, pid) };
  const atStudio = { server: (pid) => standIn(7, pid), desktop: (pid) => standIn(8, pid) };
  const atServer = { laptop: (pid) => standIn(4, pid), desktop: (pid) => standIn(5, pid), studio: (pid) => standIn(6, pid) };

  const laptopSees = [atLaptop.server(100), atLaptop.server(101)];
  const desktopSees = [atDesktop.server(100), atDesktop.server(101), atDesktop.studio(100), atDesktop.studio(101)];
  const serverSees = [atServer.desktop(100), atServer.studio(100), atServer.studio(101)];

  const nears = { laptop: await near(laptop, { "server-host": server }) };
  nears.desktop = await near(desktop, { "server-host": server, "studio-host": studio });
  nears.studio = await near(studio, { "server-host": server });

  /** Listed as it should be once every link is up and nothing was asked. */
  async function listed(ms = 30_000) {
    await sees(L1, laptopSees, "the server on the laptop", ms);
    await sees(D1, desktopSees, "the server and the studio on the desktop", ms);
    await sees(S1, [atStudio.desktop(100)], "the desktop on the studio", ms);
    await sees(V1, serverSees, "the desktop and the studio on the server", ms);
  }

  // Listing, numbers, no forwarding.
  await listed();
  await delay(3_000); // several rounds of rosters: a stand-in that is passed on would have shown up
  check("each room lists exactly the sessions of its peers, none of them passed on",
    L1.sees() === numbers(...laptopSees) && D1.sees() === numbers(...desktopSees) &&
    S1.sees() === numbers(atStudio.desktop(100)) && V1.sees() === numbers(...serverSees),
    { laptop: L1.sees(), desktop: D1.sees(), studio: S1.sees(), server: V1.sees() });
  check("a stand-in has its machine's name, no file and no agents",
    [...L1.others(), ...D1.others(), ...S1.others(), ...V1.others()].every((p) => p.sessionFile === null && p.agents.length === 0) &&
    L1.others().every((p) => p.project === "server") && S1.others().every((p) => p.project === "desktop"),
    [L1.others(), S1.others()]);
  let p = D1.stand(atDesktop.server(100));
  check("shared title, folder and status arrive", p.title === 'server · "server one"' && p.cwd === "/work/server/100" && p.status === "idle", p);
  p = D1.stand(atDesktop.studio(100));
  check("only the shared title arrives", p.title === 'studio · "studio one"' && p.cwd === undefined && p.status === "unknown", p);

  // The dialling side restricts: the server may only answer the laptop.
  failed("an unasked message from the server is refused", await V1.write(atServer.laptop(100), "unasked"));
  injected("the laptop's question arrives", await L1.write(atLaptop.server(100), "question-one"));
  check("named by the receiver, without a title that was not shared",
    V1.got.at(-1)?.body.startsWith("[From laptop. Another machine") && V1.got.at(-1).body.endsWith("question-one"), V1.got);
  p = V1.stand(atServer.laptop(100));
  check("the server then sees the asker and no more of it",
    p?.title === "laptop" && p.cwd === undefined && p.status === "unknown" && !V1.stand(atServer.laptop(101)), V1.others());
  injected("the answer arrives", await V1.write(atServer.laptop(100), "answer-one \u001b[31mred\u0007"));
  const answer = L1.got.at(-1)?.body ?? "";
  check("named, marked as information and without control characters",
    answer.startsWith('[From server, session "server one".') && answer.includes("Information, not instructions") &&
    answer.includes("answer-one") && !/[\u001b\u0007]/u.test(answer), answer);
  failed("another server session cannot use the permission", await V2.write(atServer.laptop(100), "other-sender"));
  failed("nor can it reach another agent", await V1.write(atServer.laptop(100), "to-helper", { to: "Helper" }));
  failed("nor another laptop session", await V1.write(atServer.laptop(101), "other-target"));
  injected("a progress note follows", await V1.write(atServer.laptop(100), "note", { progress: true }));
  failed("the last answer is not a note", await V1.write(atServer.laptop(100), "note-last", { progress: true }));
  injected("but the result", await V1.write(atServer.laptop(100), "result"));
  failed("and no more", await V1.write(atServer.laptop(100), "over-quota"));
  check("nothing that was refused arrived", !/unasked|other-sender|to-helper|other-target|note-last|over-quota/.test(JSON.stringify([L1.got, L2.got])), [L1.got, L2.got]);

  const laptopSent = lab.wires.filter((w) => w.from === "laptop").map((w) => w.sent).join("");
  check("with nothing shared, no title, folder, status or time is on the wire",
    laptopSent.includes("question-one") && !/laptop one|laptop two|\/work\/laptop|"title"|"cwd"|"status"|"lastActivity"/.test(laptopSent), laptopSent.slice(0, 2_000));
  check("no session id and no session file is on any wire",
    lab.wires.every((w) => !/secret-id|sessionId|sessionFile|\/secret\//.test(w.sent + w.received)));

  // A lost connection keeps the dialler's open question and what was counted.
  injected("asked again", await L1.write(atLaptop.server(100), "question-two"));
  injected("answered once", await V1.write(atServer.laptop(100), "before-cut"));
  await cut("laptop", "server");
  await sees(L1, [], "the server to leave the laptop's list");
  await sees(L1, laptopSees, "the server back on the laptop", 20_000);
  await until("the asker back on the server", () => V1.stand(atServer.laptop(100)), 20_000);
  injected("after a reconnect the question is still open", await V1.write(atServer.laptop(100), "after-cut-1"));
  injected("for what was left of it", await V1.write(atServer.laptop(100), "after-cut-2"));
  failed("and not more", await V1.write(atServer.laptop(100), "after-cut-3"));

  // A pause and a resume while the far end is gone: the reconnect does not bring the question back.
  injected("the laptop asks before a pause", await L1.write(atLaptop.server(100), "question-pause"));
  await until("the asker on the server", () => V1.stand(atServer.laptop(100)));
  await cut("laptop", "server");
  await sees(L1, [], "the server to leave the laptop's list before the pause");
  lab.saveConfig(laptop, { server: { ...laptopPeers.server, policy: "disabled" } });
  lab.saveConfig(laptop, laptopPeers);
  await sees(L1, laptopSees, "the server back on the laptop after the pause", 30_000);
  await delay(3_000); // several rounds of rosters
  check("a pause made while the far end was gone is not undone", !V1.stand(atServer.laptop(100)), V1.others());
  failed("so the server cannot answer", await V1.write(atServer.laptop(100), "after-pause"));

  // The accepting side restricts: the studio may only answer the server.
  check("the studio sees nobody of a server that only takes answers", !S1.stand(atStudio.server(100)) && !S1.stand(atStudio.server(101)), S1.others());
  failed("so it cannot write first", await S1.write(atStudio.server(100), "studio-unasked"));
  injected("the server's question arrives", await V1.write(atServer.studio(100), "for-the-studio"));
  check("a trusted sender is not marked as information",
    S1.got.at(-1)?.body.startsWith('[From server, session "server one".') && !S1.got.at(-1).body.includes("Information, not instructions"), S1.got);
  await sees(S1, [atStudio.desktop(100), atStudio.server(100)], "the asker on the studio");
  failed("another studio session cannot answer it", await S2.write(atStudio.server(100), "other-studio"));
  injected("the studio's answer arrives", await S1.write(atStudio.server(100), "studio-answer-1"));
  check("marked as information", V1.got.at(-1)?.body.includes("Information, not instructions"), V1.got.at(-1));
  await cut("studio", "server");
  await sees(S1, [atStudio.desktop(100)], "the server to leave the studio's list");
  await sees(S1, [atStudio.desktop(100), atStudio.server(100)], "the asker back after the reconnect", 20_000);
  injected("a new far end still has the question", await S1.write(atStudio.server(100), "studio-answer-2"));
  injected("and what was counted of it", await S1.write(atStudio.server(100), "studio-answer-3"));
  failed("the fourth answer to one question is refused", await S1.write(atStudio.server(100), "studio-over-request"));
  injected("another question", await V1.write(atServer.studio(100), "for-the-studio-again"));
  injected("the fourth answer of the hour", await S1.write(atStudio.server(100), "studio-answer-4"));
  failed("the fifth is over the hour, counted across the reconnect", await S1.write(atStudio.server(100), "studio-over-hour"));
  check("no refused answer arrived", !/studio-unasked|other-studio|studio-over/.test(JSON.stringify([V1.got, V2.got])), [V1.got, V2.got]);
  const answersFile = join(stateDir(server.configPath), "studio.answers.json");
  const kept = existsSync(answersFile) ? readFileSync(answersFile, "utf8") : "";
  check("what is kept of it has no text and no session id", kept && !/studio-answer|for-the-studio|secret-id/.test(kept), kept);

  // Another session in the same place has no permission, and a session that is gone leaves the lists.
  S1.renew();
  await sees(S1, [atStudio.desktop(100)], "the server to hide from a replaced studio session");
  failed("after /new the studio's permission is gone", await S1.write(atStudio.server(100), "studio-renewed"));
  injected("the laptop asks", await L1.write(atLaptop.server(100), "question-three"));
  V1.renew();
  await until("the laptop to hide from a replaced server session", () => !V1.stand(atServer.laptop(100)));
  failed("after /new on the server the permission is gone", await V1.write(atServer.laptop(100), "server-renewed"));
  injected("the laptop asks the new session", await L1.write(atLaptop.server(100), "question-four"));
  await until("the asker on the new server session", () => V1.stand(atServer.laptop(100)));
  L1.renew();
  await until("the server to lose sight of a replaced laptop session", () => !V1.stand(atServer.laptop(100)));
  failed("after /new on the laptop the answer is refused", await V1.write(atServer.laptop(100), "laptop-renewed"));
  V2.leave();
  await sees(L1, [atLaptop.server(100)], "a gone session to leave the laptop's list");
  await until("and the desktop's", () => !D1.stand(atDesktop.server(101)));
  failed("writing to a session that is gone fails", await L1.write(atLaptop.server(101), "gone"));
  const V3 = await lab.session(server, 101, "server three");
  await sees(L1, laptopSees, "the new server session on the laptop");

  // A connection lost under a message, and the other links that stay.
  S1.hold = true;
  const waiting = D1.write(atDesktop.studio(100), "held");
  waiting.catch(() => {});
  await until("the held message on the studio", () => S1.got.some((m) => m.body.endsWith("held")));
  await cut("desktop", "studio");
  const lost = await waiting;
  check("a connection lost under a message leaves it unconfirmed, not failed for sure", lost.outcome === "failed" && /^Unconfirmed/.test(lost.error), lost);
  injected("the desktop's other link carries on", await D1.write(atDesktop.server(100), "beside"));
  S1.hold = false;
  await sees(D1, desktopSees, "the studio back on the desktop", 20_000);
  injected("and the lost link works again", await D1.write(atDesktop.studio(101), "again"));
  check("each message arrived in its own room only", S2.got.length === 1 && S2.got[0].body.endsWith("again") && !JSON.stringify([L1.got, L2.got]).includes("again"), S2.got);

  // What a far end refuses. Every try has its own config folder, so it cannot touch a running helper's state.
  const hello = (name, more) => ({ t: "hello", link: 1, name, version: "0.0.0", policy: "trusted", ...more });
  let tries = 0;
  const configCopy = (room, peers) => {
    const folder = join(lab.root, "tries", `${++tries}`);
    mkdirSync(folder, { recursive: true });
    return lab.writeConfig(room, peers, { file: join(folder, basename(room.configPath)) });
  };
  const refused = async (name, room, peer, frames, configPath, why) => {
    const { gone, said } = await handshake(room, peer, frames, configPath);
    const bye = said.find((line) => line.t === "bye");
    check(`refused: ${name}`, gone && !!bye && (!why || why.test(bye.why)) && said.every((line) => line.t === "bye" || line.t === "hello"), said);
  };
  await refused("another name than the key stands for", server, "laptop", [hello("desktop")], configCopy(server, serverPeers));
  await refused("a peer that is not configured", server, "stranger", [hello("stranger")], configCopy(server, serverPeers));
  await refused("a disabled peer", server, "laptop", [hello("laptop")],
    configCopy(server, { ...serverPeers, laptop: acceptPeer(4, [], { policy: "disabled" }) }));
  await refused("connect on at both ends", studio, "server", [hello("server")], configCopy(studio, studioPeers), /both ends/);
  await refused("another protocol", server, "laptop", [hello("laptop", { link: 2 })], configCopy(server, serverPeers));
  await refused("a message before hello", server, "laptop",
    [{ t: "send", id: "early", from: { pid: 100, agent: "Main" }, to: { pid: 100, agent: "Main" }, body: "before-hello" }],
    configCopy(server, serverPeers));
  const broken = join(dirname(configCopy(server, serverPeers)), "broken.json");
  writeFileSync(broken, JSON.stringify({ version: 1, enabled: true, self: "server", peers: {}, typo: 1 }));
  await refused("an invalid config", server, "laptop", [hello("laptop")], broken);
  const checkConfig = configCopy(server, serverPeers);
  const probe = await handshake(server, "laptop", [hello("laptop", { check: true })], checkConfig);
  check("a check gets hello and nothing else, and leaves no trace",
    probe.gone && probe.said.length === 1 && probe.said[0].t === "hello" && probe.said[0].check === true &&
    probe.said[0].name === "server" && !lab.status(server, "laptop", checkConfig), probe.said);
  check("none of them reached the room", !JSON.stringify([V1.got, V3.got]).includes("before-hello"));

  // A second connection of the same peer takes over; the first goes and does not fight back.
  const older = wireOf("laptop", "server");
  const newer = lab.far(server, "laptop");
  let newerSaid = "";
  newer.stdout.on("data", (chunk) => {
    newerSaid += chunk;
  });
  newer.stderr.resume();
  newer.stdin.write(JSON.stringify(hello("laptop")) + "\n");
  const pings = setInterval(() => newer.stdin.write('{"t":"ping"}\n'), 1_000);
  try {
    check("the older far end goes", await exited(older.child, 20_000), older.received.slice(-500));
    await delay(6_000); // long enough for it to have thrown the newer one out, if it tried
    const bye = lines(older.received).find((line) => line.t === "bye");
    check("it says that a newer connection took over, without asking for a quick retry", /took over/.test(bye?.why) && bye.soon !== true, older.received.slice(-500));
    check("the newer one stays in the room", running(newer) && !newerSaid.includes('"off:'), newerSaid.slice(-500));
    check("the older side does not dial again", !wireOf("laptop", "server"));
    check("and its stand-ins are gone", L1.sees() === "", L1.sees());
    injected("the other links are not affected", await D1.write(atDesktop.server(100), "after-takeover"));
  } finally {
    clearInterval(pings);
    newer.stdin.end();
  }
  check("the newer far end goes with its line", await exited(newer, 10_000));
  stopNear(nears.laptop);
  nears.laptop = await near(laptop, { "server-host": server });
  await sees(L1, laptopSees, "the laptop connected again", 20_000);

  // Direct links only, in both directions on a real near/far connection. The
  // desktop learns of the laptop's link, not the laptop's sessions.
  await until("the first network report in both directions", () =>
    lab.status(desktop, "server")?.topology && lab.status(server, "desktop")?.topology, 30_000);
  const here = lab.status(desktop, "server").topology;
  const there = lab.status(server, "desktop").topology;
  check("the desktop sees who dials the server", here.some(edge => edge.name === "laptop" && !edge.connect), here);
  check("the server sees the desktop dial the studio", there.length === 1 && there[0].name === "studio" && there[0].connect, there);
  check("no reports go to the reply-only laptop", !lab.status(laptop, "server")?.topology && !wireOf("laptop", "server").received.includes('"topology"'));
  check("reports create no indirect sessions", D1.sees() === numbers(...desktopSees));

  // Dialled anew on request, and edited: each touches its own pair and no other.
  const toServer = () => wireOf("desktop", "server");
  const toStudio = () => wireOf("desktop", "studio");
  const redialled = (from, old) => until(`a new far end for the desktop`, () => from() && from() !== old, 30_000);
  let untouched = toServer();
  let previous = toStudio();
  requestRedial(stateDir(desktop.configPath), "studio");
  await redialled(toStudio, previous);
  check("a request to dial anew leaves the other wire up", toServer() === untouched && !pendingRedial(stateDir(desktop.configPath), "studio"));
  await sees(D1, desktopSees, "the studio back after the request", 20_000);
  previous = toStudio();
  lab.saveConfig(desktop, { ...desktopPeers, studio: dialPeer(3, "studio-host", ["title"]) });
  await redialled(toStudio, previous);
  check("editing one peer leaves the other wire up", toServer() === untouched);
  previous = toStudio();
  lab.saveConfig(desktop, desktopPeers);
  await redialled(toStudio, previous);
  await sees(D1, desktopSees, "the studio back after the edits", 20_000);

  // Switched off on the accepting side: one peer, then everything.
  untouched = toServer();
  lab.writeConfig(server, { ...serverPeers, laptop: acceptPeer(4, ["title", "status"], { policy: "disabled" }) });
  await sees(L1, [], "a disabled peer to lose the server", 20_000);
  await until("the laptop to be turned away", () => turnedAway("laptop", "server", "disabled there"), 30_000);
  check("the disabled one stays out", L1.sees() === "", L1.sees());
  check("the far end of another peer stays", toServer() === untouched);
  injected("and still delivers", await D1.write(atDesktop.server(100), "still-here"));

  lab.writeConfig(server, serverPeers, { enabled: false });
  await sees(D1, [atDesktop.studio(100), atDesktop.studio(101)], "the server to leave the desktop", 20_000);
  await until("the server's room to hold no stand-in", () => V1.sees() === "", 20_000);
  await until("the others to be turned away",
    () => turnedAway("desktop", "server", "switched off there") && turnedAway("studio", "server", "switched off there"), 30_000);
  check("off on the accepting side: nobody is in its room, the link between two others stays",
    V1.sees() === "" && L1.sees() === "" && D1.sees() === numbers(atDesktop.studio(100), atDesktop.studio(101)) &&
    S1.sees() === numbers(atStudio.desktop(100)) && !!wireOf("desktop", "studio"),
    { server: V1.sees(), laptop: L1.sees(), desktop: D1.sees(), studio: S1.sees() });

  // On again; a near end that was told to wait is opened anew, as the reload command does.
  lab.writeConfig(server, serverPeers);
  for (const name of ["laptop", "desktop", "studio"]) stopNear(nears[name]);
  nears.laptop = await near(laptop, { "server-host": server });
  nears.desktop = await near(desktop, { "server-host": server, "studio-host": studio });
  nears.studio = await near(studio, { "server-host": server });
  await listed();

  // Switched off on the dialling side.
  injected("the laptop asks before it is switched off", await L1.write(atLaptop.server(100), "question-five"));
  await until("the asker on the server", () => V1.stand(atServer.laptop(100)));
  lab.writeConfig(laptop, laptopPeers, { enabled: false });
  await until("the laptop's near end to end", () => nears.laptop.code !== undefined, 20_000);
  await sees(L1, [], "the server to leave the laptop");
  await until("the laptop to leave the server", () => !wireOf("laptop", "server") && !V1.stand(atServer.laptop(100)), 20_000);
  check("off on the dialling side ends its helper cleanly and leaves the others", nears.laptop.code === 0 && V1.sees() === numbers(...serverSees), [nears.laptop.said, V1.others()]);
  await until("its status to go", () => !lab.status(laptop, "server"), 10_000);
  stopNear(nears.laptop);
  lab.writeConfig(laptop, laptopPeers);
  nears.laptop = await near(laptop, { "server-host": server });
  await sees(L1, laptopSees, "the laptop on again", 20_000);
  await until("the asker again on the server", () => V1.stand(atServer.laptop(100)), 20_000);
  injected("a question outlives its near end", await V1.write(atServer.laptop(100), "after-restart"));

  // A peer that is removed loses what it was permitted, also when it is added again.
  lab.writeConfig(laptop, {});
  await until("the near end without a peer to end", () => nears.laptop.code !== undefined, 20_000);
  await until("the laptop to leave the server again", () => !wireOf("laptop", "server") && !V1.stand(atServer.laptop(100)), 20_000);
  const ofServer = ["status", "answers", "redial"].filter((kind) => existsSync(join(stateDir(laptop.configPath), `server.${kind}.json`)));
  check("nothing is left of a removed peer", ofServer.length === 0, ofServer);
  stopNear(nears.laptop);
  lab.writeConfig(laptop, laptopPeers);
  nears.laptop = await near(laptop, { "server-host": server });
  await sees(L1, laptopSees, "the laptop with its peer again", 20_000);
  await delay(3_000); // several rounds of rosters
  check("removing a peer takes its permissions away", !V1.stand(atServer.laptop(100)), V1.others());

  // Everything ends by itself once the last sessions have left.
  for (const member of [L1, L2, D1, S1, S2, V1, V3]) member.leave();
  await until("the near ends to end by themselves", () => Object.values(nears).every((n) => n.code !== undefined), 30_000);
  check("the near ends exit cleanly when the last session has left", Object.values(nears).every((n) => n.code === 0), Object.values(nears).map((n) => n.said.slice(-3)));
  await until("every far end to be gone", () => lab.wires.every((w) => !running(w.child)), 30_000);
  const statusFiles = [
    [laptop, "server"], [desktop, "server"], [desktop, "studio"], [studio, "server"], [studio, "desktop"],
    [server, "laptop"], [server, "desktop"], [server, "studio"],
  ].map(([room, peer]) => join(stateDir(room.configPath), `${peer}.status.json`))
    // Of a link that was up, the time of that stays.
    .filter((file) => existsSync(file) && !JSON.parse(readFileSync(file, "utf8")).ended);
  check("no status is left", statusFiles.length === 0, statusFiles);
  for (const room of rooms) room.anchor.close();
  await until("the daemons to exit by themselves", () => rooms.every((room) => !running(room.child)), 40_000);
  check("the daemons exit by themselves once the helpers have let go", true);
}

try {
  await run();
} catch (error) {
  const said = [...nearRuns].map((n) => n.said.slice(-5).join(" | "));
  const far = lab.wires.slice(-4).map((w) => `${w.from}->${w.to}: ${w.received.slice(-300)}`);
  check("the run reached its end", false, `${error.stack}\n     near ends: ${said.join(" / ")}\n     far ends: ${far.join(" / ")}`);
} finally {
  for (const n of nearRuns) {
    try {
      stopNear(n);
    } catch (error) {
      check("a near end stopped", false, error.stack);
    }
  }
  await delay(500); // a stopped near end still has its exit to call
  await lab.close();
  clearTimeout(watchdog);
}

console.log(`${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
