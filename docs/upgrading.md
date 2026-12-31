# Upgrade, roll back or uninstall

Start every one of these with `/federation off` on both ends. It closes incoming links and stops the helper. Disabling the plugin in omp alone does not stop an incoming SSH receiver.

## Upgrade

1. Read the [changelog](../CHANGELOG.md) and [compatibility](compatibility.md).
2. Install the same reviewed release on both machines, replacing `TAG`, then restart omp:

   ```sh
   omp plugin install github:zohaib-a-ahmed/omp-federation#TAG
   ```

3. In `/federation`, choose **Turn on** on the receiver first, then on the dialler. Choose **Check** there.

A receiver installed with `omp plugin link` on Windows may need [switching to a GitHub install](troubleshooting.md#windows-ssh-receivers). Settings from beta 1 need no migration, but ask again to open a new reply window.

`restart needed` means the session and its helper have different versions. Try **Reconnect** on the dialler first. If the helper does not respond, confirm **Restart helper** to reconnect all outgoing links. If the warning remains, restart omp in this session.

## Roll back

Before installing beta.2 or earlier, turn off **Network links** for each peer and save, or remove `"topology"` from all `share` arrays. Older versions reject that optional value, even when federation is off. Keep a backup of the settings, not the live reply state. Follow the upgrade steps with the previous tag. The link protocol stays at version 1; an older peer can exchange messages but will not exchange network reports.

## Uninstall

On each machine, run `omp plugin uninstall omp-federation` and restart omp. Then remove what you no longer need:

- `~/.omp/agent/federation.json` and the `federation.state` directory beside it.
- A forced-command line that you added to `authorized_keys`, and any SSH key or alias made only for this.

The plugin never edits your SSH configuration or `authorized_keys`.

## What stays on disk

Updating or uninstalling deletes none of these.

| Under `~/.omp/agent/` | Holds |
|---|---|
| `federation.json` | Your machines, permissions and sharing choices |
| `federation.state/<machine>.status.json` | Connection status and optional network reports. Only the last-connected time and cleanup metadata remain after a clean end. |
| `federation.state/<machine>.answers.json` | Open reply windows and hourly counts |
| `federation.state/<machine>.redial.json` | The time of a **Reconnect** request until the helper takes it |
| `federation.state/epochs.json` | Local markers by slot, so a quick pause and resume still replaces the old connection |

**Remove** in the dashboard deletes that machine's entry and state. With federation off and every session closed, you can delete the whole `federation.state` directory: open reply windows close and hourly counts start again. Messages can also remain in ordinary omp session history, which this plugin does not manage.
