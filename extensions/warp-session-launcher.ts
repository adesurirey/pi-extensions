/**
 * warp-session-launcher: lets the agent open a new, independent interactive Pi
 * session in a new Warp tab, with a chosen model, thinking level, name and prompt.
 *
 * How it works: Warp's `warp://action/new_tab` URI cannot run a command, so we
 * write a single Tab Config (~/.warp/tab_configs/pi_warp_session_launcher.toml,
 * overwritten on every launch) and open it via `warp://tab_config/<name>`.
 * The prompt lives in the OS temp dir and is read with `$(cat …)` so arbitrary
 * text survives shell quoting. Nothing needs cleaning up.
 *
 * The approval dialog shows the *effective* model and thinking level, always
 * resolved and passed explicitly: a launch that omits them would otherwise
 * quietly boot on pi's global default (a cheap model at low effort) instead of
 * the calling session's model. When the human declines, they can leave a note
 * that comes back to the agent as a correction to retry with.
 *
 * Only registers inside Warp on macOS, and never inside pi-subagents children.
 * Not related to the npm `rpiv-warp` package (Warp notifications).
 *
 * Naming: the tool writes no names itself — the calling agent composes the
 * `name`. Its parameter description is built from the `autoSessionName`
 * settings key (shape, fallbackShape, verbs), the same convention
 * auto-session-name enforces, so the pattern lives in one place. Without that
 * key the generic description applies. Examples are deliberately absent: a
 * hardcoded one would contradict a later settings change.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { clampThinkingLevel, getSupportedThinkingLevels, StringEnum, Type, type Api, type Model } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

const TOOL_NAME = "warp_launch_session";
const TAB_CONFIG_NAME = "pi_warp_session_launcher";
const TAB_CONFIG_PATH = path.join(os.homedir(), ".warp", "tab_configs", `${TAB_CONFIG_NAME}.toml`);
// Warp reads the Tab Config while handling the URI; hold the file this long before another launch may overwrite it.
const TAB_CONFIG_HOLD_MS = 1500;
const PROMPT_PREVIEW_CHARS = 400;
// Above this many models the parameter reads better as free text: the enum would bloat the request.
const MAX_MODEL_ENUM = 24;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * Who the launched session answers to. `user` keeps the human as first
 * responder; `launcher` hands that role to the calling session, for a child
 * launched as a worker whose questions the launcher has the context to answer.
 */
const ESCALATION_MODES = ["user", "launcher"] as const;
type Escalation = (typeof ESCALATION_MODES)[number];
const DEFAULT_ESCALATION: Escalation = "user";

/** Where a launch parameter came from, shown next to it in the preview. */
type Origin = "agent" | "caller" | "settings" | "scoped" | "default" | "none";

const ORIGIN_LABELS: Record<Origin, string> = {
	agent: "",
	caller: "  ← this session",
	settings: "  ← pi settings",
	scoped: "  ← scoped model pin",
	default: "  ← default",
	none: "",
};

const DECLINE_WITH_NOTE_OPTION = "Reject with a note to the agent";
const DECLINE_OPTION = "Decline without a note";

/** The slice of pi's settings the launcher reads, all optional. */
type LaunchSettings = {
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ThinkingLevel;
	modelThinkingLevels?: Record<string, ThinkingLevel>;
};

/** The naming convention shared with auto-session-name, from its settings key. */
type NameConvention = {
	shape?: string;
	fallbackShape?: string;
	verbs?: Record<string, string>;
	nameMaxLength?: number;
};

/** The convention only exists when at least one template is configured. */
function nameConvention(pi: ExtensionAPI): NameConvention | undefined {
	const read = (pi as { getSettings?: () => Record<string, unknown> }).getSettings;
	const config = read?.call(pi)?.autoSessionName as NameConvention | undefined;
	return config?.shape || config?.fallbackShape ? config : undefined;
}

/**
 * The `name` parameter's description, built from the configured convention so
 * a settings change re-teaches the agent at the next session start. With no
 * convention configured, the generic description stands.
 */
function nameParameter({ convention }: { convention: NameConvention | undefined }) {
	if (!convention) {
		return Type.String({
			description:
				"Short, descriptive session display name (e.g. 'NUM-123 refactor auth'). Always choose one yourself.",
		});
	}
	const templates = [convention.shape, convention.fallbackShape].filter((t): t is string => Boolean(t));
	const parts = [
		`Session display name assembled from the naming convention: ${templates.join(" with a ticket, or ")} without a ticket.`,
		"All lowercase, hyphen-separated; fill the slots literally and drop a slot — together with its hyphen — when it has no value.",
		"{ticket} is the ticket id in lowercase.",
	];
	if (templates.some((t) => t.includes("{verb}"))) {
		const verbs = [...new Set(Object.values(convention.verbs ?? {}))];
		parts.push(verbs.length ? `{verb} is exactly one of: ${verbs.join(", ")}.` : "{verb} has no allowed values: omit the slot.");
	}
	parts.push("{topic} is 2-3 words naming the dominant subject, in the user's own phrasing when there is one.");
	if (convention.nameMaxLength) parts.push(`Never exceed ${convention.nameMaxLength} characters in total.`);
	parts.push("Choose the slot values yourself; never copy a template verbatim.");
	return Type.String({ description: parts.join(" ") });
}

function isInsideWarpOnMac(): boolean {
	return process.platform === "darwin" && process.env.TERM_PROGRAM === "WarpTerminal";
}

function isSubagentChild(): boolean {
	return Boolean(process.env.PI_SUBAGENT_CHILD);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

// JSON string escapes (\" \\ \n \uXXXX) are valid TOML basic-string escapes.
const tomlString = (value: string): string => JSON.stringify(value);

const modelRef = (model: Model<Api>): string => `${model.provider}/${model.id}`;

function launchSettings(pi: ExtensionAPI): LaunchSettings {
	const read = (pi as { getSettings?: () => LaunchSettings }).getSettings;
	return read?.call(pi) ?? {};
}

function editDistance(a: string, b: string): number {
	const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
	for (let j = 1; j <= b.length; j += 1) rows[0][j] = j;
	for (let i = 1; i <= a.length; i += 1) {
		for (let j = 1; j <= b.length; j += 1) {
			const substitute = rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
			rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, substitute);
		}
	}
	return rows[a.length][b.length];
}

function suggestModelRefs({
	query,
	available,
	limit = 3,
}: {
	query: string;
	available: readonly Model<Api>[];
	limit?: number;
}): string[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const threshold = Math.min(4, Math.max(2, Math.ceil(needle.length / 3)));
	return available
		.map((model) => {
			const ref = modelRef(model).toLowerCase();
			const id = model.id.toLowerCase();
			const distance = Math.min(editDistance(needle, ref), editDistance(needle, id));
			const contained = ref.includes(needle) || id.includes(needle) ? -2 : 0;
			return { ref: modelRef(model), score: distance + contained };
		})
		.filter((candidate) => candidate.score <= threshold)
		.sort((a, b) => a.score - b.score)
		.slice(0, limit)
		.map((candidate) => candidate.ref);
}

function unknownModelMessage({ ctx, requested }: { ctx: ExtensionContext; requested: string }): string {
	const suggestions = suggestModelRefs({ query: requested, available: ctx.modelRegistry.getAvailable() });
	const current = ctx.model ? modelRef(ctx.model) : undefined;
	return [
		`Unknown or unavailable model "${requested}".`,
		suggestions.length > 0 ? `Closest available: ${suggestions.join(", ")}.` : undefined,
		current ? `This session is running ${current}; omit "model" to inherit it.` : undefined,
	]
		.filter((part): part is string => Boolean(part))
		.join(" ");
}

function findModel({ ctx, requested }: { ctx: ExtensionContext; requested: string }): Model<Api> {
	const available = ctx.modelRegistry.getAvailable();
	const slash = requested.indexOf("/");
	if (slash > 0) {
		const provider = requested.slice(0, slash);
		const id = requested.slice(slash + 1);
		const exact = available.find((m) => m.provider === provider && m.id === id);
		if (exact) return exact;
	}
	const byId = available.filter((m) => m.id === requested);
	if (byId.length === 1) return byId[0];
	if (byId.length > 1) {
		throw new Error(`Ambiguous model "${requested}": ${byId.map(modelRef).join(", ")}. Pass it as "provider/id".`);
	}
	throw new Error(unknownModelMessage({ ctx, requested }));
}

function defaultModelFromSettings({
	ctx,
	settings,
}: {
	ctx: ExtensionContext;
	settings: LaunchSettings;
}): Model<Api> | undefined {
	const id = settings.defaultModel;
	if (!id) return undefined;
	const available = ctx.modelRegistry.getAvailable();
	const provider = settings.defaultProvider;
	const withProvider = provider ? available.find((m) => m.provider === provider && m.id === id) : undefined;
	return withProvider ?? available.find((m) => m.id === id);
}

function scopedThinkingPin({ ctx, model }: { ctx: ExtensionContext; model?: Model<Api> }): ThinkingLevel | undefined {
	if (!model) return undefined;
	return ctx.scopedModels.find((scoped) => scoped.model.provider === model.provider && scoped.model.id === model.id)
		?.thinkingLevel;
}

function resolveThinking({
	ctx,
	settings,
	model,
	modelOrigin,
	requested,
	notes,
}: {
	ctx: ExtensionContext;
	settings: LaunchSettings;
	model?: Model<Api>;
	modelOrigin: Origin;
	requested?: ThinkingLevel;
	notes: string[];
}): { thinking?: ThinkingLevel; thinkingOrigin: Origin } {
	const supported: readonly ThinkingLevel[] = model ? getSupportedThinkingLevels(model) : THINKING_LEVELS;

	// An explicit level the model cannot do is a mistake worth reporting, not something to silently clamp.
	if (requested) {
		if (model && !supported.includes(requested)) {
			throw new Error(
				`Thinking level "${requested}" is not supported by ${modelRef(model)}. Supported: ${supported.join(", ")}.`,
			);
		}
		return { thinking: requested, thinkingOrigin: "agent" };
	}

	const candidates: Array<{ level?: ThinkingLevel; origin: Origin }> = [
		{ level: scopedThinkingPin({ ctx, model }), origin: "scoped" },
		{ level: modelOrigin === "caller" ? ctx.thinkingLevel : undefined, origin: "caller" },
		{ level: model ? settings.modelThinkingLevels?.[modelRef(model)] : undefined, origin: "settings" },
		{ level: settings.defaultThinkingLevel, origin: "settings" },
	];
	const chosen = candidates.find((candidate) => candidate.level !== undefined);
	if (!chosen?.level) return { thinking: undefined, thinkingOrigin: "none" };

	if (model && !supported.includes(chosen.level)) {
		const clamped = clampThinkingLevel(model, chosen.level);
		notes.push(`"${chosen.level}" thinking is not supported by ${modelRef(model)}; launched with "${clamped}".`);
		return { thinking: clamped, thinkingOrigin: chosen.origin };
	}
	return { thinking: chosen.level, thinkingOrigin: chosen.origin };
}

type Launch = {
	model?: Model<Api>;
	modelOrigin: Origin;
	thinking?: ThinkingLevel;
	thinkingOrigin: Origin;
	escalation: Escalation;
	escalationOrigin: Origin;
	notes: string[];
};

/**
 * Resolve the parameters the child session will actually boot with: an omitted
 * model means "this session's model", never pi's global default, and every
 * value is validated against what the model supports.
 */
function resolveLaunch({
	ctx,
	settings,
	requested,
}: {
	ctx: ExtensionContext;
	settings: LaunchSettings;
	requested: { model?: string; thinking?: ThinkingLevel; escalation?: Escalation };
}): Launch {
	const notes: string[] = [];
	let model: Model<Api> | undefined;
	let modelOrigin: Origin = "none";
	if (requested.model) {
		model = findModel({ ctx, requested: requested.model });
		modelOrigin = "agent";
	} else if (ctx.model) {
		model = ctx.model;
		modelOrigin = "caller";
	} else {
		model = defaultModelFromSettings({ ctx, settings });
		modelOrigin = model ? "settings" : "none";
	}

	const { thinking, thinkingOrigin } = resolveThinking({
		ctx,
		settings,
		model,
		modelOrigin,
		requested: requested.thinking,
		notes,
	});
	const escalationOrigin: Origin = requested.escalation ? "agent" : "default";
	return {
		model,
		modelOrigin,
		thinking,
		thinkingOrigin,
		escalation: requested.escalation ?? DEFAULT_ESCALATION,
		escalationOrigin,
		notes,
	};
}

async function resolveCwd({ ctx, cwd }: { ctx: ExtensionContext; cwd?: string }): Promise<string> {
	const expanded = cwd?.replace(/^~(?=$|\/)/, os.homedir());
	const resolved = path.resolve(ctx.cwd, expanded ?? ".");
	const stat = await fs.stat(resolved).catch(() => undefined);
	if (!stat?.isDirectory()) throw new Error(`Working directory does not exist: ${resolved}`);
	// Real path, because pi groups sessions by its process.cwd() (e.g. /tmp -> /private/tmp).
	return fs.realpath(resolved);
}

// Mirrors pi's session dir naming: drop the leading separator, replace / \ : with -, wrap in --.
const encodeCwdForSessionDir = (cwd: string): string => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

function sessionDirFor({ ctx, cwd }: { ctx: ExtensionContext; cwd: string }): string {
	const parentSessionDir = ctx.sessionManager.getSessionDir();
	const usesPerCwdLayout = path.basename(parentSessionDir) === encodeCwdForSessionDir(ctx.sessionManager.getCwd());
	return usesPerCwdLayout ? path.join(path.dirname(parentSessionDir), encodeCwdForSessionDir(cwd)) : parentSessionDir;
}

function piCommandPrefix(): string[] {
	// `pi` on PATH points into an ephemeral fnm multishell dir, so pin the real node + CLI of this process.
	return [process.execPath, realpathSync(process.argv[1])];
}

function buildPiCommand({
	model,
	thinking,
	name,
	sessionId,
	promptFile,
}: {
	model?: string;
	thinking?: string;
	name: string;
	sessionId: string;
	promptFile: string;
}): string {
	const args = [
		...piCommandPrefix(),
		...(model ? ["--model", model] : []),
		...(thinking ? ["--thinking", thinking] : []),
		"--name",
		name,
		"--session-id",
		sessionId,
	];
	return `${args.map(shellQuote).join(" ")} -- "$(cat ${shellQuote(promptFile)})"`;
}

/**
 * Appended to every launched prompt: who launched the child, and the one
 * crossing its escalation mode allows. `user` mode keeps the human as first
 * responder; `launcher` mode hands that role to the calling session, so a
 * supervised worker asks the party that holds the context rather than queueing
 * a question in a tab nobody is watching. pi-intercom is optional, so the
 * block degrades to naming the launcher instead of promising a tool that is
 * absent.
 */
function launcherHandoff({
	ctx,
	intercom,
	escalation,
}: {
	ctx: ExtensionContext;
	intercom: boolean;
	escalation: Escalation;
}): string {
	const parentId = ctx.sessionManager.getSessionId();
	const parentName = ctx.sessionManager.getSessionName() ?? "your launcher";
	if (!intercom) {
		return escalation === "launcher"
			? [
					"## Your launcher",
					`Launched by Pi session "${parentName}" (id ${parentId}), which supervises this work and answers your questions.`,
					"There is no intercom link here, so report blockers in this tab: Arnaud relays them to it and back.",
				].join("\n")
			: `## Your launcher\nLaunched by Pi session "${parentName}" (id ${parentId}). Arnaud relays anything it needs to know.`;
	}
	if (escalation === "launcher") {
		return [
			"## Your launcher",
			`You were launched by Pi session "${parentName}" (id ${parentId}), which supervises this work: it is your`,
			"first responder, not Arnaud, who is not reading this tab. It holds the context and escalates to Arnaud itself.",
			"When you are blocked, or a decision is not yours to make, ask it:",
			`  intercom({ action: "ask", to: "${parentId}", message: "<the question>" })`,
			"ask wakes the launcher and blocks you until it replies, and the reply arrives here, in this tab. If the ask is",
			"refused or times out the question is still open: queue it, carry on with what you can, and mention it here:",
			`  intercom({ action: "send", to: "${parentId}", message: "<the question>" })`,
			"One question at a time, only at real decision points. Never contact Arnaud or another session directly.",
		].join("\n");
	}
	return [
		"## Your launcher",
		`You were launched by Pi session "${parentName}" (id ${parentId}). Arnaud is your first responder: report blockers in this tab.`,
		'When Arnaud says "ask your parent" or "ask the orchestrator", send it:',
		`  intercom({ action: "send", to: "${parentId}", noWake: true, message: "<the question>" })`,
		"noWake queues the question in the launcher's session without starting a turn there. Then tell Arnaud and wait:",
		'when he answers, it arrives here as a message. Never send on your own initiative, never use "ask", never message',
		"another session.",
	].join("\n");
}

function buildTabConfig({ cwd, command }: { cwd: string; command: string }): string {
	return [
		`name = ${tomlString("Pi session launcher (last launch)")}`,
		"",
		"[[panes]]",
		`id = "pi"`,
		`type = "terminal"`,
		`directory = ${tomlString(cwd)}`,
		`commands = [${tomlString(command)}]`,
		"",
	].join("\n");
}

let launchQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
	const run = launchQueue.then(task, task);
	launchQueue = run.catch(() => undefined);
	return run;
}

async function openInWarp({ tabConfig }: { tabConfig: string }): Promise<void> {
	await fs.mkdir(path.dirname(TAB_CONFIG_PATH), { recursive: true });
	await fs.writeFile(TAB_CONFIG_PATH, tabConfig, "utf8");
	await execFileAsync("open", [`warp://tab_config/${TAB_CONFIG_NAME}`]);
	await new Promise((resolve) => setTimeout(resolve, TAB_CONFIG_HOLD_MS));
}

const modelLabel = (launch: Launch): string =>
	launch.model ? `${modelRef(launch.model)}${ORIGIN_LABELS[launch.modelOrigin]}` : "(pi default)";

const thinkingLabel = (launch: Launch): string =>
	launch.thinking ? `${launch.thinking}${ORIGIN_LABELS[launch.thinkingOrigin]}` : "(pi default)";

const escalationLabel = (launch: Launch): string => `${launch.escalation}${ORIGIN_LABELS[launch.escalationOrigin]}`;

function describeLaunch({
	launch,
	name,
	cwd,
	prompt,
}: {
	launch: Launch;
	name: string;
	cwd: string;
	prompt: string;
}): string {
	const preview =
		prompt.length > PROMPT_PREVIEW_CHARS
			? `${prompt.slice(0, PROMPT_PREVIEW_CHARS)}… (${prompt.length} chars total)`
			: prompt;
	return [
		`Name:       ${name}`,
		`Model:      ${modelLabel(launch)}`,
		`Thinking:   ${thinkingLabel(launch)}`,
		`Escalation: ${escalationLabel(launch)}`,
		`Cwd:        ${cwd}`,
		...launch.notes.map((note) => `Note:       ${note}`),
		"",
		preview,
	].join("\n");
}

type Approval = { kind: "approved" } | { kind: "declined" } | { kind: "declined-with-note"; note: string };

/**
 * Approve, then on "no" offer a way to say *what* is wrong: the note comes back
 * to the agent as a correction, so it can retry with the right parameters
 * instead of only learning that it failed.
 */
async function requestApproval({
	ctx,
	signal,
	summary,
}: {
	ctx: ExtensionContext;
	signal?: AbortSignal;
	summary: string;
}): Promise<Approval> {
	const approved = await ctx.ui.confirm("Launch Pi session in a new Warp tab?", summary, { signal });
	if (approved) return { kind: "approved" };

	const next = await ctx.ui.select(
		"Launch declined — what should the agent do?",
		[DECLINE_WITH_NOTE_OPTION, DECLINE_OPTION],
		{ signal },
	);
	if (next !== DECLINE_WITH_NOTE_OPTION) return { kind: "declined" };

	const note = (await ctx.ui.editor("What should the agent change before relaunching?", ""))?.trim();
	return note ? { kind: "declined-with-note", note } : { kind: "declined" };
}

function attemptedFor({ launch, name, cwd }: { launch: Launch; name: string; cwd: string }) {
	return {
		model: launch.model ? modelRef(launch.model) : undefined,
		thinking: launch.thinking,
		escalation: launch.escalation,
		name,
		cwd,
	};
}

function declinedResult({ launch, name, cwd }: { launch: Launch; name: string; cwd: string }) {
	return {
		content: [{ type: "text" as const, text: "The user declined the launch. Do not retry unless they ask again." }],
		details: { launched: false, declinedWithFeedback: false, attempted: attemptedFor({ launch, name, cwd }) },
	};
}

function declinedWithNoteResult({
	launch,
	name,
	cwd,
	note,
}: {
	launch: Launch;
	name: string;
	cwd: string;
	note: string;
}) {
	const attempted = attemptedFor({ launch, name, cwd });
	return {
		content: [
			{
				type: "text" as const,
				text: [
					"The user declined this launch and left you a correction. Nothing was launched.",
					"",
					"Note from the user:",
					note,
					"",
					`Attempted: model ${attempted.model ?? "(pi default)"} · thinking ${attempted.thinking ?? "(pi default)"} · escalation ${attempted.escalation} · name ${attempted.name} · cwd ${attempted.cwd}`,
					"Apply the note and call warp_launch_session once more with the corrected parameters. Do not ask the user to confirm the same plan again.",
				].join("\n"),
			},
		],
		details: { launched: false, declinedWithFeedback: true, note, attempted },
	};
}

async function launchSession({
	ctx,
	launch,
	name,
	cwd,
	prompt,
	handoff,
	intercom,
}: {
	ctx: ExtensionContext;
	launch: Launch;
	name: string;
	cwd: string;
	prompt: string;
	handoff: string;
	intercom: boolean;
}) {
	const sessionId = randomUUID();
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-warp-session-"));
	const promptFile = path.join(tempDir, "prompt.md");
	await fs.writeFile(promptFile, `${prompt}\n\n${handoff}`, "utf8");

	const model = launch.model ? modelRef(launch.model) : undefined;
	const command = buildPiCommand({ model, thinking: launch.thinking, name, sessionId, promptFile });
	const tabConfig = buildTabConfig({ cwd, command });
	await serialized(() => openInWarp({ tabConfig }));
	const sessionFileGlob = `${shellQuote(sessionDirFor({ ctx, cwd }))}/*_${sessionId}.jsonl`;

	return {
		content: [
			{
				type: "text" as const,
				text: [
					`Launched a new Pi session in a Warp tab (session id ${sessionId}).`,
					`Name: ${name} · model: ${modelLabel(launch)} · thinking: ${thinkingLabel(launch)} · escalation: ${launch.escalation} · cwd: ${cwd}`,
					...launch.notes,
					`Resume later from that cwd with: pi --session ${sessionId}`,
					...(intercom
						? [
								`It can reach you, and you can reach it, over pi-intercom: intercom({ action: "send", to: "${sessionId}", message: "..." }).`,
								launch.escalation === "launcher"
									? "It was told to ask you, blocking, whenever it is blocked: answer with intercom({ action: \"reply\", message: \"...\" }) — intercom({ action: \"pending\" }) first when several launched sessions wait — and escalate to the user yourself."
									: "Send to it only when the user asks you to; it was told never to message you on its own.",
							]
						: []),
					"",
					`To check on it later, read its live transcript (JSONL, appended per completed message): ${sessionFileGlob}`,
					"Don't cat/read it whole: its first lines hold the full system prompt and tool list. Use e.g.",
					`  tail -n 20 ${sessionFileGlob} | jq -c 'select(.type=="message") | .message | {role, stopReason, content: (.content | if type=="string" then .[:300] else map((.text // .name // .type) | .[:300])[:5] end)}'`,
				].join("\n"),
			},
		],
		details: {
			launched: true,
			sessionId,
			name,
			model,
			thinking: launch.thinking,
			escalation: launch.escalation,
			cwd,
			command,
			sessionFileGlob,
			modelOrigin: launch.modelOrigin,
			thinkingOrigin: launch.thinkingOrigin,
			escalationOrigin: launch.escalationOrigin,
			notes: launch.notes,
		},
	};
}

function modelParameter(modelRefs: readonly string[]) {
	if (modelRefs.length === 0 || modelRefs.length > MAX_MODEL_ENUM) {
		return Type.Optional(
			Type.String({
				description: 'Model as "provider/id" (e.g. "anthropic/claude-opus-5-5"). Omit to inherit this session\'s model.',
			}),
		);
	}
	return Type.Optional(
		StringEnum([...modelRefs] as [string, ...string[]], {
			description: "Model as \"provider/id\", limited to this session's scoped models. Omit to inherit this session's model.",
		}),
	);
}

function buildTool(pi: ExtensionAPI, { modelRefs, convention }: { modelRefs: readonly string[]; convention?: NameConvention }) {
	return defineTool({
		name: TOOL_NAME,
		label: "Warp: launch Pi session",
		description:
			"Open a NEW, independent, interactive Pi session in a new Warp terminal tab, started with the given prompt. " +
			"The user works with that session directly; its output is NOT returned to you. " +
			"The user approves every launch, and the dialog shows the model, thinking level and escalation the new session " +
			"will really run with, resolved and inherited from this session when you omit them. " +
			"If the user declines with a note, that note is the correction: apply it and retry once. " +
			"Pass escalation \"launcher\" only when you supervise the session and will answer its questions. " +
			"Use it only when the user asks to start/launch/spin off a separate Pi session or tab. " +
			"For delegating work whose result you need, use subagents instead.",
		promptSnippet: "Open a new interactive Pi session in a new Warp tab (user-facing, fire-and-forget)",
		promptGuidelines: [
			"warp_launch_session: omit model and thinking to inherit this session's model and thinking level; pass them only when the user asked for a different model or effort.",
			"warp_launch_session: never guess or invent a model id — use one it lists/accepts, or omit it.",
			"warp_launch_session: when it returns declinedWithFeedback, treat the user's note as the correction, apply it, and retry the launch once; if declined again, stop and ask.",
			"warp_launch_session: pass escalation \"launcher\" only for a session you supervise — a fan-out of workers you will answer for; the child then asks you, blocking, instead of the user, and you escalate to the user yourself. Omit it for a session the user drives directly.",
			"warp_launch_session: a launched session is reachable over pi-intercom by the session id in the result; message it only when the user asks you to.",
		],
		// Pi's extension dialogs share one slot: a parallel call's confirm would replace this one and leave it unresolved forever.
		executionMode: "sequential",
		parameters: Type.Object({
			prompt: Type.String({ description: "Initial prompt sent to the new session." }),
			model: modelParameter(modelRefs),
			thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level. Omit to inherit this session's." })),
			name: nameParameter({ convention }),
			escalation: Type.Optional(
				StringEnum(ESCALATION_MODES, {
					description:
						'Who the new session escalates to. "user" (default): it reports blockers in its own tab and messages you only when the user tells it to. ' +
						'"launcher": it asks this session, blocking, whenever it is blocked — choose this when you launched it as a worker you will answer for, and escalate to the user yourself.',
				}),
			),
			cwd: Type.Optional(
				Type.String({ description: "Working directory for the new session. Defaults to the current cwd." }),
			),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!isInsideWarpOnMac()) {
				return {
					content: [{ type: "text", text: "Not running inside Warp on macOS; no session was launched." }],
					details: { launched: false },
				};
			}
			if (!ctx.hasUI) throw new Error("Launching a Warp session requires user approval, but no UI is available.");

			const prompt = params.prompt.trim();
			if (!prompt) throw new Error("prompt must not be empty.");
			const name = params.name.trim();
			if (!name) throw new Error("name must not be empty: choose a short, descriptive session name.");
			const launch = resolveLaunch({
				ctx,
				settings: launchSettings(pi),
				requested: { model: params.model, thinking: params.thinking, escalation: params.escalation },
			});
			const cwd = await resolveCwd({ ctx, cwd: params.cwd });
			// pi-intercom is a separate package: only promise it when this session actually has it.
			const intercom = pi.getAllTools().some((tool) => tool.name === "intercom");

			const approval = await requestApproval({
				ctx,
				signal,
				summary: describeLaunch({ launch, name, cwd, prompt }),
			});
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "The launch was cancelled before approval. No session was launched." }],
					details: { launched: false },
				};
			}
			if (approval.kind === "declined-with-note") {
				return declinedWithNoteResult({ launch, name, cwd, note: approval.note });
			}
			if (approval.kind === "declined") return declinedResult({ launch, name, cwd });

			return launchSession({
				ctx,
				launch,
				name,
				cwd,
				prompt,
				handoff: launcherHandoff({ ctx, intercom, escalation: launch.escalation }),
				intercom,
			});
		},
	});
}

export default function (pi: ExtensionAPI) {
	if (!isInsideWarpOnMac() || isSubagentChild()) return;
	// pi.getSettings() is an action method: forbidden while extensions load, so
	// the convention-based `name` description can only be built at session
	// start. The base tool registers with the generic description and is
	// re-registered here — the same override pattern the scoped-models variant
	// already uses.
	pi.registerTool(buildTool(pi, { modelRefs: [] }));
	// Scoped models are only readable from a session context, so the variant that
	// constrains `model` to them registers at session start, before the first request.
	pi.on("session_start", (_event, ctx) => {
		const modelRefs = [...new Set(ctx.scopedModels.map((scoped) => modelRef(scoped.model)))];
		const convention = nameConvention(pi);
		if (modelRefs.length === 0 && !convention) return;
		pi.registerTool(buildTool(pi, { modelRefs, convention }));
	});
}
