<div align="center">

# omp-federation

**Let your [Oh My Pi](https://omp.sh/) sessions talk to each other across machines.**

[![Release](https://img.shields.io/github/v/release/zohaib-a-ahmed/omp-federation?include_prereleases&style=flat-square&label=release&color=6366f1)](https://github.com/zohaib-a-ahmed/omp-federation/releases)
[![Tested with omp 19.9.1](https://img.shields.io/badge/tested%20with-omp%2019.9.1-2563eb?style=flat-square)](docs/compatibility.md)
[![Node.js 22.18 or newer](https://img.shields.io/badge/node-%E2%89%A522.18-15803d?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![MIT license](https://img.shields.io/badge/license-MIT-0f766e?style=flat-square)](LICENSE)

[Quick start](#quick-start) · [Configuration](docs/config.md) · [Security](SECURITY.md) · [Troubleshooting](docs/troubleshooting.md) · [Upgrading](docs/upgrading.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

<img src="assets/federation.svg" width="100%" alt="Example: a laptop session asks the desktop which port the API uses. The desktop replies over SSH: port 8080." />

</div>

Working on the frontend on your laptop while another agent runs the API on your desktop? Ask your laptop agent to check with the desktop directly. Each session keeps its own terminal, tools, models and files.

- **Native peers.** Remote sessions appear by machine in `agent://peers?all`. Agents message them with the same `write agent://<number>` tool they use locally.
- **Direct over SSH.** Use your existing SSH aliases over a LAN, Tailscale or any network you already trust. No central server, extra listening port or new account.
- **Your rules on each machine.** Decide who can start conversations, who can only reply and whether to share titles, folders or activity. All three details are hidden by default.

## Quick start

### 1. Install on both machines

You need [Oh My Pi](https://omp.sh/), Node.js 22.18+ and a working OpenSSH login. Run this on **each** machine, then restart omp:

```sh
omp plugin install github:zohaib-a-ahmed/omp-federation#v0.1.0-beta.3
```

Use **omp 19.9.1** on Windows, macOS or Debian Linux. This community beta uses an internal omp protocol. Check [compatibility](docs/compatibility.md) before upgrading. Without a configuration, installation makes no connections. If you're updating an existing pair, follow the [upgrade guide](docs/upgrading.md) first.

**Receiving SSH on Windows?** Prefer the GitHub install above. `omp plugin link` creates a junction that Windows may block over SSH, even when the plugin works locally. [Switch from a linked install](docs/troubleshooting.md#windows-ssh-receivers).

<details>
<summary>Install from a release archive or a pinned checkout instead</summary>

Download `omp-federation-0.1.0-beta.3.tgz` and `SHA256SUMS` from the [beta.3 release](https://github.com/zohaib-a-ahmed/omp-federation/releases/tag/v0.1.0-beta.3), not GitHub's automatic source archive. Verify the checksum with `sha256sum -c SHA256SUMS` (macOS: `shasum -a 256 -c SHA256SUMS`), or compare `Get-FileHash .\omp-federation-0.1.0-beta.3.tgz -Algorithm SHA256` in PowerShell with the entry in `SHA256SUMS`. Extract into an empty, permanent directory:

```sh
tar -xzf omp-federation-0.1.0-beta.3.tgz
omp plugin link ./package
omp plugin list
```

For a checkout pinned to a reviewed commit, run `omp plugin link .` at its root instead. Linking does not copy files. Keep the directory in place and restart omp.

</details>

### 2. Pair a laptop and desktop

Let the machine that sleeps, or that needs protecting, open the connection. In this example the **laptop opens SSH to the desktop**. Verify the desktop's SSH host key independently, then check that Node is available without an interactive prompt. Replace `desktop` with your SSH alias:

```sh
ssh -o BatchMode=yes desktop node --version
```

If using a [restricted key](SECURITY.md#protect-the-more-sensitive-machine), use the dashboard's **Check** instead of the shell probe.

Open `/federation` → **Add machine** on the desktop first, then on the laptop. Set the rows below, choose **Save** and review the pairing before confirming.

| Setting | Desktop · receiver | Laptop · dialler |
| --- | --- | --- |
| This machine’s name | `desktop` | `laptop` |
| Peer name | `laptop` | `desktop` |
| Connection | They connect to me | I connect to them |
| SSH destination | Not needed | Your SSH alias |
| They may | Start messages | Only answer |

The laptop can now ask the desktop a question. The desktop can reply to the asking agent but cannot start a conversation. To let either side initiate, choose **Start messages** on both.

> [!IMPORTANT]
> Pair only machines you control. A message can wake an agent, spend model credits and trigger its normal tools. The peer list spans projects sharing the same daemon. A normal SSH shell grants more access than the plugin's policies. [Read the trust model](SECURITY.md).

### 3. Try a message

Leave an omp session open on each machine. Ask the laptop agent:

> Read `agent://peers?all`. Ask the desktop session to reply with “connected” and tell me when it answers.

If several desktop sessions look alike, turn on **Titles** under **They see** on the desktop. Use the address in the **local** peer list; numbers can differ between machines.

When federation is enabled with an unpaused peer, main terminal and interactive RPC sessions get a reminder to use the native peer list. If a single recipient isn't clear, the agent should send nothing and ask which address to use, not probe candidates or search over SSH. It can reply directly to the exact sender. This is model guidance, not an enforced restriction.

## Manage connections

Open **`/federation`** in a terminal or interactive RPC client. Press <kbd>Enter</kbd> to open a row or <kbd>Esc</kbd> to leave a draft without saving.

The terminal uses the same settings table as `/settings`. Use ↑/↓ to move, Tab to jump sections and Enter or Space to cycle **Connection** and **They may** or toggle individual sharing fields. Text fields open only when selected. RPC clients show the same settings as selectable rows. Edit in any order; nothing changes until you choose **Save** and confirm.

<details>
<summary>See the machine editor in a 56-column terminal</summary>

```text
╭─ Machine · desktop ──────────────────────────────────╮
│   Add machine                                        │
├──────────────────────────────────────────────────────┤
│   Pairing                                            │
│   This machine     laptop                            │
│   Peer name        desktop                           │
│   Connection       I connect to them                 │
│   SSH destination  desktop                           │
│   Access                                             │
│   They may         Only answer                       │
│   They see                                           │
│   Titles           true                              │
│   Folders          false                             │
│ ❯ Activity         true                              │
│   Actions                                            │
│   Save                                               │
│                                                      │
│   Share running or idle state, last activity and     │
│   delivery outcomes with this peer.                  │
│                                                      │
├──────────────────────────────────────────────────────┤
│ ↑↓ Move · Enter Edit · Tab Jump · Esc Back           │
╰──────────────────────────────────────────────────────╯
```

</details>

| To… | Choose… |
| --- | --- |
| Update the snapshot without connecting | **Refresh** |
| See who opens SSH | → to **Network** or choose **Network** in RPC |
| Read everything about one link | The machine → **Status** |
| Test one link | The machine → **Check** |
| Retry one link now | On the dialler, choose the machine → **Reconnect**. Other links stay up. |
| Replace an older or unresponsive helper | **Restart helper**, shown on the home screen only when needed |
| Pause one peer | **They may → Nothing — paused**, then **Save**. Choose a policy again to resume. |
| Stop sharing immediately | Run `/federation off`. Incoming links close within five seconds. |

Saving a machine reconnects only the link whose settings changed. See [reading a machine row](docs/troubleshooting.md#reading-a-machine-row).

The bridge exchanges peer listings, messages and delivery receipts. It does not expose transcripts, open remote files, launch a shell for agents or forward messages through a third machine. With optional details off, peers still see machine names, session numbers and how many sessions are visible.

### Network map

Open `/federation` and press →. **Local** shows this machine (●) and its direct connections. The arrow points from the machine opening SSH to the receiver, not the direction of messages. Green means connected, amber means connecting or retrying, red means disconnected, and a dashed grey link is paused or off. Each link also has a text label.

Use ↑/↓ to select a machine, **Enter** to edit a direct peer, **I** for link details, **R** to refresh and **Esc** to return to Overview. Large networks and small terminals switch to a scrollable list of arrows (Page Up/Down). RPC clients show the same links as selectable rows.

Press **S** for **Shared** (RPC: **Show shared**). This only changes the view. Links reported by other machines carry `*`. To exchange reports, turn on **Network links** and confirm **Save** on both ends of an already trusted pairing. For example, with sharing enabled between laptop and desktop, each can see the other's SSH link to a worker without granting the worker any new permissions.

Sharing is off by default. It discloses the names, directions and health of **all other configured links**, including paused, reply-only and future peers. No SSH destinations or session details are in a report. Only directly connected peers can report their own links; there is no forwarding or automatic pairing. [Trust and privacy](SECURITY.md) · [Configuration and compatibility](docs/config.md#network-links)

[Two-machine example](examples/pair) · [Three-machine example](examples/team) · [Headless configuration](docs/config.md) · [Connection troubleshooting](docs/troubleshooting.md)

## Update or uninstall

Run `/federation off` before updating, uninstalling or changing who owns an SSH alias or key. Disabling the plugin in omp alone does not stop an incoming SSH receiver. Both machines should run the same release. [Upgrade, roll back or uninstall](docs/upgrading.md), including what stays on disk.
