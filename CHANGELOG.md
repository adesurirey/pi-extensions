# Changelog

## [1.10.0]

- `warp-session-launcher` — add an `escalation` parameter, so the "Your launcher" block stops contradicting an orchestrator that launched the child. The block was written for the single-tab case and hardcoded all four parts of the contract — the human is first responder, `send` with `noWake`, never `ask` — which are all wrong when the launcher is a supervising session: `noWake` plus never-`ask` leaves the child queueing its question into a mailbox nobody reads until the orchestrator's next turn, a deadlock rather than a preference. `escalation: "launcher"` makes the calling session the first responder, has the child `ask` it, blocking, when it is blocked (falling back to `send` when the ask is refused or times out), and tells it the launcher escalates to the human itself. The launch result follows the mode: it now tells the launcher to answer asks with `reply` (`pending` when several children wait) instead of "it was told never to message you". `"user"` is the default and keeps today's block byte for byte; the mode is resolved like model and thinking, so the approval dialog shows it and the declined-note retry carries it.

## [1.9.1]

- `auto-session-name` — remove the unused `selection: "model"` path: the candidate lists, the select prompt, its parser and validators, and the `selection` and `maxTicketCandidates` settings that only it read. Ticket and verb always come from the deterministic first match, which is what every profile was running. Also drops the deferred `ui.setTitle` after a rename, dead now that the topic lands at the settle, after rpiv-warp has stopped its spinner: pi's own title write on the rename is the last one. 627 → 452 lines, same behaviour.

## [1.9.0]

- `auto-session-name` — add `{topic}` once, not on every settle. The topic was re-fetched at each settle while attempts remained, so a name could change three times in ten minutes (`num-8498` → `-bandwidth-purchase` → `-bandwidth-purchase-races` → `-bandwidth-ticket-rewrite`) and the retry budget was spent on successful renames instead of staying available for a failure. One refinement per session; after that the name is the human's, changed with `/rename-session` or `/name`. `maxAttempts` now bounds only retries of a failed call.

## [1.8.2]

- `auto-session-name` — never name an already-named session from a later prompt. The early step reused the refinement's ownership test, and refinement reassigns the provisional name, so after one refinement the next prompt renamed the session again: a `/model-pick` invocation, whose template text carries example ids (`NUM-123 NUM-124 NUM-125`), turned `num-8498-bandwidth-ticket-rewrite` into `num-123` at 624 s of a session that never recovered its name (the three refinement attempts were already spent). The early step now fires only when the session has no name, which also covers sessions launched with `--name` by an orchestrator.

## [1.8.1]

- `auto-session-name` — name a skill session that carries no ticket. The early step required a `{ticket}`, so `/investigate <slack url>` — a skill invocation whose prompt holds no ticket id — started anonymous and stayed that way for the whole run, even though `{verb}` alone says what kind of session it is. Any assembled provisional name is now used: with the verb alone the tab reads `⠴ - investigate - <repo>`, and the settle-time topic turns it into `investigate-<topic>`. A prompt with neither a ticket nor a mapped skill still waits for the topic, as before.

## [1.8.0]

- `auto-session-name` — name the session before the run starts: `{ticket}` from the human's prompt and `{verb}` from the skill it invokes need no model, so `implement NUM-8435` becomes `num-8435-implement` in ~50 ms. This is the only moment that lands in the Warp tab — @juicesharp/rpiv-warp captures the title suffix at `agent_start` and pushes it on the terminal's title stack, so a name set later is neither animated during the run nor restored after it. A skill session is one long run whose agent narrates nothing until its final report, so naming at settle left sessions anonymous for their whole life (measured: renamed at 291 s, 336 s and 906 s into sessions of 9 989 s, 1 100 s and 906 s). The settle-time topic call is unchanged and now adds `{topic}` to that provisional name; it may replace it and nothing else, so a name from `/name`, a skill or anything else still wins. `minTurns` now gates only that refinement: a session with no ticket and no skill has nothing to show until the topic decides, so it is named after its first exchange instead of waiting for six assistant turns.

## [1.7.0]

- `warp-unread` — new: `/unread` puts Warp's attention dot back on the current tab, so a half-read answer can be flagged and picked up later. Warp clears that dot when you navigate into a tab and offers no way back (no "mark as unread" action, no tab context-menu API), but a fresh OSC 777 `stop` notification re-creates it. Since an emit aimed at a focused tab is dropped silently while one aimed at an unfocused tab lights the dot (measured on Warp v0.2026.12.02 stable), the command schedules exactly one emit five seconds out: type it, switch away, come back to the dot. Nothing persists — no flag to clear, no state to inspect, and typing `/unread` again re-arms it; a real prompt inside the window cancels the pending emit. Payloads reuse rpiv-warp's builders, so the toast is byte-identical to the session's own `agent_end` notification. Warp shows one toast with the dot and offers no per-notification way to suppress it — `notifications.toast_duration_secs` is global, so silencing it silences every in-app toast — so this ships with the toast rather than flipping a setting behind your back.

## [1.6.1]

- `warp-session-launcher` — fix a crash at startup: `pi.getSettings()` is an action method and may not be called while extensions load, so reading the naming convention during tool registration aborted the whole extension load and pi refused to start. The base tool registers with the generic `name` description; the convention-based one is built at `session_start` and re-registered, the same override pattern the scoped-models variant already uses.

## [1.6.0]

- `warp-session-launcher` — launched sessions follow the `autoSessionName` naming convention: the `name` parameter's description is built from the settings key's `shape`, `fallbackShape`, `verbs` and `nameMaxLength` (the same config auto-session-name enforces), so the agent composing the name is taught the pattern — lowercase, hyphen-separated, verb from the allowed list — and the convention is edited in one place. Templates are embedded as-is, never as a hardcoded example, so a later settings change cannot contradict the prompt. Without the key, the previous generic description applies.

## [1.5.0]

- `auto-session-name` — `{ticket}` now comes only from the human: detection reads the user's own messages, skipping injected context (Basic Memory recall, hook blocks) and stripping expanded `<skill>…</skill>` bodies. The agent narrating "your NUM-7693 change" or reading a note titled `num-7910 …` used to define the session's ticket, so sessions where the human gave no id were named after someone else's ticket; they now get `fallbackShape` (`{verb}-{topic}`) as designed. Verified against the session history: three names that were wrong become right, every correct ticket survives.
- `auto-session-name` — new `selection` setting (`"rule"` default, `"model"`): in model mode the same side-model call also receives two closed candidate lists — the ticket ids the human typed (with context) and the skills invoked in order — and picks from them, so it can prefer the target ticket over one mentioned as prior art and can answer `NONE`. Code validates the choice against the candidate lists (an unknown id or a verb outside the `verbs` table is rejected and the rule result stands), so the model selects but never invents. `maxTicketCandidates` bounds the list (default 8).
- `auto-session-name` — `{verb}` now also reads the skill *invoked* in the human's message (`<skill name="…">`, pi's expansion of `/some-skill`), not just SKILL.md reads, so the session-defining skill outranks helper skills the agent loads later.
- `auto-session-name` — the topic validator strips ticket ids, so a ticket can only enter a name through the `{ticket}` slot.

## [1.4.3]

- `auto-session-name` — configurable `thinking` for the topic call (default "off"): the request goes out via the provider-neutral `streamSimple` path, where "off" maps to omitting the reasoning option, which the OpenAI-compatible adapters turn into an explicit reasoning-off request (previously the level was implicit — omitting the option had the same effect, but only by adapter convention, and the session's `modelThinkingLevels` pin never applied here).

## [1.4.2]

- `auto-session-name` — fix the verb (and ticket) being lost in any session longer than the model excerpt: skill and ticket detection ran over the truncated tail sent to the model, so a skill invoked at session start (e.g. `/skill:investigate`) never reached the name. Detection now runs over the full transcript; only the topic prompt sees the excerpt. The verb is also the first invoked skill that maps to a slug — the session-defining one — instead of the last, so a helper skill the agent loads mid-session (e.g. aircall-metabase) cannot displace it.

## [1.4.1]

- `auto-session-name` — survive session invalidation: a reload, `/new` or session disposal while the side-model call is in flight used to throw on the post-call rename and silently burn one of the retry attempts. Failed attempts are now refunded on staleness and retried free on the next settle, post-await code never touches a possibly-stale ctx unguarded, and configuration warnings (missing model, no auth) are shown once instead of being dead code.

## [1.4.0]

- `auto-session-name` — names unnamed sessions automatically after enough transcript exists for a relevant name, using a cheap configurable side model for the topic while the name shape is assembled deterministically in code ({ticket} from a regex, {verb} from the invoked skill, validated truncation). Costs the session neither a turn nor latency: it fires on `agent_settled`, fire-and-forget. Inert until an `autoSessionName.model` is configured in settings, so defaults impose nobody's conventions; shape, ticket pattern and verb map are settings (`autoSessionName` key, global and project). Only ever renames unnamed sessions — manual `/name` and any other naming always wins.

## [1.3.0]

- `warp-session-launcher` — every launched prompt ends with a "Your launcher" block: the parent session's name and id, so a child knows who to escalate to. With `pi-intercom` installed it also carries the exact `send` call (`noWake: true`, never `ask`) and the rule that the child only escalates when the human says so; the launch result now returns the child's session id with the matching way to answer it. Replaces the manual clipboard relay between a launcher session and the sessions it launched.

## [1.2.0]

- `warp-session-launcher` — decline with a note: after "No", a second dialog offers "Reject with a note to the agent", and the note returns in the tool result as a correction the agent retries once with, instead of a dead-end boolean.
- `warp-session-launcher` — resolve and show the effective parameters. An omitted `model` means this session's model, not pi's global default; `thinking` resolves through the scoped pin, the caller's level, `modelThinkingLevels`, then `defaultThinkingLevel`, and the preview tags each value with its origin.
- `warp-session-launcher` — validate `thinking` against `getSupportedThinkingLevels(model)`: an explicitly unsupported level is an error listing what the model supports; a clamped derived default is reported as a note.
- `warp-session-launcher` — constrain the `model` parameter to the session's scoped models when the list is short (`≤ 24`), and replace the whole-catalogue error dump with fuzzy "closest available" suggestions plus the caller's model.
- `warp-session-launcher` — `promptGuidelines` telling the agent to inherit model/thinking unless asked otherwise, never invent model ids, and treat a decline-with-note as the correction.

## [1.1.1]

- `session-name-tool` — re-assert pi's tab title on `agent_end` after a rename, so the Warp tab reflects it despite rpiv-warp's spinner suffix (captured at `agent_start`) and title pop clobbering mid-run renames.

## [1.1.0]

- `session-name-tool` — let the agent rename the current session (`set_session_name` tool); refuses on an existing name so the agent asks the human first.

## [1.0.0]

Initial release.

- `theme-sync` — follow macOS light/dark appearance and switch pi's theme
- `warp-session-launcher` — open new pi sessions in new Warp tabs from the agent
- `warp-subagent-status` — keep Warp's active indicator honest while async subagents run

## [1.0.4]

- Reference rpiv-warp helpers through `node_modules` file paths — package-root imports lose named exports under jiti.

## [1.0.3]

- Import rpiv-warp helpers from the package root — its exports map blocks subpath imports like `@juicesharp/rpiv-warp/payload.ts`.

## [1.0.2]

- Also convert the `payload.ts` import to the package specifier (missed in 1.0.1).

## [1.0.1]

- Fix `warp-subagent-status` to import `@juicesharp/rpiv-warp` by package name and declare it as a dependency, so the package loads from any install location (git cache, npm, local).
