# Connection troubleshooting

Open `/federation` on each host. On the machine that initiates SSH, choose the peer and **Check**. A successful handshake does not start a session, grant access or establish that the background helper is connected. Use **Refresh** to see a current snapshot. Run `omp ps logs omp-federation` on the dialler for helper lifecycle details. Redact personal information before sharing diagnostics.

| Symptom | Next step |
|---|---|
| Unknown command | Check `omp plugin list` and `/extensions`, then restart omp. A plugin linked to a moved directory must be linked again. |
| Nothing happens after installation | Use **Add machine** on both machines, receiver first. If off, choose **Turn on**. Only main TUI and RPC sessions automatically start the dialler. |
| Room mismatch or unsupported protocol | Check `daemonDir` against the directory of the running session. Different profiles may use different paths. Do not point at another user's daemon. Check [compatibility](compatibility.md) and use a tested release. |
| SSH host key not known or changed | Stop. Verify the key independently, then connect interactively using the same SSH alias. Do not turn off host checking. |
| Permission denied | Confirm `ssh -o BatchMode=yes ALIAS node --version` works without prompts. Check the user, key and SSH agent. This shell probe is not applicable to a forced-command key. |
| Cannot find module or executable | Check the receiver's install location and noninteractive Node path. Run **Check** on the dialler. After a path failure edit **Helper path** (remote `bin/far.mjs`) or **Node path** (remote executable). Use paths without spaces. |
| Wrong name, no connection or repeated takeovers | Match each peer key to the remote `self`. Use distinct identities. Exactly one side should specify `connect: true`. Check for another machine with the same identity. |
| Connected but no sessions | Start an ordinary session on the other machine. Use `agent://peers?all`, not the project-only list. A peer restricted to replies will not see a requester until it receives a question. Check whether both sides are reply-only. |
| Replies refused | Check the exact requesting agent, session replacement, expiry, progress reservation and hourly limit. Ask again only when appropriate. |
| Message unconfirmed | Check what the recipient actually received. It may have arrived, so do not retry blindly. Sleeping or unreachable peers can take up to 45 seconds to disappear. |
| Cannot save reply permissions | Check disk space, permissions and duplicate connections. A newer connection invalidates the old writer. If the state file is damaged, remove and add that peer again; this resets its grants and counts. |

If a machine switched off or rejected a link, the other end may wait up to ten minutes before retrying. After correcting the cause, choose the machine → **Reconnect** on the dialler. Use `/federation off` rather than just stopping the helper: otherwise an open session can restart it.

## Reading a machine row

The overview shows a timestamped snapshot. The value beside each machine shows the connection state, session count when connected and SSH direction (`SSH out` means this machine dials). Select a row for its permissions and retry details. Choose the machine → **Status** for the full text. **Refresh** updates the snapshot without connecting; **Back** returns to the editor.

| State | Meaning |
|---|---|
| `off` | Federation is off on this machine. |
| `paused` | **They may** is **Nothing — paused** here. |
| `connected` | The helper reports the link up. |
| `connecting` | A connection attempt is in progress. |
| `retrying in …` | The last attempt ended; the helper dials again after this time. **Reconnect** dials now. |
| `not connected` | No link is reported. On a receiver, check the dialler. |

| Flag | Next step |
|---|---|
| `restart needed` | This session and the helper have different versions. Try **Reconnect** on the dialler first. If the helper does not respond, choose **Restart helper**. If the warning remains, restart omp in the affected session. |
| `neither can start` | Both sides only answer. Set **They may → Start messages** on one of them. |
| `N omitted` | Sessions beyond the limit of 32 per link are not listed. |

**Restart helper** also appears if the running helper does not respond to **Reconnect**.

A `config.lock` or `<peer>.answers.lock` in `~/.omp/agent/federation.state/` can remain after a crash and process number reuse. If a lock persists, stop all sessions and helpers first, then remove only the abandoned lock directory. Never delete a live writer's lock.

## Missing links in Network

**Local** only shows this machine's configured peers. Try **S** for **Shared** or **Show shared** in RPC. Look for `*` or “reported by”. Choose **I** on the terminal to check the source. The shared view is not a global inventory: each report covers just that sender's direct links. Keep machine names consistent across hosts. If two reports disagree on direction or health, the link is counted as disputed and omitted until they agree.

Reports require an active link with [Network links](config.md#network-links) enabled at both ends. After connecting, allow about 20 seconds for a report and press **R** or **Refresh**. Reports over 45 seconds old are ignored when refreshing. **Check** alone does not exchange reports. If one end still has an older helper, restart it from a session running the updated build. Do not widen message permissions just to see a graph.

## Windows SSH receivers

If **Check** reports an untrusted mount point or cannot find `far.mjs` even though the plugin loads locally, check how it was installed. `omp plugin link` creates a directory junction. Windows can refuse to follow it in an SSH login. A missing module alone does not prove a junction was blocked.

Do not replace the junction by copying a directory over it. With a plugin `package.json` present, omp 19.9.1 can skip a physical package missing from its dependencies even if `omp plugin doctor` passes. Verify `/federation` in a fresh session.

To switch a linked receiver to the [pinned GitHub install](../README.md#1-install-on-both-machines):

1. Run `/federation off` on both ends. On the Windows receiver, run `omp plugin uninstall omp-federation`, then the GitHub install command from the quick start. Keep the old release directory for rollback. Restart omp.
2. On the dialler, if the receiver has a custom **Helper path**, enter `-` to restore the default and **Save**. If using a forced-command SSH key, its command must point to the new installation too.
3. Turn federation on at the receiver first, then the dialler. Choose **Check** and confirm the peer appears with a session open on each end.

To keep a linked checkout, set **Helper path** on the dialler to the physical `bin/far.mjs` under the extracted package, not the junction. Use forward slashes and no spaces. Update the path if the package moves. Do not disable Windows junction protections.
