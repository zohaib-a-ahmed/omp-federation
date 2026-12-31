# Keep SSH as the only transport for 0.1.x

**Recommendation · 2026-12-31 · No transport change**

## Decision

Keep one bidirectional SSH connection per configured pair. Do not add a listener per session, a second transport or an always-on service. On machines with working SSH, this is the simplest way to keep sessions reachable without another port, account or pairing credential. The direction of the connection does not decide who can start a conversation.

## What would be lighter?

The [extension](../../extensions/federation.mjs) already shares one [dialling helper](../../src/near.mjs) per active dialling machine. Each established link adds an SSH client and a [receiver](../../src/far.mjs) started by SSH. Opening more sessions adds no transport processes. There is still per-session work, including startup checks and local daemon connections for visible peers.

For example, a laptop dials a desktop and a server, and the desktop dials the server. Compare SSH with one direct helper per machine with active sessions, after startup or shutdown settles. All hosts are awake, reachable and paired. Count only federation helpers and SSH clients, not existing omp or Tailscale services, SSH server children or platform-specific launchers.

| Machines with sessions | SSH helpers | SSH clients | SSH total | Direct helpers |
| --- | ---: | ---: | ---: | ---: |
| None | 0 | 0 | 0 | 0 |
| Server only | 0 | 0 | 0 | 1 |
| Desktop only | 2 | 1 | 3 | 1 |
| Laptop only | 3 | 2 | 5 | 1 |
| All three | 5 | 3 | 8 | 3 |

These are **derived counts**, not measurements of memory, CPU or battery life. A direct design saves processes partly by changing availability. SSH can start a receiver before its local sessions exist. A session-bound listener cannot accept anything until it starts. An online tailnet device does not tell a waiting peer when that happens. Faster discovery costs more retries, or requires a persistent service. Either transport still needs permission checks, receipts, reconnect handling and the local omp room.

## Strongest case for direct connections

A new user with Tailscale but no SSH server could pair machines without enabling remote login, configuring host keys or finding Node and the helper over SSH. A [restricted SSH key](../../SECURITY.md#protect-the-more-sensitive-machine) can deny a shell but still needs an SSH server. A direct service could also close completely with the last session.

The tradeoff is a new listener and an authentication lifecycle. [Tailscale identity](https://tailscale.com/docs/reference/tailscale-cli#whois) identifies a node and its owner, not which process on it is asking. Trusting every process on an approved device would widen access. Supporting both transports also means testing and diagnosing both across sleep, revocation and upgrades.

## What to do next

- A physical install in a disposable Windows profile passed the default-path SSH trial without a [receiver path override](../troubleshooting.md#windows-ssh-receivers). Finish the [remaining sleep checks](../compatibility.md#connection-recovery).
- Reopen the decision if SSH-free onboarding becomes a requirement, SSH failures persist after the installation fix, or measured resource pressure warrants it. A private trial can begin then. New configuration keys must wait for a [minor release](../compatibility.md#release-policy). Keep trial profiles separate so older builds can still read their settings.
- For a trial, use one helper per active machine and listen only where needed, on the tailnet address only. Keep asymmetric dial directions. Pair per-user identities explicitly on both ends, retry approved endpoints only and verify revocation. Never expose the omp daemon, infer trust from discovery or fall back silently to another transport.
- Compare private memory including SSH server children, idle CPU and wakeups, disk writes and time to first visible peer after a late start or resume. Check firewall and administrator requirements on all supported platforms. Require the same reply limits, no replay and no indirect session access. Reassess if [upstream federation](https://github.com/can1357/oh-my-pi/issues/23213) becomes available.
