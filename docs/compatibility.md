# Compatibility and release checks

This plugin talks to Oh My Pi's daemon control protocol **1** and agents room **3**. Those are internal APIs, not a promise from omp. A detected mismatch disables the incompatible integration. A change without a version bump can still break it. Do not expose the daemon or copy a daemon token between machines. The SSH helper talks only to the daemon in its own account.

## Tested hosts

| OS | omp with beta.2 | omp with beta.3 | Node |
|---|---|---|---|
| Windows 11 x64 | 19.9.0 | 19.9.1 | 24.14.0 |
| macOS ARM64 | 19.9.0 | 19.9.1 | 26.3.0 |
| Debian Linux x64 | 19.9.0 | 19.9.1 | 24.24.0 |

**[omp 19.9.1](https://github.com/can1357/oh-my-pi/releases/tag/v19.9.1):** beta.3 targets these three platforms. The release checks below cover unit tests, four isolated daemon rooms, packaged RPC sessions and real SSH. The two-host paths are Windows → macOS, Windows → Debian and macOS → Debian. A separate Mac → Windows trial verified the default SSH receiver path with a physical installation, **Check**, discovery and a request and reply. A linked Windows install needed an explicit receiver path. The terminal dashboard, network views and keyboard navigation were checked on Linux, including narrow layouts.

**Earlier beta.3 builds:** the two-host trial also passed with Windows 19.9.1 dialling Debian 19.9.0 and macOS 19.9.0 dialling Debian 19.9.1. Both ends used the same plugin build. These are historical checks, not a guarantee for every combination.

**Development checkout on omp 19.9.0:** unit tests, four isolated daemon rooms and the unpacked plugin in RPC passed on all three. Windows dialled macOS and Debian, and macOS dialled Debian in the two-host trial. A separate Mac → Windows test used the physical helper path with a linked Windows installation. The Linux terminal was exercised at 84, 56 and 48 columns. On each platform, a disposable profile switched from the pinned GitHub release to the unpacked checkout and back, preserving settings.

**Released beta.2:**

- Each pair of these hosts exchanged messages and replies over real SSH, using RPC sessions in isolated homes. Refusal of messages that a reply-only side may not start was checked too.
- Windows as the SSH receiver: installed from GitHub into a disposable home, using the default helper path, and reached from macOS.
- macOS also passed the isolated room and session checks.
- The installed beta.2 copies passed health checks and handshakes and discovered each other's sessions.

At its release, beta.2 was also checked with omp 19.8.14 on Windows and Debian: unit tests, four isolated rooms and the unpacked plugin in RPC, plus the terminal interface on Windows.

### Recipient selection

In isolated omp 19.9.0 sessions, Claude Sonnet 5.6 and GPT-6.3 Astra each passed 18 trials with the stricter reminder. Each model used the peer list for discovery, contacted the unique match, listed sessions without messaging them and replied only to the requesting session. Neither tried SSH or a shell command. With duplicate titles, hidden titles or no match, each asked for clarification without sending anything in all nine trials. Muse Glimmer 1.5 30B also did so in nine trials with the same wording.

These trials used native omp tools, synthetic peers and local pipes. We checked tool calls and deliveries, not just the model's answer. The test harness blocked shell and file access. Model decisions can vary; the reminder is not an access control.

### Connection recovery

- **Restricted key:** a disposable Debian OpenSSH server on loopback used the generated `restrict,command=` entry. The receiver answered **Check** and exchanged a request and reply even though the client asked for a nonexistent helper path. Unsolicited messaging from the reply-only side was refused. This tested the forced command, not every SSH restriction.
- **Lost connection:** the test cut the TCP stream after delivery but before acknowledgement and kept the link down for one minute. The sender reported **Unconfirmed**. The link recovered automatically without replaying the message, and a reply to the original question still worked.
- **Suspended processes:** on macOS and Debian, a dialler and a separate receiver were suspended for 48 seconds with replies pending. The links recovered without duplicate peers. A peer paused during suspension stayed paused, and resuming it did not restore the old reply permission.
- **Physical Mac recovery on omp 19.9.1:** a MacBook dialled a Windows receiver with a delivered question awaiting an answer. After closing and reopening the lid, the link returned automatically and the reply arrived exactly once. A second trial with Wi-Fi off for at least a minute also recovered without a manual reconnect. Neither trial produced a duplicate peer or replayed the question. Both used disposable RPC sessions.

**Not verified:** sleeping the Windows receiver, pausing a peer during confirmed physical sleep of its dialler, forced commands on other SSH servers, or omp versions not named above.

## Build and test

Use Node 22.18 or later, npm, `tar` and an installed `omp` on PATH. There are no third-party runtime dependencies. From a reviewed checkout:

```sh
npm run ci
npm run verify:rooms
npm pack --ignore-scripts
```

The first command runs unit tests and checks the contents, links and examples of the actual npm archive. The second exercises real isolated daemon rooms. Neither needs a model account. Test the final archive from an empty directory, keeping the checkout separate. Use the name of the archive that `npm pack` printed:

```sh
tar -xzf /path/to/omp-federation-VERSION.tgz
node /path/to/checkout/test/verify-session.mjs "$PWD/package"
```

The session test links the plugin in a disposable home, uses real omp RPC and a local test provider, and requires no API keys. Do not link a test copy into your everyday profile.

## Two-host trial

For maintainers with a dedicated test SSH destination whose receiver runs POSIX `sh`: use an identical checkout and unpacked archive on both hosts. Use a writable staging directory for each archive. From the dialler checkout:

```sh
node test/trial-ssh.mjs build-host /absolute/local/package /absolute/remote/checkout /absolute/remote/package
```

Use simple absolute remote paths without spaces. Both `node` and `omp` must be on the remote noninteractive PATH. This explicitly opens SSH to run the test controller and a receiver on the other machine. It requires a normal login, not a forced-command key. Both use isolated homes next to the unpacked packages. It tests recipient visibility, delivery, reply restrictions, reconnection and the on/off switch. It interrupts only its own receiver. The transport uses a temporary helper path so a live installation is not needed. The script does not cover Windows as a receiver.

## Release policy

- Published tags and archives are immutable. A fix gets a new version.
- The link protocol number stays 1 throughout 0.1.x.
- Run the same release on both ends. Mixed 0.1.x versions connect, and **Check** reports the difference.
- New configuration keys appear only in a minor release.
- The state directory is disposable: losing it closes open reply windows and resets hourly counts, but not your settings.

Review the host matrix after every omp update. Test supported platforms with the packaged bits, record their checksum, and distribute immutable versions only. `ci/check.yml` is a checks-only Forgejo workflow for a protected repository. Protect the default branch before enabling it under `.forgejo/workflows/`. It has no publish step or release credentials. Daemon and two-host trials are separate from the generic Node CI jobs.

### Before calling a release stable

1. The unit, room and session checks pass on Windows, macOS and Linux with the packaged bits.
2. The two-host trial passes in each direction that is claimed as supported.
3. The physical checks have been done once: a laptop lid closed with a question pending, a receiver asleep, the network down for a minute, and a peer paused while its dialler sleeps.
4. An [upgrade and rollback](upgrading.md) have been rehearsed.
