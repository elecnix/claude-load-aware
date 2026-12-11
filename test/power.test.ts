/**
 * The power reader and the battery band machine.
 *
 * The macOS parser runs against recorded `pmset -g batt` output and the Linux
 * reader against fake `/sys/class/power_supply` trees under
 * `test/fixtures/sysfs`, so both platform paths stay covered on any host.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { readPower, parsePmsetBatt, nextBatteryBand, type BatteryThresholds } from "../src/power.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const pmset = (name: string) => readFile(join(FIXTURES, "pmset", `${name}.txt`), "utf8");
const sysfs = (name: string) => join(FIXTURES, "sysfs", name);

const THRESHOLDS: BatteryThresholds = { lowPercent: 30, criticalPercent: 15 };
const HYSTERESIS = 0.1;

test("a real reading is internally consistent", async () => {
	const sample = await readPower();
	if (!sample.available) {
		assert.equal(sample.reader, "unavailable");
		assert.ok(sample.detail && sample.detail.length > 0, "an unavailable sample must say why");
		return;
	}
	if (sample.battery === null) return; // a desktop or a VM: no battery is a reading
	assert.ok(["ac", "battery"].includes(sample.battery.source));
	assert.ok(sample.battery.percent >= 0 && sample.battery.percent <= 100);
});

test("pmset on AC with a full battery reads as AC, charged", async () => {
	assert.deepEqual(parsePmsetBatt(await pmset("ac-charged")), { source: "ac", percent: 100, status: "charged" });
});

test("pmset on AC while charging reads as AC, charging", async () => {
	assert.deepEqual(parsePmsetBatt(await pmset("ac-charging")), { source: "ac", percent: 87, status: "charging" });
});

test("pmset with the adapter attached and charging held reads as not charging", async () => {
	assert.deepEqual(parsePmsetBatt(await pmset("ac-not-charging")), { source: "ac", percent: 80, status: "not charging" });
});

test("pmset on battery reads as battery, discharging", async () => {
	assert.deepEqual(parsePmsetBatt(await pmset("battery-discharging")), { source: "battery", percent: 42, status: "discharging" });
	assert.deepEqual(parsePmsetBatt(await pmset("battery-critical")), { source: "battery", percent: 12, status: "discharging" });
});

test("pmset on a Mac with no battery reads as no battery", async () => {
	assert.equal(parsePmsetBatt(await pmset("desktop")), null);
});

test("pmset output in an unknown shape is rejected", () => {
	assert.equal(parsePmsetBatt(""), undefined);
	assert.equal(parsePmsetBatt("something else entirely\n"), undefined);
});

test("macOS reads the power source from pmset", async () => {
	const output = await pmset("battery-discharging");
	const calls: Array<[string, string[]]> = [];
	const sample = await readPower({
		platform: "darwin",
		execFileImpl: async (file, args) => {
			calls.push([file, args]);
			return output;
		},
	});
	assert.deepEqual(calls, [["pmset", ["-g", "batt"]]]);
	assert.equal(sample.available, true);
	assert.equal(sample.reader, "pmset");
	assert.deepEqual(sample.battery, { source: "battery", percent: 42, status: "discharging" });
});

test("a Mac with no battery is a reading, not a failure", async () => {
	const output = await pmset("desktop");
	const sample = await readPower({ platform: "darwin", execFileImpl: async () => output });
	assert.equal(sample.available, true);
	assert.equal(sample.battery, null);
});

test("macOS reports unavailable when pmset fails or prints an unknown shape", async () => {
	const failed = await readPower({
		platform: "darwin",
		execFileImpl: async () => {
			throw new Error("not found");
		},
	});
	assert.equal(failed.available, false);
	assert.ok(failed.detail);
	const garbled = await readPower({ platform: "darwin", execFileImpl: async () => "garbled" });
	assert.equal(garbled.available, false);
});

test("Linux on AC reads the adapter's online flag and the battery's capacity and status", async () => {
	const sample = await readPower({ platform: "linux", sysfsRoot: sysfs("laptop-ac") });
	assert.equal(sample.available, true);
	assert.equal(sample.reader, "/sys/class/power_supply");
	assert.deepEqual(sample.battery, { source: "ac", percent: 87, status: "charging" });
});

test("Linux on battery reads the adapter offline", async () => {
	const sample = await readPower({ platform: "linux", sysfsRoot: sysfs("laptop-battery") });
	assert.deepEqual(sample.battery, { source: "battery", percent: 42, status: "discharging" });
});

test("Linux maps a full battery to charged, whatever the adapter is named", async () => {
	const sample = await readPower({ platform: "linux", sysfsRoot: sysfs("laptop-full") });
	assert.deepEqual(sample.battery, { source: "ac", percent: 100, status: "charged" });
});

test("Linux combines two batteries into one percent and one status", async () => {
	const sample = await readPower({ platform: "linux", sysfsRoot: sysfs("two-batteries") });
	assert.deepEqual(sample.battery, { source: "battery", percent: 31, status: "discharging" });
});

test("Linux with no adapter entry infers the source from the battery status", async () => {
	const sample = await readPower({ platform: "linux", sysfsRoot: sysfs("no-adapter") });
	assert.deepEqual(sample.battery, { source: "battery", percent: 55, status: "discharging" });
});

test("a peripheral's battery is not the machine's battery", async () => {
	const sample = await readPower({ platform: "linux", sysfsRoot: sysfs("desktop-peripheral") });
	assert.equal(sample.available, true);
	assert.equal(sample.battery, null);
});

test("a machine with no power supplies, or no power_supply class at all, has no battery", async () => {
	for (const root of [sysfs("empty"), join(FIXTURES, "sysfs", "does-not-exist")]) {
		const sample = await readPower({ platform: "linux", sysfsRoot: root });
		assert.equal(sample.available, true, root);
		assert.equal(sample.battery, null, root);
	}
});

test("an unsupported platform reports unavailable", async () => {
	const sample = await readPower({ platform: "win32" });
	assert.equal(sample.available, false);
	assert.match(String(sample.detail), /win32/);
});

test("battery bands engage at or below each threshold", () => {
	assert.equal(nextBatteryBand("normal", 31, THRESHOLDS, HYSTERESIS), "normal");
	assert.equal(nextBatteryBand("normal", 30, THRESHOLDS, HYSTERESIS), "low");
	assert.equal(nextBatteryBand("low", 15, THRESHOLDS, HYSTERESIS), "critical");
});

test("a falling battery jumps straight to the band the reading justifies", () => {
	assert.equal(nextBatteryBand("normal", 10, THRESHOLDS, HYSTERESIS), "critical");
});

test("a charging battery releases one band per sample, past the hysteresis margin", () => {
	// critical engaged at 15 releases above 16.5; low engaged at 30 releases above 33.
	assert.equal(nextBatteryBand("critical", 16, THRESHOLDS, HYSTERESIS), "critical");
	assert.equal(nextBatteryBand("critical", 17, THRESHOLDS, HYSTERESIS), "low");
	assert.equal(nextBatteryBand("critical", 90, THRESHOLDS, HYSTERESIS), "low");
	assert.equal(nextBatteryBand("low", 33, THRESHOLDS, HYSTERESIS), "low");
	assert.equal(nextBatteryBand("low", 34, THRESHOLDS, HYSTERESIS), "normal");
});

test("a non-finite battery reading never changes the band", () => {
	assert.equal(nextBatteryBand("low", Number.NaN, THRESHOLDS, HYSTERESIS), "low");
	assert.equal(nextBatteryBand("normal", Number.NEGATIVE_INFINITY, THRESHOLDS, HYSTERESIS), "normal");
});
