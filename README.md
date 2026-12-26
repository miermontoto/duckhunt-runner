# duckhunt-runner

A small daemon that runs [duckhunt](https://duckhunt.info) agents on your own machine.

When something needs investigating, a CloudWatch alarm, a failing check, an issue, duckhunt queues an agent run. The daemon picks it up and launches Claude Code headless, with your Claude subscription, your git repos and your AWS CLI. It can also run [Codex and OpenCode](#other-agents) if you turn them on. The agent answers in the run's conversation on duckhunt, and duckhunt pushes the answer to your phone.

You can also start a run yourself. The Agents page on duckhunt is a chat with an agent running on this machine, in one of your repos.

## Requirements

- Node 22 or newer
- [Claude Code](https://claude.com/claude-code) installed and logged in
- An account on your duckhunt instance
- Optional: [Codex or OpenCode](#other-agents), installed and logged in

One gotcha: if `ANTHROPIC_API_KEY` is set in the environment, Claude bills the API instead of using your subscription. Unset it for the daemon unless you want that.

## Setup

```sh
npx duckhunt-runner@latest setup
```

The guided setup asks five questions. It checks your requirements, pairs the machine with duckhunt (a browser window opens, you approve, and it comes back to the terminal by itself), maps the git repos it finds in a folder like `~/dev`, maps your AWS profiles, and offers to install the daemon as a service so it starts with your session.

Every question has a flag, so setup works in a script too: `--name`, `--repos`, `--no-repos`, `--no-aws`, `--service`, `--no-service`, `--yes`, `--no-browser`. Running it again is safe, and it's also how you move the service to a new version.

By hand, the same thing is three commands:

```sh
npx duckhunt-runner@latest login
npx duckhunt-runner@latest repos discover ~/dev
npx duckhunt-runner@latest start
```

## Commands

| Command | What it does |
| --- | --- |
| `setup` | The guided setup. `setup <url> --as <id>` sets a machine up for another platform. |
| `login` / `logout` | Pair or unpair this machine. |
| `start` | Run the daemon in the foreground. |
| `service install` / `remove` | Install the daemon as a service of your session, or remove it. |
| `repos` | Map git checkouts: `discover <dir>`, `list`, `add`, `remove`. |
| `prove` | Check agents' fixes with each repo's own tests: see [Checked fixes](#checked-fixes). |
| `aws` | Map AWS accounts to CLI profiles: `discover`, `add`, `list`, `remove`. |
| `resource` | The same maps by type, plus `resource check`. |
| `browser` | Manage saved browser sessions. |
| `platforms` | Manage other platforms. |
| `status` | Whether the daemon runs, this machine's kit, and what duckhunt knows about it. Run this first when something breaks. |
| `run "<prompt>"` | A local run, with no server. |
| `audit` | What ran on this machine. |
| `conformance` | Check that the installed Claude Code honours its sandbox. |
| `backends verify <codex\|opencode>` | Run the checks of [another agent](#other-agents) and print each one. |

## Configuration

Everything lives in `~/.duckhunt-runner.json`: the URL, your credential, the repo and AWS maps, and defaults like `model` and `maxConcurrent`. `DUCKHUNT_RUNNER_CONFIG` points at another file; `DUCKHUNT_RUNNER_HOME` moves the state directory (logs, the daemon lock, the audit, saved browser sessions).

The daemon rereads its config while it runs, so `login` and the maps take effect without a restart. Only one daemon per state directory; for a second account, give it its own config and home.

By default the daemon works one run at a time. Set `maxConcurrent` (up to 16) to run several in parallel; they share the same Claude plan limits.

## Permissions

A run started automatically is read-only: it can read files, search the web, and run read-only shell and AWS commands. A run born from an instruction of yours can also write inside duckhunt. A run born from a yes/no you confirmed can act outside duckhunt too, like commenting on the ticket. Anything that leaves duckhunt needs your yes to that specific action, and changing code or AWS resources is never part of it: a run proposes an edit conversation, which you review and launch.

Every conversation also has a profile. `read` gets the tools above. `edit` also gets Bash, Edit and Write, so it can commit, push or open a pull request when the prompt asks; it asks you to confirm your identity when it starts and when you reply. An autonomy level (`manual`, `auto` or `bypass`, set in duckhunt) controls how often it asks you for anything else. `bypass` never asks, so raise it deliberately.

A few boundaries worth knowing:

- The read-only shell is an allowlist pinned to specific commands (`git log`, `jq`, `aws describe-*`), so no wildcard lets a write through.
- Denied paths cover your credentials (`~/.aws`, `~/.ssh`) and the daemon's own state, including this machine's config file.
- Read runs can write Claude's own memory for the repo, which your later sessions there load. Settings → Agents turns that off.

Each conversation works in its own git worktree, cut from `origin/<branch>`, so it can't disturb your working copy. It survives between steps, so its edits are still there when you answer or follow up; the daemon cleans it up later, never when it holds uncommitted changes. In the conversation, `/` suggests your commands and skills, `@` suggests files, attachments travel with your message, and editing one of your earlier messages continues the conversation from there.

## Other agents

Claude Code is the default and runs every kind of run. A machine can also offer Codex and OpenCode, each off until you turn it on in the config:

```json
{
  "defaults": {
    "backends": {
      "codex": { "mode": "on" },
      "opencode": { "mode": "on" }
    }
  }
}
```

They use your own login and your default model, unless you pick another one in duckhunt. The run token never reaches either of them, and your credentials and the runner's state stay unreadable.

- **Codex** runs inside a named permission profile. Go and npm caches live in the run's own temporary folder, because your home is read-only to it. A Codex version this runner doesn't know yet is accepted only if it speaks the same protocol as a known one and passes every check; otherwise it stays off until a runner update. `"mode": "shadow"` only records what Codex would have been sent.
- **OpenCode** needs Linux and `bwrap`. It runs through its Agent Client Protocol server inside a bubblewrap guard, where the run sees only its own processes. Its sessions show up in your own OpenCode. The repo's OpenCode config is ignored, and the run's own rules go on top of yours.

### What is checked

The runner doesn't take an agent's word for its sandbox. It runs the installed binary against a set of checks (about a minute, no tokens spent) and announces only the guarantees whose checks pass for that exact binary. It repeats them by itself when the binary, or the code they test, changes. If something is missing, duckhunt shows the agent as not available on that machine and why. `duckhunt-runner backends verify codex` (or `opencode`) runs them by hand.

<!-- test/readme-guarantees.test.ts compares both tables with the code -->

| Guarantee | Id | Codex | OpenCode |
| --- | --- | --- | --- |
| The run's rules are fixed and nothing in your config or the repo loosens them | `closed_policy` | G6 | O1, O7 |
| Only the run's MCP servers load | `strict_mcp` | G7 | O2 |
| Another run can't get this run's token | `token_isolation` | G1, G3 | O3, O5 |
| Nothing else can take over the channel that controls the agent | `control_private` | G4 | O5 |
| Cancelling leaves no process behind | `process_contained` | G5 | O6 |
| The run token stays out of the agent's files, arguments and environment | `own_token_private` | G1 | O3 |
| It starts from the config the runner writes | `isolated_config` | G6, G7, G9 | O1, O2 |
| Your credentials can't be read | `secret_paths` | G2 | O4 |
| The agent's own login stays in its place | `own_credential_confined` | G2, G8 | no |
| A read run executes nothing from the repo | `no_repo_exec` | G16, G7, G9 | no |
| An edit run without push permission can't publish | `vcs_push_deny` | G17, G10 | no |
| No network when the run doesn't browse | `net_policy` | G10 | no |
| Subagents inherit the limits | `subagent_inherit` | no | no |

"No" means the runner has no check for it, so it doesn't promise it. Subagents are turned off in both. Neither agent is offered at all without the checks for resuming a session and exiting cleanly (G14 and G15 in Codex, O8 in OpenCode).

What a run needs depends on its kind. This is what each agent can take when all its checks pass; whether duckhunt sends it is up to your instance's admin:

| Run | Id | Codex | OpenCode |
| --- | --- | --- | --- |
| Edit conversation you watch | `attended_edit` | yes | yes |
| Read conversation | `attended_read` | yes | no |
| Unattended read run | `unattended_read` | yes | no |
| Unattended edit run | `unattended_edit` | yes | no |
| Investigation | `template` | no | no |

Investigations need a spending cap, and neither agent enforces one yet.

Codex reports tokens instead of dollars, so a platform with a `budgetUsdPerDay` is not offered Codex until you also give it a `tokensPerDay` (new tokens; cached ones don't count).

In both, a run with an AWS account gets that account's credentials in its environment while `~/.aws` stays out of reach, and `/` suggests your own skills (in OpenCode, your commands too). Browser sessions work in Codex, not in OpenCode.

## AWS accounts

A run carries the AWS account of its entry, and the daemon maps it to a profile you bound with `aws add` (or `aws discover`). An account this machine doesn't map simply fails, and the run says which account to map. Nothing falls back to your default profile unless you expose it:

```sh
duckhunt-runner resource add aws default <profile> [region]
```

A read run can list S3 but not read objects, because reading one needs a local file. To let it, opt in per account:

```sh
duckhunt-runner aws add 123456789012 myprofile eu-west-1 --s3-read acme-alb-logs/AWSLogs/
```

The run then gets one extra tool that streams at most 512 KB per call, never writes a local file, and shows the feed the object's key, never its content.

## Platforms

duckhunt is the built-in platform. Other platforms speak a small open protocol (`agent-runner/0`) and get their own credential, state directory and worktrees. Adding one:

```sh
duckhunt-runner login https://platform.example --as acme --name "Acme"
```

A new platform starts with nothing exposed: no shell, no edits, no resources. You expose what it may see in the config:

```json
{
  "platforms": {
    "acme": {
      "expose": { "repo": ["acme/api"] },
      "ceiling": { "shell": "read", "access": { "repo": "read" } },
      "slots": 1
    }
  }
}
```

A platform that can send work to several agents is also offered Codex, but only while it passes the checks for unattended reading and editing, and never if the platform has a `budgetUsdPerDay` without a `tokensPerDay`. OpenCode is only for duckhunt for now.

The `ceiling` is the most a platform can ever get; `slots`, `runsPerDay`, `budgetUsdPerDay` and `tokensPerDay` cap it within the machine. `status --platforms` and `audit` show what each one did.

## Browser sessions

A run can browse with a session you logged into yourself, your Jira or an admin console, without the agent ever seeing your password. The browser is [odysea](https://github.com/miermontoto/odysea), an MCP server you install separately:

```sh
npm i -g @miermontoto/odysea
duckhunt-runner browser login jira https://acme.atlassian.net --origin https://acme.atlassian.net
duckhunt-runner platforms expose duckhunt browser jira
```

The session lives in a vault on this machine. A run gets a copy of it filtered to the session's origins, and the copy dies with the step. Access is graded (`read`, `interact`, `full`): pick the lowest that does the job, because a session's cookies are as good as your login while they last.

## Local runs

`run` starts an agent on this machine with no server. You are the platform, and the answer goes to stdout:

```sh
duckhunt-runner platforms expose local repo acme/api
duckhunt-runner run --repo acme/api "why does the nightly import fail?"
```

Useful flags: `--profile read|edit`, `--model`, `--json`, `--wait <duration>`, and `--resume` to answer a question and continue. Anything beyond `read` is listed and asked on the terminal. Exit codes: `0` done, `1` failed, `2` blocked, `3` waiting for your answer, `64` usage error, `75` no free slot, `77` refused, `130`/`143` interrupted.

## Keeping it running

`service install` sets the daemon up as a systemd user unit on Linux or a launchd agent on macOS, pinned to the version that installed it, with your current PATH. Prefer your own unit? Pin the version yourself, and treat exit code 78 (the machine was unpaired; it needs a `login`, not a restart) as `RestartPreventExitStatus`.

duckhunt can update the machine for you: Settings → Agents offers the new version, the machine finishes its current runs and restarts on the new one. If the update fails, the old one keeps running. `"remoteUpdate": false` keeps updates manual.

`ctrl-c` stops every run in progress.

## Checked fixes

When an agent fixes an error and writes a test for it, the daemon can check the fix itself: the test must fail on the commit the agent started from and pass on the fix, and the rest of the tests must still pass. duckhunt shows the result under Insights, Fixes.

It is off until you turn it on for a repo, with one click on duckhunt or here:

```bash
duckhunt-runner prove                      # each repo, and the tests it recognises
duckhunt-runner prove on <workspace/slug>  # run them once, here, and turn it on if they work
duckhunt-runner prove off <workspace/slug>
```

It recognises vitest, jest, mocha, `node --test`, PHPUnit, Pest, pytest and `go test`, and installs dependencies from the lockfile. Everything runs in clean copies outside your checkout, and nothing is written to the repo. While it is on, tests an agent wrote run on this machine without asking you, so duckhunt has you confirm it's you before turning it on. The commands never come from duckhunt: it only sees the name of the tool, how many tests ran and whether they worked. When they don't, it also gets the line that explains why, without secrets or paths from your machine.

A missing or broken pnpm is replaced by the same version through npx, and git submodules come from the copy your checkout already has.

If yours aren't recognised, or need something first (a database, a build), write the commands in a file and pass it with `prove on <workspace/slug> --config <file.json>`. The same file committed to the repo as `.prove-fix.json` turns it on for the whole team:

```json
{
  "format": "junit",
  "cwd": ".",
  "prepare": [["npm", "ci"]],
  "test": ["npx", "vitest", "run", "--reporter=junit", "{file}"],
  "suite": ["npx", "vitest", "run", "--reporter=junit"]
}
```

`format` is `tap` or `junit`. The report is read from standard output, or from the file `{report}` names if a command uses it. `{file}` is the test to run.

## Troubleshooting

`status` first. It shows whether the daemon runs, this machine's kit, and what duckhunt last said about it. It never contacts the server.

The daemon checks your mapped repos every ten minutes and reports problems: a directory that went missing, an `origin` that moved, a duplicate clone. The machine's row in duckhunt lets you fix the map; nothing is removed on disk.

When the credential is rejected, because the machine was unpaired or its token expired, the daemon stops and exits with code 78 instead of retrying. `login` again.

## Extras

- The progress feed: while a run works, duckhunt gets what the agent says and one line per tool call, never file contents or command output. An edit conversation's turns also show their diff.
- Local merges: once an hour the daemon looks in your mapped clones, without fetching, for whether the commits your conversations left reached a trunk branch (`main`, `dev`, `staging`…) or were reverted there. duckhunt gets commit hashes, dates and that branch's name, never code or commit messages.
- `conformance claude_code` checks that the installed Claude Code honours its sandbox, spending no tokens.

## Licence

Copyright © 2026 miermontoto. Licensed under [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0/): free for noncommercial use, a separate licence for commercial. See [`LICENSE`](./LICENSE).
