/**
 * The plugin's hook command.
 *
 * Claude Code starts this once per event from `hooks/hooks.json`, with
 * `${CLAUDE_PLUGIN_ROOT}` pointing at the installed plugin. It exists because
 * `hook.ts` is TypeScript: from Node 22.18 the runtime strips the types and
 * runs it directly, and an older Node cannot parse the file at all. This file
 * is plain JavaScript, so it parses on any Node and can say what is missing
 * instead of dying with a syntax error inside a hook command.
 *
 * It answers with `systemMessage`, which Claude Code shows to the user and
 * never adds to the model's context. A prompt gets the warning; a tool call
 * does not, so a long session is not told about the same runtime on every tool.
 * It exits 0 either way: a hook must not interrupt the session it describes.
 */

const MINIMUM = "22.18";
const REQUIREMENT = `Node ${MINIMUM} or later is required: the hook runs TypeScript directly, and Node strips the types from ${MINIMUM}.`;

async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

/** True when this Node runs a `.ts` file with no build step and no flag. */
function stripsTypes() {
	return Boolean(process.features && process.features.typescript);
}

async function reportUnsupported() {
	const message = `${REQUIREMENT} This hook ran on ${process.version} (${process.execPath}). Install a newer Node, and make sure the "node" on the PATH Claude Code starts hooks with is that one.`;
	console.error(`[claude-load-aware] ${message}`);
	let event;
	try {
		event = JSON.parse(await readStdin());
	} catch {
		return;
	}
	if (event && event.hook_event_name === "UserPromptSubmit") {
		process.stdout.write(`${JSON.stringify({ systemMessage: `[claude-load-aware] ${message}` })}\n`);
	}
}

if (stripsTypes()) {
	try {
		await import("../hook.ts");
	} catch (error) {
		console.error(`[claude-load-aware] ${(error && error.message) || error}`);
		process.exit(0);
	}
} else {
	await reportUnsupported();
	process.exit(0);
}
