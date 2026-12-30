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
| Message unconfirmed | Check what the recipient actually received. Do not retry blindly. Sleeping or unreachable peers can take up to 45 seconds to disappear. |
| Cannot save reply permissions | Check disk space, permissions and duplicate connections. A newer connection invalidates the old writer. If the state file is damaged, remove and add that peer again; this resets its grants and counts. |

If a machine switched off or rejected a link, the other end may wait up to ten minutes before retrying. Choose **Reconnect** on the dialler after correcting the cause. Use `/federation off` rather than just stopping the helper: otherwise an open session can restart it.

A `config.lock` or `<peer>.answers.lock` in `~/.omp/agent/federation.state/` can remain after a crash and process number reuse. If a lock persists, stop all sessions and helpers first, then remove only the abandoned lock directory. Never delete a live writer's lock.
