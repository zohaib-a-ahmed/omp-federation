# omp-federation

See and message Oh My Pi sessions on your other machines. Agents use the existing `read agent://peers?all` and `write agent://<number>` tools. Each host keeps its own omp sessions, models, tools and terminal. No new listener, relay, account or Tailscale dependency.

**Community beta, not an official omp component.** The plugin uses an internal daemon protocol. Check [compatibility](docs/compatibility.md) before upgrading. Install only code you trust: an omp extension runs with your account's permissions.

## Connect two machines

Use a laptop that can already SSH into a desktop. You need omp, Node.js 22.18+ and a working noninteractive OpenSSH login. Both machines need the plugin. Use the same reviewed release on both.

1. On each machine, verify the release archive against a checksum from a trusted channel. Extract into a new permanent directory and link the package from there:

   ```sh
   tar -xzf omp-federation-0.1.0-beta.2.tgz
   omp plugin link ./package
   omp plugin list
   ```

   For a source checkout pinned to a reviewed commit, run `omp plugin link .` at its root instead. Linking does not copy files: do not move the directory or track an unreviewed branch. Restart omp. Installation alone makes no connections.

2. From the laptop, check `ssh -o BatchMode=yes desktop node --version`. Replace `desktop` with your existing SSH alias. Verify the desktop's host key independently before accepting it.

3. On the **desktop**, open `/federation` → **Add machine**. Name this machine `desktop` and the other `laptop`. Choose **They connect to me** and **Start messages**. Review what the laptop will see and choose **Save**.

4. On the **laptop**, open `/federation` → **Add machine**. Use `laptop` here and `desktop` for the peer. Choose **I connect to them**, supply the SSH alias and choose **Start messages**. Save and review the connection check. To allow the desktop to answer but not start conversations, choose **Only answer** here instead.

5. Leave an omp session open on each machine. Ask the laptop agent to read `agent://peers?all`, pick the desktop entry and request a reply. A message can wake an agent, spend credits and trigger tools. If you need to distinguish sessions by title, enable **They see → Titles** on the machine that owns those sessions.

## Manage connections

`/federation` shows a snapshot. Use **Refresh** to read it again without opening new connections. Open a machine to edit it, run **Check**, or **Remove** it. **Reconnect** restarts outgoing links; it can interrupt messages in flight. Esc backs out without saving the current draft.

To pause one machine, set **They may → Nothing — paused** and save. Choose its policy again to resume. **Turn off** and **Turn on** affect all projects sharing this daemon. The only direct shortcut is `/federation off`.

Use the same dashboard in an interactive RPC client. For unattended setup, provision the [version 1 file](docs/config.md). Upgrading from beta 1 needs no configuration migration.

## What crosses the connection

The plugin exchanges a limited list of sessions, messages and delivery receipts. A number is local to the viewer: use the address in **your** current peer list. A remote peer is not a file. You cannot open its transcript, read its subagents' output, start a remote terminal or forward a message through a third machine using this plugin.

The daemon room is shared by local sessions across projects. This is not a project sandbox. Even with optional metadata off, the peer can infer the machine name, numeric session addresses and number of visible sessions. A normal SSH shell is more powerful than plugin permissions. Read the [trust model](SECURITY.md) before connecting a build server.

## Stop, update or remove

- Run `/federation off` before changing who owns a peer alias or key. Disabling the plugin in omp does not by itself stop an incoming SSH receiver.
- To update, switch off, install the new reviewed package on both ends and restart omp. In `/federation`, choose **Turn on** on the receiver first, then on the dialler. Use **Reconnect** and **Check** on the dialler if needed. See [troubleshooting](docs/troubleshooting.md).
- To remove, switch off, run `omp plugin uninstall omp-federation` on both machines and restart omp. If you no longer need the settings, remove `~/.omp/agent/federation.json` and its `federation.state` directory. The plugin does not edit SSH configuration.
