# Forge providers

A new forge is new files that implement the forge interfaces, plus one entry in each package's registry.

## Registry invariants

- Do not add a typed union arm to the protocol.
- Do not add a central icon, color, URL or facts map, or a server union of fact types.
- App logic and app views register separately. Logic never imports views.

## Forge-neutral rules

- Unknown or mismatched forge facts render neutrally. An old client must still show the change request.
- Keep provider vocabulary out of the normalized check status. Refine it with shared traits.
- `forgeSpecific.forge` names the facts family, not the brand. Forgejo and Codeberg emit `gitea`.
- If a forge cannot fill a required field, widen the shared interface instead of faking a value. Then check every existing forge and caller.

## Gotchas

- GitHub polling shares one account-wide GraphQL budget. Never add a per-target GitHub request to the poll path.
- The manifest's cloud hosts are not a self-host allowlist. Follow [forge host trust](../SECURITY.md#forge-host-trust) when you add a probe.

## Gitea CLI (`gt`) routing (fork)

- The Gitea family (`gitea`, `forgejo`, `codeberg`) runs on `gt` (`gt auth status --json`, `gt config get ssh_host`, `gt pr list/view/create/merge`, `gt issue list`, `gt api -i`; sign-in `gt auth login --host`) through `packages/server/src/services/gitea-gt-cli.ts`.
- Every `gt` call that passes `--repo` or an explicit `repos/<owner>/<repo>` API path must also pass `--host`, or `gt` silently falls back to its global `default_host`. SSH/SCP remotes resolve via `gt auth status` and on-demand `gt config get ssh_host`, failing closed with `GtAuthenticationError` when no account matches.
- `gt` exits `4` on auth failures and exits non-zero on non-2xx `gt api -i` responses while writing the HTTP status line and headers to stderr. Map exit `4` or HTTP `401` to `GtAuthenticationError`, and keep plain HTTP `403` as a command/HTTP error rather than `unauthenticated`. Strip a bare `GITEA_TOKEN` from child env when no matching host env var (`GITEA_CLI_HOST`, `GITEA_INSTANCE_URL`, `GITEA_SERVER_URL`) is set.
