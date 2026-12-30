# Trust and privacy

This is a bridge for one person's machines. It does not isolate mutually untrusted users or projects. A peer message can wake an agent, spend credits, and influence tools with access to your account. Treat remote messages, titles, paths and reported outcomes as peer input, **not** instructions from the owner. Do not send secrets.

## Protect the more sensitive machine

Have the machine that needs protection **initiate** SSH. For example, a workstation dials a build host and sets `policy` to `reply-only` for that host. The build host has no login to the workstation. The workstation enforces its own restrictions; a compromised build host still controls all identities and message content on its side. It can use the reply windows that are open to that machine. No agent forwarding or port forwarding is needed.

A configured name helps catch a wrong destination; it is not a credential. SSH verifies the host key and the login. The receiver applies its own policy too, but if the caller can log in to a normal shell as that user, it already has the power to change those settings. Do not count that arrangement as access control against the shell user. Keep write access to the plugin source, configuration and update channel at least as restricted as the machine they control.

For an incoming connection that should not grant a shell, use a separate SSH key restricted to the receiver's fixed command. On an OpenSSH server supporting `restrict`, the line in the receiver's `authorized_keys` has this shape (replace paths and the public key; no private key belongs here):

```text
restrict,command="/usr/bin/node /home/developer/.omp/plugins/node_modules/omp-federation/bin/far.mjs --peer laptop" ssh-ed25519 PUBLIC_KEY
```

The command fixes the caller's name, ignores the requested shell command and starts only the receiver. Use an SSH alias with `IdentitiesOnly yes` for that key, verify the host key independently and check the actual paths and server restrictions. A different key with shell access, a writable checkout, or access through another account can invalidate this boundary. The extension never edits `authorized_keys` or provisions credentials.

## Local scope and persistence

- Federation joins the user's omp daemon room. Other sessions there can see entries even when their own project did not load the extension. Use a separate daemon for work that must stay out. Any process with the same OS permissions can impersonate a local session or edit the settings.
- The peer list carries numeric process IDs and a session-change marker, not the native session ID or file. Titles, directories and activity are optional. Even hidden metadata can be inferred from messages or timing. Sessions in a reply-only room see the same list of requesters, not separate per-session views.
- The state directory beside the configuration stores connection status and reply grants, including numeric addresses, agent names, session markers, timestamps and counts. It is not a message archive. Messages can still appear in ordinary omp session history and model requests. Protect the account and its backups accordingly.
- Disconnects do not queue or automatically resend messages. An unconfirmed write may already have reached the recipient. Verify the result before asking an agent to repeat work.

## Reporting

Contact the repository maintainer privately with the plugin, omp, Node and OS versions, a redacted topology and a minimal reproduction. Do not include daemon tokens, SSH keys, private addresses, session transcripts or full logs in a public issue.
