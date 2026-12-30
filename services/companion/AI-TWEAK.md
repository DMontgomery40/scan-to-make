# Model access and the sealed call (KAN-183)

The companion has one model setting. Design passes, filament label reading and
Settings' **Connected** check all use it. `src/ai-tweak.ts` signs in the chosen
CLI and makes the one tiny sealed call behind that check.

## Model access

The companion has one setting, `ModelAccess` (journey.md §3.6). The Mac app sets
it in the companion's environment and puts any key in an environment variable
that it names. Keys are never written to disk or to the manifest.

| `SCAN_TO_MAKE_AI_ACCESS` | Runs | Signs in with |
| --- | --- | --- |
| `none` (default) | nothing; the step is skipped | — |
| `claude-code` | the user's own `claude -p` | the user's Claude Code login |
| `codex-cli` | the user's own `codex exec` | the user's Codex login |
| `antigravity-cli` | the user's own `agy` CLI | the user's Antigravity login |
| `api` + `SCAN_TO_MAKE_AI_PROVIDER=anthropic` | `claude -p` | the key in `SCAN_TO_MAKE_AI_KEY_ENV` |
| `api` + `SCAN_TO_MAKE_AI_PROVIDER=openai` | `codex exec` | the key in `SCAN_TO_MAKE_AI_KEY_ENV` |
| `endpoint` + `SCAN_TO_MAKE_AI_ENDPOINT` | `codex exec` against that URL | optional key in `SCAN_TO_MAKE_AI_KEY_ENV` |

- **Other settings:**
  - `SCAN_TO_MAKE_AI_MODEL` (Claude: `claude-opus-5-5`; Codex: `gpt-6-astra`; Antigravity: `loginModel('antigravity-cli').model`);
  - `SCAN_TO_MAKE_AI_EFFORT` (reasoning effort for Claude Code, Anthropic API, and Codex; default `xhigh`);
  - `SCAN_TO_MAKE_AI_TIMEOUT_MS` (default and maximum 30 minutes per attempt).
- **Executables:**
  - `SCAN_TO_MAKE_CLAUDE_PATH` and `SCAN_TO_MAKE_CODEX_PATH`. Without them, the CLI looks on `PATH`, `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. If the selected CLI isn't in any of those, it reads the `PATH` the user's login shell builds (`$SHELL -ilc`, then the account's shell, then `/bin/zsh` on macOS, then `launchctl getenv PATH`), the way T3 Code finds CLIs from a GUI process. Only that `PATH` is kept; nothing else from the shell reaches a run.
  - `SCAN_TO_MAKE_CAPTURE_PYTHON` turns HEIC photos into JPEG, and its `bin` directory is on the agent's `PATH`.
- **Endpoints:** an endpoint must speak the OpenAI Responses API, because Codex 0.166 no longer accepts `wire_api = "chat"`.
- **Invalid settings:** an unknown kind, a malformed model name or a URL with embedded credentials fails closed.

## Sealing

The call gets a fresh, empty temporary folder.

**Claude Code** runs as:

```
claude -p "Reply with the single word OK." --model <model> --effort <effort> --dangerously-skip-permissions --setting-sources ''
  --settings '{"disableAllHooks":true,"autoMemoryEnabled":false,"enabledPlugins":{}}'
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' --output-format stream-json --verbose
```

The settings are inline JSON, so no path appears in its arguments. It also gets
`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and
`ENABLE_CLAUDEAI_MCP_SERVERS=false`. These keep the user's CLAUDE.md, rules,
memory, hooks, plugins and MCP servers out of the run without signing it out.
(`--bare` would drop the subscription login.)

**Codex** runs as:

```
codex exec "Reply with the single word OK." --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -o <file>
```

It runs with a fresh `CODEX_HOME` that holds only:

- a copy of the user's `auth.json`;
- a `config.toml` with the model, the effort, and the user's ChatGPT apps, plugins and memories turned off.

Codex's built-in system skills remain, as Claude Code's bundled skills do.

Codex also gets a private, empty `HOME`, because Codex finds user skills
(`~/.agents/skills`) and shell profiles through `HOME`. Its sign-in is read
from the user's real home before the run.

If Codex refreshes its sign-in during the run, the refreshed `auth.json` is
written back to the user's file. That happens only if the user's file is
unchanged since the copy; otherwise the conflict is recorded. The copy is
deleted afterwards.

**Both CLIs** get an environment built from scratch:

- `HOME`, `USER`, `LOGNAME`, `LANG`, `SHELL`. `USER` and `LOGNAME` come from the account database when the companion's environment lacks them, as a LaunchAgent's does: Claude Code finds its keychain login by account name, and reported "Not logged in" without it (KAN-199);
- a `PATH` holding the CLI's own directory and the system directories, followed by the login shell's `PATH` when the CLI was found only there (so a `#!/usr/bin/env node` CLI finds the profile's `node`);
- a private `TMPDIR`;
- `CLAUDE_CONFIG_DIR` if the user sets one;
- the one key that the access kind needs.

Nothing else from the companion's environment is passed on. An inherited
`ANTHROPIC_API_KEY` would otherwise move a subscription run onto API billing.

Claude Code keeps the user's real `HOME`, because its sign-in lives there. Its
Bash tool therefore still starts from the user's shell configuration.

stdin is closed. The prompt is passed as the argument and nowhere else.

The sealing controls what the agent is *told*, not what it can reach.

## Sign-in check

Before the prompt, an attempt asks the subscription CLI itself, using the sealed
run's environment and folder: `claude auth status` for `claude-code` and
`codex login status` for `codex-cli`. Claude counts as signed in by T3 Code's
rule: a provider other than first-party, a login method, a token or key source,
an email or a subscription. An explicit "not signed in" ends the attempt as
`auth-failed` and sends no prompt. Unreadable output falls through to the real
call, which still has to answer `OK` for the Mac app to show Connected.

## GUI session

Claude Code reads its subscription login from the macOS login keychain. That
keychain is locked to SSH and background sessions, where Claude Code reports
"Not logged in". For `claude-code`, an attempt first checks
`launchctl managername`. Outside an `Aqua` session, the attempt ends as
`needs-gui-session` without starting the CLI.

The companion's LaunchAgent and the Mac app's agent both run in the user's GUI
session. The Codex, API and endpoint routes do not need one.

## Supervision and limits

- **Process groups:** each CLI runs in its own process group.
- **Leftover processes:** descendants are tracked by parent links while the CLI runs, and by a per-attempt environment marker that every descendant inherits. Workers that call `setsid`, or are reparented after their parent exits, are therefore still found.
- **When attempts stop:** on a timeout or cancellation, every tracked process gets SIGTERM, then SIGKILL three seconds later. When the CLI exits, anything left behind is killed straight away, including a worker that still holds the CLI's output pipes.
- **Limits:** the transcript, the error log, and the workspace's byte and file counts are all bounded. Exceeding a limit stops the attempt.
- **Clean-up:** the sealed folder and the private `CODEX_HOME` are deleted afterwards.

## Outcome

`checkModelAccess(options)` reports `ok`, or why not: `failed` (the CLI is
missing or exited with an error), `auth-failed` (not signed in, or the key was
rejected), `needs-gui-session` (above), `timed-out` or `cancelled`.

A Claude session file is moved out of `~/.claude/projects`, so sealed calls
don't appear in the user's Claude Code history.
