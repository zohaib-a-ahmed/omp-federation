# Changelog

## 0.1.0-beta.3

- View SSH direction and health in **Network**. Optionally exchange direct-link reports between trusted machines that both opt in. Disable **Network links** before reinstalling a build that predates it.
- Set up and edit machines in a settings table instead of a sequence of questions. Change permissions and sharing in place, then review and save the draft.
- Try a single-machine reconnect even when the session and helper have different versions. **Status** explains missing helpers and points incoming connections to the machine that opens SSH.
- Close old connections even when a pause, removal or switch-off is reversed immediately in the dashboard. Discard obsolete reconnect requests when the connection direction changes.
- Guide main sessions to use native peers, reply to the exact sender and ask for an address rather than guessing or messaging multiple candidates when a recipient is unclear.
- Explain Windows SSH junction failures in **Check** and how to switch from a linked plugin to a GitHub install.
- Reconnect one machine from its own page without restarting the other links. Saving a machine reconnects only the links whose settings changed.
- Start each machine row with its link state, show when it retries or was last connected, and open the full text with **Status**. The home screen's **Reconnect** is gone; **Restart helper** appears there when an older or unresponsive helper needs replacing.
- Answer every accepted message with a receipt, a refusal or an unconfirmed notice that says to check before sending again.
- Document installation, upgrades, rollback, private reporting and compatibility with omp 19.9.1. Include the README illustration in the package.

## 0.1.0-beta.2

- Open `/federation` to set up, edit, check and pause machines. The dashboard works in the terminal and interactive RPC. The only direct action left is `/federation off`.
- Keep existing version 1 settings. Edits warn about reconnections, require consent before expanding access and reject conflicting saves.
- After upgrading from beta 1, ask again to open a new reply window. Editing sharing preserves reply windows, but changing a peer's identity, direction, SSH destination or policy revokes them. Hourly limits carry over for retained peers.
- On upgrade, replace any scripted uses of the old setup, add, remove, on, reload and doctor verbs with the dashboard or provision the per-user file.

## 0.1.0-beta.1

- List and message sessions across configured SSH peers with native `agent://` addresses. No agent or terminal replacement is needed.
- Set up connections with `/federation`, choose who can initiate messages and opt into sharing titles, working directories or activity.
- Keep reply permissions and rate limits through reconnects. Distinguish lost acknowledgements from definite refusals.
- Check host compatibility with `/federation doctor` and stop sharing with `/federation off`.
