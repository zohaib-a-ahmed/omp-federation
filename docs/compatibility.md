# Compatibility and release checks

This plugin talks to Oh My Pi's daemon control protocol **1** and agents room **3**. Those are internal APIs, not a promise from omp. A detected mismatch disables the incompatible integration. A change without a version bump can still break it. Do not expose the daemon or copy a daemon token between machines. The SSH helper talks only to the daemon in its own account.

## Tested hosts

| OS | omp | Node | Local checks |
|---|---|---|---|
| Windows 11 x64 | 19.8.14 | 24.14.0 | Unit tests, four isolated rooms, unpacked plugin in RPC and TUI |
| Debian Linux x64 | 19.8.14 | 24.24.0 | Unit tests, four isolated rooms, unpacked plugin in RPC |

The two-host procedure uses Windows as the dialler and Linux as the receiver, with an explicit helper path. The default helper location is exercised locally, not over SSH. Not verified: macOS, physical sleep and wake, a forced-command key, Windows as an SSH receiver, or other omp versions.

## Build and test

Use Node 22.18 or later, npm, `tar` and an installed `omp` on PATH. There are no third-party runtime dependencies. From a reviewed checkout:

```sh
npm run ci
npm run verify:rooms
npm pack --ignore-scripts
```

The first command runs unit tests and checks the contents and examples of the actual npm archive. The second exercises real isolated daemon rooms. Neither needs a model account. Test the final archive from an empty directory, keeping the checkout separate:

```sh
tar -xzf /path/to/omp-federation-0.1.0-beta.2.tgz
node /path/to/checkout/test/verify-session.mjs "$PWD/package"
```

The session test links the plugin in a disposable home, uses real omp RPC and a local test provider, and requires no API keys. Do not link a test copy into your everyday profile.

## Two-host trial

For maintainers with a dedicated test SSH destination running Linux: use an identical checkout and unpacked archive on both hosts. Use a writable staging directory for each archive. From the dialler checkout:

```sh
node test/trial-ssh.mjs build-host /absolute/local/package /absolute/remote/checkout /absolute/remote/package
```

Use simple absolute remote paths without spaces. Both `node` and `omp` must be on the remote noninteractive PATH. This explicitly opens SSH to run the test controller and a receiver on the other machine. It requires a normal login, not a forced-command key. Both use isolated homes next to the unpacked packages. It tests recipient visibility, delivery, reply restrictions, reconnection and the on/off switch. It interrupts only its own receiver. The transport uses a temporary helper path so a live installation is not needed.

## Release policy

Review the host matrix after every omp update. Test supported platforms with the packaged bits, record their checksum, and distribute immutable versions only. `ci/check.yml` is a checks-only Forgejo workflow for a protected repository. Protect the default branch before enabling it under `.forgejo/workflows/`. It has no publish step or release credentials. Daemon and two-host trials are separate from the generic Node CI jobs.
