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
tab, with a chosen model, thinking level, escalation, name and prompt. Warp's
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

The `name` parameter teaches the calling agent the naming convention rather
than reshaping anything in code: its description is assembled from the
`autoSessionName` settings key (`shape`, `fallbackShape`, `verbs`,
`nameMaxLength`) — the same config `auto-session-name` enforces — so the
pattern lives in one place. Templates are shown as-is, never with a hardcoded
example, so updating the settings re-teaches every new session without stale
prompts. Without the key, a generic description applies.

Every launched prompt ends with a "Your launcher" block naming the parent
session, so a child knows who it answers to. `escalation` decides the rest of
the contract, and defaults to the single-tab case:

- `"user"` — the human is the first responder: report blockers in the tab and,
  when they say "ask your parent", `intercom({ action: "send", to: "<parent>",
  noWake: true, … })`. `ask` is ruled out on purpose here: it would let the
  launcher reply without the human reading the question, and it blocks the
  child.
- `"launcher"` — the calling session is the first responder, for a child
  launched as a worker whose questions the launcher has the context to answer.
  The child uses `intercom({ action: "ask", to: "<parent>", … })` when it is
  blocked, falls back to `send` if the ask is refused or times out, and
  escalates no further: the launcher escalates to the human itself.

The launch result follows the same mode: with `"user"` it tells the launcher
when it may message the child, with `"launcher"` it tells it to answer the
child's asks with `reply` (`pending` when several children wait). The mode is
resolved like model and thinking, so the approval dialog shows it and the
declined-note retry carries it. Without `pi-intercom` the block degrades to
naming the launcher instead of promising a tool the session does not have.

How to ask for one — the phrasing carries the parameters:

- A fresh tab you drive yourself: *"spin up a new session for NUM-123 and fix
  the flaky test"* — `escalation` stays `user`.
- Workers the current session supervises: *"launch three sessions on X, Y and Z
  that escalate to you, not to me"* — it passes `escalation: "launcher"`, and
  those tabs ask it instead of you.
- Another model or effort: add *"on sonnet at high effort"* to either.
- Another directory: add *"in ~/code/aircall/core/numbers"*.
- A launch you want changed: decline with "Reject with a note to the agent" and
  say what to change; it relaunches once with your correction.

One call opens one tab; every launch is approved by you first, and the dialog
shows the model, thinking level and escalation it would really use.

### warp-subagent-status

Keeps Warp showing the tab as active while pi-subagents async runs are
outstanding and the parent agent has settled. `@juicesharp/rpiv-warp` drives
Warp's badge/spinner off the agent-loop lifecycle only, so async subagent runs
make Warp emit `stop` + `idle_prompt` while work is still going. This
extension tracks the `subagent:async-started` / `subagent:async-complete`
events and re-emits rpiv-warp's own payload shapes until the last run
completes. Requires `npm:@juicesharp/rpiv-warp` to be installed.

### warp-unread

Puts Warp's unread dot back on the tab you are in, so a half-read answer can be
picked up later. That dot is Warp's own notification state: navigating into a
tab clears it, and Warp ships no "mark as unread" action and no extension API
for the tab context menu.

`/unread` schedules exactly one `stop` notification, five seconds out — the
one the session already earned, rebuilt from its last exchange. The delay is
the whole trick. Measured on Warp v0.2026.12.02 (stable):

- an emit while the tab is **focused** is dropped silently — no toast, no dot;
- an emit while the tab is **not focused** lights the dot.

Because the command is typed in the very tab being flagged, the emit has to
land after you have left it. So: type `/unread`, switch away, the dot is there
when you look back; Warp clears it when you navigate in, and typing `/unread`
again is all it takes to get it back. Nothing persists — no flag to clear, no
state to check. Typing a real prompt inside the five-second window cancels the
pending dot, since you clearly stayed.

Payloads come from rpiv-warp's own builders and OSC transport, so the toast is
byte-identical to the one the session emits at `agent_end`. Requires
`npm:@juicesharp/rpiv-warp`.

Warp shows one toast alongside the dot, and nothing in the OSC 777 payload can
suppress it. The only lever is `notifications.toast_duration_secs` in
`~/.warp/settings.toml`, which is **global**: set to `0` it silences every
in-app toast in Warp (verified — the dot still lands, and desktop notifications
still arrive when Warp is in the background), including the one telling you a
real agent finished while you were elsewhere. Left at its default here on
purpose; flip it to `0` if you would rather have dots only.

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

### auto-session-name

Names unnamed sessions automatically, so skills don't have to. It runs in two
steps, because the two halves of a name have different timing:

1. **Before the run starts** (`before_agent_start`): `{ticket}` comes from the
   human's own prompt and `{verb}` from the skill that prompt invokes, so the
   slots that need no model are set immediately — `implement NUM-8435` becomes
   `num-8435-implement` in about 50 ms, and a skill invocation with no ticket
   still yields its verb (`investigate`, in the session that prompted this).
   No model call, no waiting; only a prompt with neither a ticket nor a mapped
   skill leaves the name empty. Only an **unnamed** session is named here: a name
   from `/name`, from a launcher or orchestrator, from a skill, or from this
   extension's own refinement is never replaced from a later prompt.
   This is also the only moment that lands: @juicesharp/rpiv-warp captures the
   title suffix at `agent_start` and animates it for the whole run, so a name
   set later is neither shown while the run lasts nor restored when it ends. A
   skill session is one long run whose agent narrates nothing until its final
   report, which is why naming at settle left sessions anonymous for their
   whole life — measured at 291 s, 336 s and 906 s into sessions lasting
   9 989 s, 1 100 s and 906 s.
2. **At the settle** (`agent_settled`, fire-and-forget): a cheap configurable
   side model adds `{topic}`, the one slot the prompt cannot supply. This step
   may replace the provisional name and nothing else, and costs the session
   neither a turn nor latency. `minTurns` applies only when a provisional name
   exists — with a name already on the tab the topic may wait for the transcript
   that makes it good, while a session with no ticket and no skill (a plain
   chat) is named after its first exchange, where the subject is the human's own
   prompt. Both visible in the tab: the early name before `agent_start`, the
   topic once the spinner has stopped.
   It runs **once**: the name does not move under you as the work evolves, and
   changing it afterwards is the human's call (`/rename-session`, `/name`).
   `maxAttempts` therefore bounds only retries of a failed call.

The name shape is never trusted to the model. Code assembles it from slots:

- `{ticket}` — a ticket **the human named in their own messages**, first match
  of a configurable regex. Never from the agent's narration or tool calls (an
  agent that reads a memory note or a git log mentions other people's tickets),
  never from injected context (Basic Memory recall, hook blocks), and never
  from expanded `<skill>…</skill>` bodies, which carry example ids.
- `{verb}` — the slug for the session-defining skill: the one invoked in the
  human's message (`<skill name="…">`, `/skill:`), else the first skill loaded
  by a read of `skills/<name>/SKILL.md`, mapped through the `verbs` table.
- `{topic}` — the only model-generated slot: 2-3 lowercase words naming the
  dominant subject. A validator reshapes the reply (lowercase ASCII,
  hyphen-separated, whole-word truncation, ticket ids stripped), so a bad
  response degrades the topic, never the shape.

Both detections read the **full transcript**, never the truncated excerpt the
model sees (that is why a skill invoked at session start still reaches the
name): the ticket within the human's messages, the verb across all of them.

Config lives in the `autoSessionName` settings key (global and project
settings merge, like any pi setting). Defaults are deliberately generic and
the extension is **inert until `model` is configured** — installing this repo
never imposes anyone's conventions:

```jsonc
// ~/.pi/agent/settings.json (or project settings)
"autoSessionName": {
  "model": "llmgateway/together-ai/glm-5.3-flash", // required to activate
  "thinking": "off",        // reasoning for the topic call; "off" sends an explicit reasoning-off request
  "minTurns": 6,            // assistant turns before the topic call fires *when a provisional name exists*; an unnamed session waits for one
  "maxAttempts": 3,         // retries of a failed call; a successful rename happens once
  "transcriptMaxLength": 6000,
  "shape": "{ticket}-{topic}-{verb}",       // used when a ticket matches
  "fallbackShape": "{topic}-{verb}",        // used when no ticket matches
  "ticketPattern": "\\bnum-\\d+\\b",        // lowercase into {ticket}
  "topicMaxLength": 25,
  "nameMaxLength": 50,
  "verbs": { "plan": "plan", "implement": "implement", "investigate": "investigate", "dual-investigate": "dual-investigate" }
}
```

Guards:

- Only renames **unnamed** sessions, or replaces the provisional name it set
  itself; a name from `/name`, a skill or anything else always wins. The name
  is re-checked after the model call, so a manual rename mid-flight is never
  overwritten.
- Bounded retries: model-call failures retry on later settles up to
  `maxAttempts`, then the provisional name stays.
- Never registers inside pi-subagents children.

Warp tab: the tab shows the provisional name for the whole run, because the
name exists before `agent_start` (see step 1). The topic added at settle is
written by pi while rpiv-warp's spinner is already stopped, so it shows up too.
A rename from anywhere else (the `/rename-session` skill, `set_session_name`)
still only lands on the next run — rpiv-warp re-reads the session name only
when it starts its spinner, a gap being fixed upstream; `session-name-tool`
keeps its `agent_end` re-assert for that case.
