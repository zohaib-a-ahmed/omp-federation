# One dashboard for federation

**Accepted design · 2026-12-29 · Implemented in 0.1.0-beta.2**

[0002](0002-targeted-reconnect.md) changes how **Reconnect** and saving behave after that release.

**Updated for 0.1.0-beta.3:** the terminal now uses the [same `prefs` widget as omp settings](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/ui/overlays/settings/settings.tsx). Pairing, permissions and sharing appear together instead of a fixed sequence of questions. RPC clients get the same draft as selectable rows with a visible value in each label. Neither path changes how or where settings are saved.

## Decision

Type `/federation` to see and change this machine's connections. No sequence of commands to learn, no second settings surface, no change to how agents discover or message peers. Keep `/federation off` as the sole direct action: someone must be able to stop sharing without opening a working dashboard or reaching another host.

Use omp's native selection dialogs, not a new tab in `/settings`. Match its interaction: move through rows, Enter to open or change, Escape to go back. Preserve focus by peer identity. Use one flow for the terminal and interactive RPC. Keep it usable on a narrow terminal without hover, a mouse, or columns that must line up.

## The experience

- **Home:** show this machine's name, the switch for all sessions in its daemon, one row per machine, and **Add machine**. Mark the status as a snapshot; reread it on return or refresh without connecting anywhere. Each peer row shows connection state, visible session count and what that peer may do here. Distinguish a successful check from an active connection.
- **First use:** opening the dashboard writes nothing. Start on the receiver, name it and choose **They connect to me**. Show the two names and the reciprocal instruction for the dialler, which chooses **I connect to them** and supplies an existing SSH alias. If the session uses a nonstandard daemon directory, show the absolute path, explain that the project can influence it, and ask before saving it. Never infer trust from a connection attempt or store unsolicited requests.
- **Machine:** one editor for adding and changing a peer. Show its name, connection direction, SSH destination when applicable, **They may** (Start messages / Only answer / Nothing — paused), and **They see** (titles, folders, activity; all off initially). Explain that titles are shared by the machine that owns them; otherwise similar sessions can look alike. Resuming a paused peer requires choosing a policy again.
- **Save:** edit one draft. Escape discards it. Confirm additions, wider access, new destinations and changes to what runs remotely before applying them. Show the data exposed and scope across projects, not just the policy name. Warn before a save or reconnect interrupts other links: a delivery in progress may become unconfirmed. Validate and commit once, rejecting stale edits from another session. Preserve untouched advanced fields and the peer's slot. Keep reply grants across display changes; revoke grants on removal or a change of identity, destination, direction or policy. Do not use editing to reset hourly limits for an unchanged peer.
- **Recovery:** show **Check**, **Reconnect** and **Remove** in context. Check after a confirmed save on an enabled dialler. Explain mismatched names or directions and offer remote Node/helper paths only if already set or a path check fails. Show when the dialler is waiting to retry and how to reconnect now. Do not turn a remote refusal into repeated SSH logins. Off, pause and removal must work offline.

Retire `setup`, `add`, `remove`, `on`, `reload` and `doctor` as text verbs when their actions are available in the dashboard. Update the quick start and RPC acceptance tests in the same change. If a host cannot present dialogs, do not treat defaults as consent or promise a visible notification. Configure the receiver in an SSH terminal or provision the [version 1 file](../config.md), and check status from the dialler. Disabling a plugin in omp is not a substitute for switching off its separately launched SSH receiver.

## Storage

The dashboard manages the **existing** `~/.omp/agent/federation.json`. Keep its version, local numbering, connection direction, policies and configurable quotas. Numbers and advanced limits need no routine UI. Keep transient status and reply state separate. Do not store a second copy of any switch in `config.yml` or the plugin lockfile. No migration or new user-managed file.

Federation governs a shared daemon, not one project. [omp settings](https://omp.sh/docs/settings) can vary with a project, profile or overlay. The [plugin manager](https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/coding-agent/src/extensibility/plugins/manager.ts#L1041-L1060) also merges project overrides, and the [plugin settings schema](https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/coding-agent/src/modes/view-model/overlays/plugin-settings.ts#L1-L12) provides scalar controls, not an editable list of peers. A repository must not determine which host a background helper trusts. The SSH receiver also needs to read the same policy without running an interactive omp session. Revisit storage if omp offers a non-overridable per-user API that both ends can read.

## Terminal and RPC

The original selector worked in both modes but made pairing feel like a questionnaire. The terminal now loads the host's UI library only when the dashboard opens. Native settings handle the layout, scrolling, choices and switches. The host still handles text input and confirmation. [Custom views are unavailable in RPC](https://omp.sh/docs/extension-authoring#talk-to-the-user), so interactive RPC uses the same rows, actions and validation with the standard selector.

## Acceptance checks for implementation

1. Pair two machines without editing JSON, including a nondefault daemon directory and Node missing from the SSH PATH.
2. Change title sharing without changing the address or grants. Change trust or destination and verify old grants no longer work.
3. Save competing drafts from two sessions. The second cannot silently overwrite the first. Opening, cancelling or rejecting consent writes nothing.
4. Complete the same workflow in a narrow Herdr terminal and over interactive RPC. Check the saved file, not just the notification.
5. Pause a peer and switch off globally while it is unreachable. A later reconnect must not restore withdrawn access.
