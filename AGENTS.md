# Agent guidance for housing-toolset

- Work on a feature branch in a dedicated git worktree and open a pull request against `main`. Do not push to `main`.
- Use Node.js 22.18 or newer. Run TypeScript directly with `node` type stripping; prefer Node built-ins (`node:sqlite`, `node:test`, `node:assert`) and avoid runtime dependencies.
- Read the issue and the README before changing code. Keep changes scoped to the issue; do not implement later issues in an earlier PR.
- Never use a real browser, real SSH host, real Chrome profile, or real platform account in tests. Use fake MCP servers, saved offline fixtures, and temporary state directories (`HOUSING_TOOLSET_HOME`).
- Never put passwords, cookies, 2FA codes, CSRF token values, or session tokens in source, fixtures, logs, issues, or chat. Sanitize saved HTML fixtures before committing.
- Never send a housing message from code or tests. Live sends happen only through the reviewed guarded send path with Michael's explicit approval.
- Run `npm run verify` (or the repository's full test command) before reporting a PR. Report exact pass counts and any check that was not run.
- Write clear, small commits and pull-request descriptions with the issue link and verification evidence.
