# Verification

Before handing off a behavior change, run the local [verify-stremlist skill](.agents/skills/verify-stremlist/SKILL.md). Use its feature map to select user journeys and its delivery criteria to report evidence and coverage gaps. A blocked or skipped check remains unverified.

## Stale toolkit recordings

When a change makes a toolkit recording stale (`REPLAY_STALE` or a missing recording), record it again in the same change. Do not leave it for someone else.

1. Run `bun run test:toolkit:record` two times from the repository root. The second run must make zero model calls.
2. Run `bun run test:toolkit:replay`.
3. Commit the new `apps/e2e/.e2e/cache/*.json` files with the change. Never edit a recording by hand.

The Mac, oracle-dev and tour each have the ChatGPT login for recording. If the login is missing or expired on the machine you use, run `bun run --cwd apps/e2e e2e login openai --device` and give Léo the URL and code. Read [the E2E README](apps/e2e/README.md) for the cache rules.

# After a merge

To check that production serves a merged pull request, run `bun run verify:production <PR number or merge SHA>`. It waits for CI and the deploy, stops at once when either fails, then compares the live version. Do not write your own polling loop: the deploy runs on the `chore(release)` commit, and a failed CI run on `main` never creates a deployment.

# Code

The lint gate (`bun run lint`, `bun run knip`) refuses code that is usual elsewhere. `bunx vp lint <file>` answers in a second. Write it this way from the first draft:

- **Types:** let functions infer their return type. Narrow with a type guard or `?? fallback`; a narrowing `as`, `!`, `any` and `@ts-` comments fail.
- **Comments:** only TSDoc (`/** */`) on an exported declaration. Put the reason for a change in the commit body.
- **Tests:** real code with fixtures or MSW, without mocks, spies or fixed sleeps. Files end in `.test.ts`, in the `test/` folder beside the code.
- **Exports:** knip refuses an export that only its own file uses, so add the export with its first importer.

# Commits

- Wrap **every** line of the commit body at 100 characters, the `Changelog: ` prefix included. commitlint checks this last, after the slow checks.
- The hooks are the gate. When one fails or a tool is missing, fix the cause and commit again. If you cannot, leave the change uncommitted and report the hook's message: a commit that skipped a hook is not a delivery.
- Check that the commit exists (`git log -1`) before you push.
- Some jobs are not required checks (toolkit E2E, Database), and E2E does not run again on `main`. Merge only after every job of the pull request has finished green, not only the required ones.

# Shared machine

Other sessions run in sibling worktrees with the same ports and process names.

- Stop a process by its PID, after `ss -ltnp` or `lsof -i` and its working directory show that it is yours. `pkill -f` also matches your own shell.
- `apps/backend/.env` points to the production database. Start the app with `bun run dev:local`: it runs an isolated Supabase and cache for this worktree.
- The Supabase project `stremlist` (ports 54321 and 54322) can belong to another session. When it already runs and you did not start it, leave it as it is, and start your own copy with `supabase start --workdir <dir>`, with another `project_id` and other ports.
- Give a migration the current UTC time to the second as its version. After a rebase, `bun run test:tooling` finds two migrations with the same version.

# Changelog

Each release adds one entry to `apps/frontend/src/content/changelog.json`. The CI `version-bump` job writes it: one line for each `feat`, `fix` and `perf` commit of the merge, taken from the commit subject. Users read these lines on `/changelog`, so do not add release entries by hand.

- When the subject does not tell a user what changed, add a `Changelog: <sentence for users>` line to the commit body. It replaces the subject. Start a continuation line with two spaces.
- When users cannot see the change, add `Changelog: skip` to the commit body. A release with no line left is omitted from `changelog.json`.
- To correct a published entry, edit the JSON file in a pull request.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

# Linear

- Use the Composio connection `stremlist`. The Linear team is `STR`.
- Before you create a Linear issue for this repository, read and apply
  [create-linear-issue](.agents/skills/create-linear-issue/SKILL.md). This
  includes issues that you create during other work, such as PR preparation
  or audit follow-up.
