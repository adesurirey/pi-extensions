# pi-extensions

Personal extensions for the [pi coding agent](https://pi.dev), packaged for
installation via the pi CLI:

```sh
pi install git:github.com/adesurirey/pi-extensions
```

Unpinned git sources are fetched and reset to the default branch on every pi
start and `/reload`, so a push here propagates to every laptop on its next
start.

## Extensions

### theme-sync

Follows the macOS system appearance (light/dark) and switches pi's theme
accordingly. Warp doesn't support the CSI ? 2031 dark/light notification
protocol, so pi's built-in "light/dark" auto mode never hears about appearance
changes under Warp — this extension polls macOS directly instead. Reuses the
existing `theme` setting; if it is a single theme name, it hints you to set a
pair like `"light/dark"`.

Commands:

- `/theme-sync` — show status
- `/theme-sync on|off` — enable/disable for this session

### warp-session-launcher

Lets the agent open a new, independent interactive pi session in a new Warp
tab, with a chosen model, thinking level, name and prompt. Warp's
`warp://action/new_tab` URI cannot run a command, so the extension writes a
single tab config (`~/.warp/tab_configs/pi_warp_session_launcher.toml`) and
opens it via `warp://tab_config/<name>`. Only registers inside Warp on macOS,
and never inside pi-subagents children.

Parameters are resolved, not guessed. Omitting `model` means *this* session's
model (never pi's global default, which is typically a cheap model at low
effort), and the approval dialog shows the values the new session will really
boot with, tagged with where each came from (`← this session`, `← pi settings`,
`← scoped model pin`). Thinking is resolved in order: the scoped model's pin,
the caller's level, `modelThinkingLevels[model]`, then `defaultThinkingLevel`,
and always checked against `getSupportedThinkingLevels(model)`: a level the
model cannot do is an error for the agent, and a clamped derived default is
reported as a note. Declining the dialog is not a dead end — the second step
offers "Reject with a note to the agent", and the note comes back in the tool
result as a correction, so the agent can relaunch once with the right
parameters. With a short scoped model list (`enabledModels` / `--models`), the
`model` parameter is an enum of exactly those refs; otherwise it is free text
with fuzzy "closest available" suggestions on a typo.

Every launched prompt ends with a "Your launcher" block naming the parent
session, so a child knows who it answers to. When `pi-intercom` is installed,
the block also carries the one crossing the human authorises —
`intercom({ action: "send", to: "<parent>", noWake: true, … })`, used only when
the human says "ask your parent" — and the launch result gives the launcher the
child's session id to answer with. `ask` is ruled out on purpose: it would let
the launcher reply without the human reading the question, and it blocks the
child. Without `pi-intercom` the block degrades to naming the launcher instead
of promising a tool the session does not have.

### warp-subagent-status

Keeps Warp showing the tab as active while pi-subagents async runs are
outstanding and the parent agent has settled. `@juicesharp/rpiv-warp` drives
Warp's badge/spinner off the agent-loop lifecycle only, so async subagent runs
make Warp emit `stop` + `idle_prompt` while work is still going. This
extension tracks the `subagent:async-started` / `subagent:async-complete`
events and re-emits rpiv-warp's own payload shapes until the last run
completes. Requires `npm:@juicesharp/rpiv-warp` to be installed.

### session-name-tool

Lets the agent rename the current session via a `set_session_name` tool,
wrapping pi's `setSessionName()`. pi has no built-in way for the agent itself
to rename a session, and skills that start from a Jira ticket want the session
named `NUM-8080-plan`-style at start, not LLM-generated.

Contract:

- Unnamed session → renamed directly.
- Already named (e.g. via `/name`) → the tool refuses and returns the current
  name; the agent asks the human and only retries with `force: true` on
  confirmation.
- Warp tab: pi core updates the title on rename, but rpiv-warp's spinner
  ticks a suffix captured at `agent_start` and pops the pre-rename title on
  `agent_end` — both clobber a mid-run rename ( `/name` works only because
  it's typed while idle). After a rename the extension re-asserts pi's title
  on `agent_end`, deferred past rpiv-warp's pop. During the run the spinner
  still shows the old suffix; it corrects when the turn completes.

Never registers inside pi-subagents children. The aircall-skills repo's
`investigate`, `implement`, `plan`, `release-microservice` and
`dual-investigate` skills call this tool.
