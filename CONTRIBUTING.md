# Contributing

This is a small bridge between one person's machines. Open an issue before a large change, especially one that touches permissions, the wire protocol or what is shared. Report security problems privately, as described in [trust and privacy](SECURITY.md), not in an issue.

## Work on it

You need Node 22.18 or newer, npm and `tar`; the room and session checks also need `omp` on PATH. There are no third-party runtime dependencies. From a checkout:

```sh
npm test
npm run check:package
npm run verify:rooms
```

[Compatibility and release checks](docs/compatibility.md#build-and-test) covers the session test against an unpacked archive and the two-host trial.

- Test in a disposable home. Do not link a work copy into your everyday omp profile or point a test at your live daemon.
- Keep examples generic: names such as `laptop` and `build-host`, no private addresses, user paths, session titles or logs.
- A test should fail for a bug a user would notice.

## Keep releases compatible

Within 0.1.x:

- No new configuration keys or wire message types, and no change of the link protocol number.
- New state must be safe for an older release to ignore, so that rollback works.
- Never let a reply pass a reply-only restriction without its permission being saved.
- Put no peer-supplied text in the system prompt, and write no session titles to disk.

## Send a change

Describe what a user sees before and after, and which checks you ran on which OS. Add user-facing changes under **Unreleased** in the [changelog](CHANGELOG.md), and mark behaviour in the docs that is not yet released. Record a design choice that others would otherwise revisit under [`docs/decisions`](docs/decisions). Do not bump the version or create tags.
