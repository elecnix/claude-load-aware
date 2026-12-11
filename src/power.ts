/**
 * Power source and battery reader, and the battery band machine.
 *
 * Reports where the machine draws power from (the AC adapter or the battery),
 * the battery's charge as a percent, and whether it is charging.
 *
 * Two platform sources:
 *
 *   - macOS: `pmset -g batt`. The first line names the source
 *     (`Now drawing from 'AC Power'`), and an `-InternalBattery-0` line gives
 *     the percent and the charge state.
 *   - Linux: `/sys/class/power_supply`. Each entry has a `type` file. A
 *     `Battery` entry gives `capacity` and `status`; any other entry with an
 *     `online` file is an adapter, and one that reads 1 means the machine is on
 *     AC. A battery with `scope` set to `Device` belongs to a peripheral such
 *     as a mouse, not to the machine, and is skipped.
 *
 * A machine with no battery, such as a desktop or a VM, is not a failure. The
 * read succeeds with `battery: null`, and the report leaves the power line
 * out. Only a source that cannot be read at all is `available: false`, so the
 * stored source and band hold instead of moving on a guess.
 *
 * Battery bands run the other way from the pressure bands: a lower charge is
 * the noisier band. `nextBatteryBand` is pure, like `nextBand` in
 * `signals.ts`, and uses the same rules: a falling charge jumps straight to
 * the band it justifies, and a rising one releases one band per sample once it
 * clears the hysteresis margin.
 */

import { readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type PowerSource = "ac" | "battery";
export type ChargeStatus = "charging" | "charged" | "discharging" | "not charging" | "unknown";
export type PowerReader = "pmset" | "/sys/class/power_supply" | "unavailable";

export type BatteryReading = {
	source: PowerSource;
	/** Charge in percent, 0-100. */
	percent: number;
	status: ChargeStatus;
};

export type PowerSample = {
	/** False when no source could be read. Never guess a value. */
	available: boolean;
	/** Null on a machine with no battery, which is a reading rather than a failure. */
	battery: BatteryReading | null;
	reader: PowerReader;
	/** Why the sample is unavailable. */
	detail?: string;
};

export type PowerReaderOptions = {
	/** Overrides process.platform. Injected for tests. */
	platform?: NodeJS.Platform;
	/** Overrides /sys/class/power_supply. Injected for tests. */
	sysfsRoot?: string;
	/** Injected for tests. Returns stdout. Defaults to execFile("pmset", ["-g", "batt"]). */
	execFileImpl?: (file: string, args: string[]) => Promise<string>;
};

const SYSFS_ROOT = "/sys/class/power_supply";

function debugEnabled(): boolean {
	return process.env.CLAUDE_LOAD_AWARE_DEBUG === "1";
}

function unavailable(detail: string): PowerSample {
	return { available: false, battery: null, reader: "unavailable", detail };
}

function clampPercent(value: number): number {
	return Math.min(Math.max(Math.round(value), 0), 100);
}

function pmsetStatus(field: string): ChargeStatus {
	const text = field.trim().toLowerCase();
	if (text === "charging" || text === "finishing charge") return "charging";
	if (text === "charged") return "charged";
	if (text === "discharging") return "discharging";
	if (text === "ac attached") return "not charging";
	return "unknown";
}

/**
 * Parse `pmset -g batt`. Returns the battery reading, null when the output
 * names a power source but lists no internal battery (a desktop Mac), and
 * undefined when the output is not in the shape pmset prints.
 */
export function parsePmsetBatt(output: string): BatteryReading | null | undefined {
	const header = /Now drawing from '([^']+)'/.exec(output);
	if (!header) return undefined;
	const source: PowerSource = header[1] === "AC Power" ? "ac" : "battery";

	// `-InternalBattery-0 (id=21823587)	42%; discharging; 3:12 remaining present: true`
	// The adapter-held state prints as `AC attached; not charging`, so the
	// first field after the percent is the one that names the state.
	const line = /-InternalBattery-\d+[^\n]*?\s(\d{1,3})%;\s*([^;\n]+)/.exec(output);
	if (!line) return null;
	const percent = Number(line[1]);
	if (!Number.isFinite(percent)) return undefined;
	return { source, percent: clampPercent(percent), status: pmsetStatus(line[2]) };
}

async function darwinPower(options: PowerReaderOptions): Promise<PowerSample> {
	const run =
		options.execFileImpl ??
		(async (file: string, args: string[]) => {
			const { stdout } = await execFileAsync(file, args, { timeout: 2000 });
			return stdout;
		});
	let output: string;
	try {
		output = await run("pmset", ["-g", "batt"]);
	} catch (error) {
		return unavailable(`pmset -g batt failed: ${(error as Error).message}`);
	}
	const battery = parsePmsetBatt(output);
	if (battery === undefined) return unavailable("pmset -g batt printed an unrecognised format");
	return { available: true, battery, reader: "pmset" };
}

async function readAttribute(dir: string, name: string): Promise<string | null> {
	try {
		return (await readFile(`${dir}/${name}`, "utf8")).trim();
	} catch {
		return null;
	}
}

function sysfsStatus(field: string | null): ChargeStatus {
	switch (field) {
		case "Charging":
			return "charging";
		case "Discharging":
			return "discharging";
		case "Full":
			return "charged";
		case "Not charging":
			return "not charging";
		default:
			return "unknown";
	}
}

/** One status for several batteries: any discharging or charging battery
 *  describes the machine, then all charged, then held. */
function combinedStatus(statuses: ChargeStatus[]): ChargeStatus {
	for (const status of ["discharging", "charging"] as const) if (statuses.includes(status)) return status;
	if (statuses.every((status) => status === "charged")) return "charged";
	if (statuses.includes("not charging")) return "not charging";
	return "unknown";
}

async function linuxPower(options: PowerReaderOptions): Promise<PowerSample> {
	const root = options.sysfsRoot ?? SYSFS_ROOT;
	let names: string[];
	try {
		names = (await readdir(root)).filter((name) => !name.startsWith("."));
	} catch (error) {
		// No power_supply class at all: a VM or a container with no battery.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { available: true, battery: null, reader: SYSFS_ROOT };
		return unavailable(`${root} unreadable: ${(error as Error).message}`);
	}

	const capacities: number[] = [];
	const statuses: ChargeStatus[] = [];
	const adapters: boolean[] = [];
	for (const name of names.sort()) {
		const dir = `${root}/${name}`;
		const type = await readAttribute(dir, "type");
		if (type === null) continue;
		if ((await readAttribute(dir, "scope")) === "Device") continue;
		if (type === "Battery") {
			const capacity = Number(await readAttribute(dir, "capacity"));
			if (!Number.isFinite(capacity)) {
				if (debugEnabled()) console.error(`[claude-load-aware] ${dir}/capacity unreadable`);
				return unavailable(`${dir}/capacity unreadable`);
			}
			capacities.push(capacity);
			statuses.push(sysfsStatus(await readAttribute(dir, "status")));
			continue;
		}
		const online = await readAttribute(dir, "online");
		if (online !== null) adapters.push(online === "1");
	}

	if (capacities.length === 0) return { available: true, battery: null, reader: SYSFS_ROOT };

	const status = combinedStatus(statuses);
	// With no adapter entry, the battery's own status is the only evidence of
	// the source: a discharging battery means the machine runs from it.
	const onAc = adapters.length > 0 ? adapters.some(Boolean) : status !== "discharging";
	const mean = capacities.reduce((sum, value) => sum + value, 0) / capacities.length;
	return {
		available: true,
		battery: { source: onAc ? "ac" : "battery", percent: clampPercent(mean), status },
		reader: SYSFS_ROOT,
	};
}

/**
 * Read the power source and battery. Never throws: an unreadable source is
 * reported as `available: false` so callers can stay quiet rather than guess.
 */
export async function readPower(options: PowerReaderOptions = {}): Promise<PowerSample> {
	const platform = options.platform ?? process.platform;
	if (platform === "darwin") return darwinPower(options);
	if (platform === "linux") return linuxPower(options);
	return unavailable(`no power source reader on ${platform}`);
}

/** Ordered from quietest to noisiest. */
export type BatteryBand = "normal" | "low" | "critical";

export const BATTERY_BANDS: readonly BatteryBand[] = ["normal", "low", "critical"];

export type BatteryThresholds = {
	/** Charge in percent at or below which `low` engages. */
	lowPercent: number;
	/** Charge in percent at or below which `critical` engages. Below `lowPercent`. */
	criticalPercent: number;
};

function batteryEntry(band: BatteryBand, thresholds: BatteryThresholds): number | null {
	if (band === "low") return thresholds.lowPercent;
	if (band === "critical") return thresholds.criticalPercent;
	return null;
}

/**
 * Decide the next battery band from the current one. A non-finite reading
 * never changes the band. `hysteresis` is the same fraction the pressure
 * bands use: `low` entered at 30% releases above 33%.
 */
export function nextBatteryBand(
	current: BatteryBand,
	percent: number,
	thresholds: BatteryThresholds,
	hysteresis: number,
): BatteryBand {
	if (!Number.isFinite(percent)) return current;
	const target: BatteryBand =
		percent <= thresholds.criticalPercent ? "critical" : percent <= thresholds.lowPercent ? "low" : "normal";
	const from = BATTERY_BANDS.indexOf(current);
	const to = BATTERY_BANDS.indexOf(target);
	if (to >= from) return target;
	const entry = batteryEntry(current, thresholds);
	if (entry !== null && percent > entry * (1 + hysteresis)) return BATTERY_BANDS[from - 1];
	return current;
}
