# Reconnect one machine at a time

**Accepted design · 2026-12-30 · Implemented in 0.1.0-beta.3**

Changes the recovery and saving behaviour of [0001](0001-federation-dashboard.md). The rest of that record stands.

## Problem

In 0.1.0-beta.2, **Reconnect** and every save restart the helper's links, on both ends. Retrying one machine can interrupt deliveries to the others.

## Decision

- **Reconnect belongs to a machine.** The dashboard writes a `<machine>.redial.json` request holding only a time. The dialling helper takes it on its next five-second check and dials that machine again, also when it is waiting out a refusal. Stale requests, and requests older than the current attempt, are ignored. The dashboard does not stop the helper to reconnect.
- **A configuration change closes only the links it affects**, on both ends. A link stays when `enabled`, this machine's name, the daemon folder and that machine's entry are unchanged. Turning off, changing the daemon folder or an invalid file still closes everything. The reply permission checks do not change.
- **A full restart is the exception.** **Restart helper** appears only when the running helper is another version or does not take the request. A version difference alone never redirects a single-machine reconnect to a full restart: the session itself might be older.
- **Re-enabling a peer starts a new connection lifetime.** A slot marker in `epochs.json` distinguishes a rapid pause, removal or switch-off followed by reactivation from an edit that only touched a different peer. Reload uses the same policy snapshot for the peer list, link retention and cleanup.
- **No home-level Reconnect.** Turn on, Turn off, Check, Add machine, Save and Remove keep their names and meaning. A connected link asks for confirmation before it is restarted.

## Status fields

The status file gains three optional fields. Readers accept their absence, because an older helper can still be running after an upgrade.

| Field | Meaning |
|---|---|
| `shown` | Sessions of this machine currently listed to the other one |
| `retryAt` | When a waiting dialler tries again |
| `lastConnected` | When the link was last known to be up |

After a clean end the file keeps only the process, its time, `ended: true` and `lastConnected`. It reads as no status. Removing a machine deletes it.

The dashboard shows counts, not session titles: how many of their sessions are listed here and how many of ours they are shown. Titles stay in `agent://peers?all`; none are written to disk. The long form of a row is one step away, under **Status**, so that nothing important is lost on a narrow terminal.

## Compatibility

No new configuration keys or wire message types, and the link protocol stays 1. An older release ignores the request file and the extra fields.

## Rejected

- **Restarting the helper for one retry:** it interrupts every other link.
- **Watching the folder or polling faster:** it adds idle work to save a few seconds.
- **Storing a list of remote sessions for previews:** it would keep titles at rest.

## Costs

A retry can take up to five seconds to start. The last-connected time is new information kept on disk. Revisit the request file if omp offers a supported way to signal a daemon-held process.
