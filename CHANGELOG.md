# Changelog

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
