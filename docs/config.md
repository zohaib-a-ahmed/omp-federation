# Configuration

`~/.omp/agent/federation.json` is a per-user file, not a workspace setting. The plugin is inert without a valid, enabled file. The `/federation` dashboard manages it for you. On a headless host you can instead provision the matching example below. Review every SSH destination, permission and shared field before enabling it. Running helpers reread the file within five seconds. In beta.3 only the links whose settings changed reconnect; changing `self`, `enabled` or `daemonDir`, or making the file invalid, still closes all of them. To retry a waiting link without editing, use **Reconnect** on the dialler.

**I connect to them** sets `connect: true`. **They connect to me** sets it to `false`. **Start messages**, **Only answer** and **Nothing — paused** correspond to `trusted`, `reply-only` and `disabled`. Optional sharing starts off. Entering a nonstandard daemon directory requires care: a project can influence the running session's path. Approve only a directory you recognize.

- [Laptop](../examples/pair/laptop.json) and [desktop](../examples/pair/desktop.json): a single connection; both can initiate messages, neither shares optional metadata.
- [Laptop](../examples/team/laptop.json), [desktop](../examples/team/desktop.json) and [worker](../examples/team/worker.json): the laptop opens two connections, the desktop one, the worker none. Both workstations restrict the worker to answers. Replace `build-host` with your SSH alias. Omit the laptop–desktop pair on **both** sides to make a hub: the worker will not forward traffic.

## Fields

| Top level | Meaning |
|---|---|
| `version` | `1` |
| `self` | A unique machine label. Use 1–32 lowercase letters, digits or hyphens, starting with a letter or digit. Avoid reserved object and Windows device names. |
| `enabled` | Boolean. `false` disables incoming and outgoing connections. |
| `daemonDir` | Optional absolute path to the local omp daemon directory. Defaults to `~/.omp/run/daemon` expanded under the user's home. The session and helper must use the same directory. |
| `peers` | Object keyed by the **other** machine's `self`. No entry means no link. |

| Per peer | Meaning |
|---|---|
| `slot` | Unique integer 1–99 on **this** machine. Assign once and keep it stable. The other side need not use the same number. |
| `connect` | Boolean. Exactly one side of a pair must set `true`. This determines SSH direction, not who may write. |
| `ssh` | Required on the dialler. SSH alias or `user@host`. Put ports, identity selection and host-specific settings in OpenSSH configuration. |
| `node` | Optional remote Node executable, default `node`. Use an absolute path if noninteractive SSH has a different PATH. |
| `helper` | Optional remote path to `bin/far.mjs`, relative to the SSH login directory or absolute. Use forward slashes, no shell expansion, quoting or spaces. |
| `policy` | Required. `trusted` lets that peer initiate messages here. `reply-only` limits it to replies to local requests. `disabled` prevents a link. With both sides reply-only nobody can begin. |
| `share` | Optional subset of `["title", "cwd", "status", "topology"]`. Defaults to `[]`. `status` includes last activity and detailed successful delivery outcomes. `topology` requires a trusted peer and beta.3 or newer. |
| `replies` | Optional reply-only limits, below. |

Unknown fields, invalid types and repeated slots invalidate the configuration. Keep every JSON key unique: if a key occurs twice, only the last value is read. Names, permissions and paths are not negotiated from a remote configuration.

## Network links

**Network links** adds `"topology"` to that peer's `share` array. Both ends must use a supporting build, have `policy: "trusted"` for each other and explicitly opt in. Only use existing trusted pairings: **Start messages** also lets the other machine wake any local session. Switching to **Only answer** or pausing clears this opt-in in the editor. In a file, remove `"topology"` when changing away from `trusted`.

The two machines exchange reports of their other direct links over the existing connection, even when the graph is closed. The report includes configured machine names, direction and state, not SSH aliases, credentials, paths, session counts or messages. Received links are never sent on. Changing the view does not change these permissions. Older builds reject the new `share` value: disable it before [rolling back](upgrading.md#roll-back).

## Reply windows

The dashboard revokes open reply windows when you change a machine's name, SSH destination, direction or policy. Changing shared details does not revoke them. Hourly counts persist for retained machines. Removing a machine clears its state. A manual edit revokes permissions only once a helper sees it: if pausing by hand, wait for the link to close before resuming.

A question opens a window from the addressed session back to the **exact agent** that asked. A helper in the answering session may reply. A different session may not. A new message to the same session renews the allowance, including automatic replies from helpers. A final answer has one slot reserved: progress cannot consume it.

| `replies` field | Default | Allowed |
|---|---:|---:|
| `hours` | 24 | 1–168 |
| `perRequest` | 10 | 1–100 |
| `perHour` | 60 | 1–1000 |

The rolling hourly limit applies to all senders on that peer together, per receiving session. A normal reconnect preserves grants and counts. A session replacement invalidates the corresponding grant. This is not authentication of individual agents. See [trust and privacy](../SECURITY.md).

## Addresses and limits

Read `agent://peers?all` to obtain local addresses. A remote number encodes a local slot and the peer's process ID. Do not copy it between machines. An address can be reused after a process exits. Up to 32 sessions per link are listed in each direction, with positive process IDs below 10,000,000. Messages are limited to 65,536 UTF-16 code units. There is no forwarding, queue or replay.
