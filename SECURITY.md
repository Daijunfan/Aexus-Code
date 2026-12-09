# Security Policy & Threat Model

Engineering connects to the independent Aether daemon through a loopback session. The Electron main process starts or attaches to the daemon, and the renderer uses the desktop bridge. Product details for the current wire protocol and signed agent requests live in `docs/API_SPEC.md` in the companion Aexus-Aether checkout. Treat live session URLs and credentials as private when sharing logs. The previous desktop security design is archived at tag `legacy-electron-v1.1.0`.

## Non-Destructive SSH Cloud Hosts (`aexus-ssh://`) & Open VSX Isolation

- **Global `~/.ssh/config` Untouched by Default (`syncUserSshDir: false`)**: Aexus Code writes managed SSH overrides solely to `<userDataDir>/ssh/effective_ssh_config` and passes `-F` only to its own SSH invocations. Private keys and passphrases are never copied, stored, or logged.
- **Open VSX Registry & Zero Bundled Copilot Telemetry**: Connects to **[Open VSX Registry](https://open-vsx.org/)** with upstream proprietary Copilot extensions and telemetry endpoints removed.

## Reporting a Vulnerability

1. **Do not** disclose security vulnerabilities publicly in a GitHub Issue before a fix is available.
2. Open a private **GitHub Security Advisory** on [`Daijunfan/Aexus-Code`](https://github.com/Daijunfan/Aexus-Code/security/advisories/new) with reproduction steps, affected platform(s), and impact assessment.
3. **Fallback Contact**: Contact the maintainer privately via the public contact on the [`Daijunfan`](https://github.com/Daijunfan) GitHub profile with `[SECURITY] Aexus Code` in the subject line.
