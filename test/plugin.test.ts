/**
 * The Claude Code plugin packaging: the manifest, the hook registration file
 * Claude Code loads on its own, and the entry point it starts from
 * `${CLAUDE_PLUGIN_ROOT}`.
 *
 * The entry point is plain JavaScript so that it can check for Node's type
 * stripping before importing any TypeScript. An older Node cannot parse
 * `hook.ts` at all, and a raw syntax error in a hook command is not a clear
 * failure.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SAMPLING_EVENTS } from "../src/hook.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PLUGIN_ENTRY = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/run.mjs"';

type Manifest = {
	name: string;
	version: string;
	description: string;
	hooks?: unknown;
};

type Registration = { hooks: Array<{ type: string; command: string; timeout?: number }> };
type HooksFile = { hooks: Record<string, Registration[]> };

async function readJson<T>(path: string): Promise<T> {
	return JSON.parse(await readFile(join(ROOT, path), "utf8")) as T;
}

async function readText(path: string): Promise<string> {
	return readFile(join(ROOT, path), "utf8");
}

/** Every command a hooks file registers, with the file it came from. */
function commandsOf(file: HooksFile, source: string): Array<{ event: string; command: string; timeout?: number }> {
	return Object.entries(file.hooks).flatMap(([event, registrations]) =>
		registrations.flatMap((registration) =>
			registration.hooks.map((hook) => ({ event, command: hook.command, timeout: hook.timeout, source })),
		),
	);
}

type Run = { stdout: string; stderr: string; code: number | null };

function run(command: string, args: string[], env: Record<string, string>, stdin: string): Promise<Run> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			env: { PATH: process.env.PATH ?? "", ...env },
			// Exactly how Claude Code runs a command hook: a shell with the
			// plugin root exported and the event on stdin.
			shell: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", reject);
		child.on("close", (code) => resolve({ stdout, stderr, code }));
		child.stdin.end(stdin);
	});
}

function isolationEnv(cacheDir: string): Record<string, string> {
	return {
		CLAUDE_PLUGIN_ROOT: ROOT,
		CLAUDE_LOAD_AWARE_CACHE_DIR: cacheDir,
		CLAUDE_LOAD_AWARE_CONFIG: join(cacheDir, "absent.json"),
		// Any machine that has done any work is above this threshold, so the
		// first sample always crosses and answers.
		CLAUDE_LOAD_AWARE_LOAD_THRESHOLD: "0.000001",
		HOME: cacheDir,
	};
}

test("the manifest names the plugin and agrees with package.json", async () => {
	const manifest = await readJson<Manifest>(".claude-plugin/plugin.json");
	const pkg = await readJson<{ name: string; version: string }>("package.json");
	assert.equal(manifest.name, "claude-load-aware");
	assert.equal(manifest.version, pkg.version, "the plugin version the marketplace shows is package.json's");
	assert.match(manifest.description, /Claude Code/);
});

test("the manifest leaves hooks/hooks.json to load on its own", async () => {
	// Claude Code loads a plugin's hooks/hooks.json without being told, and a
	// manifest that names it again is a warning in its log. Observed in the
	// 2.1.332 binary: "names the standard hooks/hooks.json, which loads on its
	// own; loaded once".
	const manifest = await readJson<Manifest>(".claude-plugin/plugin.json");
	assert.equal(manifest.hooks, undefined, "declaring the standard hooks file registers its commands twice");
});

test("hooks.json registers exactly the two sampling events", async () => {
	const hooks = await readJson<HooksFile>("hooks/hooks.json");
	// The events the handler samples, not a copy of them: a registration that
	// drifted from src/hook.ts would never fire.
	assert.deepEqual(Object.keys(hooks.hooks).sort(), [...SAMPLING_EVENTS].sort());
	for (const command of commandsOf(hooks, "hooks/hooks.json")) {
		assert.equal(command.command, PLUGIN_ENTRY, command.event);
		assert.equal(typeof command.timeout, "number", `${command.event} names an explicit timeout`);
	}
});

test("the shipped example settings point at the same entry point as the plugin", async () => {
	// The manual install in the README and the plugin registration must run the
	// same program, or the version check only protects one of the two ways in.
	const example = await readJson<HooksFile>("examples/settings.json");
	for (const command of commandsOf(example, "examples/settings.json")) {
		assert.match(command.command, /\/hooks\/run\.mjs$/, command.event);
	}
});

test("Claude Code's command for the plugin answers a crossing the way hook.ts does", async () => {
	const event = JSON.stringify({
		session_id: "plugin-e2e",
		hook_event_name: "UserPromptSubmit",
		prompt: "hi",
		cwd: "/tmp",
		transcript_path: "/tmp/t.jsonl",
	});
	const hooks = await readJson<HooksFile>("hooks/hooks.json");
	const command = commandsOf(hooks, "hooks/hooks.json").find((c) => c.event === "UserPromptSubmit")!.command;

	const viaPlugin = await run(command, [], isolationEnv(await mkdtemp(join(tmpdir(), "claude-load-aware-plugin-"))), event);
	assert.equal(viaPlugin.code, 0, viaPlugin.stderr);
	const answer = JSON.parse(viaPlugin.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
	assert.equal(answer.hookSpecificOutput.hookEventName, "UserPromptSubmit");
	assert.match(answer.hookSpecificOutput.additionalContext, /^System resource update\. Measurements only\./);

	const direct = await run(`node "${join(ROOT, "hook.ts")}"`, [], isolationEnv(await mkdtemp(join(tmpdir(), "claude-load-aware-direct-"))), event);
	assert.equal(direct.code, 0, direct.stderr);
	// The figures are read twice and move between runs, so the shapes are
	// compared with every number blanked out.
	const shape = (stdout: string) => stdout.replace(/\d+(?:\.\d+)?/g, "N");
	assert.equal(shape(viaPlugin.stdout), shape(direct.stdout), "the plugin entry point reports what hook.ts reports");
});

test("the entry point refuses a Node without type stripping and names the version it ran", async () => {
	const flag = await flagDisablingTypeStripping();
	const cacheDir = await mkdtemp(join(tmpdir(), "claude-load-aware-old-node-"));
	const env = { ...isolationEnv(cacheDir), NODE_OPTIONS: flag };
	const prompt = JSON.stringify({ session_id: "old-node", hook_event_name: "UserPromptSubmit", prompt: "hi", cwd: "/tmp" });

	const answer = await run(PLUGIN_ENTRY, [], env, prompt);
	assert.equal(answer.code, 0, "a missing runtime must not fail the hook");
	const message = JSON.parse(answer.stdout) as { systemMessage: string };
	assert.match(message.systemMessage, /Node 22\.18 or later/);
	assert.ok(message.systemMessage.includes(process.version), `the message names ${process.version}`);
	assert.match(answer.stderr, /claude-load-aware/);

	// One warning per tool call would be noise, so only a prompt answers.
	const toolEvent = JSON.stringify({ session_id: "old-node", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: {} });
	const silent = await run(PLUGIN_ENTRY, [], env, toolEvent);
	assert.equal(silent.code, 0);
	assert.equal(silent.stdout, "");
	assert.match(silent.stderr, /Node 22\.18 or later/);
});

/**
 * A flag that turns type stripping off on this Node, so the entry point takes
 * its unsupported-runtime path. Older releases name the flag differently.
 */
async function flagDisablingTypeStripping(): Promise<string> {
	for (const flag of ["--no-experimental-strip-types", "--no-strip-types"]) {
		const probe = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
			const child = spawn(process.execPath, [flag, "-p", "process.features.typescript"], { stdio: ["ignore", "pipe", "ignore"] });
			let stdout = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout: stdout.trim() }));
		});
		if (probe.code === 0 && probe.stdout === "false") return flag;
	}
	throw new Error(`no flag on ${process.version} turns type stripping off`);
}

test("the README states the plugin install, the marketplace it comes from, and the Node floor", async () => {
	const readme = await readText("README.md");
	assert.match(readme, /claude plugin install claude-load-aware@elecnix-plugins/);
	assert.match(readme, /claude plugin marketplace add elecnix\/claude-plugins/);
	assert.match(readme, /Node 22\.18 or later/);
	assert.match(readme, /\$\{CLAUDE_PLUGIN_ROOT\}/);
});

test("the README keeps the manual install as the fallback", async () => {
	const readme = await readText("README.md");
	const example = JSON.stringify(await readJson<unknown>("examples/settings.json"), null, 2);
	assert.ok(readme.includes(example), "the manual install snippet is examples/settings.json verbatim");
});
