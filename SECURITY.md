# Security Policy

Human-facing guardrails are also in the docs: [English](docs/security.en.mdx),
[Russian](docs/security.ru.mdx), [Chinese](docs/security.zh.mdx),
[Arabic](docs/security.ar.mdx), [German](docs/security.de.mdx),
[French](docs/security.fr.mdx).

## Project status

`tgcloud-mcp` is an **unofficial** community MCP server for Telegram serverless
bots. It is **not affiliated with Telegram**. The platform's official tool is
`@tgcloud/cli`. This server launches local tools and returns their output.

## Trust model and process execution

The server uses local stdio. The MCP client, server configuration and OS user
are trusted; project files, CLI output and bot content are not. There is no
remote network listener in this package.

- The default configuration resolves the project-local `@tgcloud/cli` and runs
  its declared JS binary directly. The fallback is `npx --no-install tgcloud`:
  a missing CLI is not downloaded implicitly.
- `create_project` runs `npm create @tgcloud/bot`. `deploy` runs the project's
  `npm run build` when present. These are arbitrary local code execution and
  must only be used with trusted projects.
- Child processes receive a restricted environment. `TGCLOUD_TOKEN` and names
  from `TGCLOUD_CLI_ENV_ALLOWLIST` go only to the tgcloud CLI, never to npm
  build/scaffold processes.
- `TGCLOUD_ALLOWED_ROOTS` can restrict every project path to approved roots.
  Paths are resolved with `realpath`, including symlinks.
- Timeouts terminate the process group. Commands can be cancelled, output is
  bounded, global concurrency is limited and mutating operations on the same
  project are serialized.

## Destructive operations

Explicit `confirm: true` is required for `deploy`, `reset`, `push --force`,
applying `upgrade`, applying `migrate`, and `webhook sync --drop-pending`.

`confirm` is a guardrail for a cooperative agent, not independent proof of
human consent. Enable tool approval in the MCP client for protection against
prompt injection. A full `push` publishes changes without `confirm`; `deploy`
requires it because the build can execute project code. A plain `pull` may
overwrite working files according to CLI semantics.

Migration apply additionally requires a recent `preview_id`. The server repeats
the dry-run and refuses a changed plan. The default apply mode is `safe`;
`apply: "yes"` also requires `allow_drops: true` because it can delete data.

## Tokens

- Prefer `TGCLOUD_TOKEN` configured as a secret in the MCP client or CI.
  `login_bot` accepts a token as a tool argument for compatibility, but MCP
  clients may retain arguments in conversation or diagnostic logs.
- CLI access tokens (`app<id>:<secret>`), Bot API tokens and common named
  secrets are masked in tool results. Do not store tokens in project files.
  `.tgcloud/`, where the CLI saves credentials, is gitignored by the scaffold.
- Safe optional metrics contain only executable name, duration, outcome and
  output byte counts, never arguments, payloads or environment values.

## Supply chain

- npm publishes only from GitHub Actions on a `v*` tag, through OIDC trusted
  publishing (`sdamarketing/tgcloud_mcp` + `publish.yml`) with Sigstore
  provenance: `npm view tgcloud-mcp dist.attestations`. Tags must match the
  package version.
- The Docker image is built by CI from the same commit (ghcr.io). CI runs the
  full test suite, dependency audit, CodeQL, ShellCheck and actionlint.
- GitHub Actions are pinned by commit SHA, the MCP registry publisher by
  SHA-256, and dependency updates are handled through Dependabot.

## Reporting a vulnerability

Use [private vulnerability reporting](https://github.com/sdamarketing/tgcloud_mcp/security/advisories/new).
Do not publish exploit details before a fix is available.
