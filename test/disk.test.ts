/**
 * The free disk space reader, with injected statfs results so the suite does
 * not depend on how full the host's root filesystem happens to be.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { readDisk, type FilesystemStats } from "../src/disk.ts";

const GIB = 1024 ** 3;
const BLOCK = 4096;

function statsFor(totalBytes: number, freeBytes: number): FilesystemStats {
	return { bsize: BLOCK, blocks: totalBytes / BLOCK, bavail: freeBytes / BLOCK };
}

test("a readable filesystem reports total, free and percentage free", async () => {
	const totalBytes = 460 * GIB;
	const freeBytes = Math.round(123.4 * GIB);
	let asked = "";
	const sample = await readDisk({
		statfsImpl: (path) => {
			asked = path;
			return statsFor(totalBytes, freeBytes);
		},
	});
	assert.equal(asked, "/");
	assert.equal(sample.available, true);
	assert.equal(sample.source, "statfs");
	assert.equal(sample.totalBytes, totalBytes);
	assert.equal(sample.freeBytes, freeBytes);
	assert.ok(Math.abs(sample.freeFraction - freeBytes / totalBytes) < 1e-12);
});

test("free space counts blocks available to unprivileged processes, clamped to total", async () => {
	const totalBytes = 100 * GIB;
	const sample = await readDisk({
		statfsImpl: () => ({ bsize: BLOCK, blocks: totalBytes / BLOCK, bavail: (120 * GIB) / BLOCK }),
	});
	assert.equal(sample.available, true);
	assert.equal(sample.freeBytes, totalBytes);
	assert.equal(sample.freeFraction, 1);
});

test("a failed statfs call is unavailable and does not throw", async () => {
	const sample = await readDisk({
		statfsImpl: () => {
			throw new Error("test: statfs exploded");
		},
	});
	assert.equal(sample.available, false);
	assert.equal(sample.source, "unavailable");
	assert.equal(sample.totalBytes, 0);
	assert.equal(sample.freeBytes, 0);
	assert.equal(sample.freeFraction, 0);
	assert.match(sample.detail ?? "", /statfs exploded/);
});

test("nonsensical filesystem statistics are unavailable", async () => {
	for (const stats of [
		{ bsize: BLOCK, blocks: 0, bavail: 0 },
		{ bsize: NaN, blocks: 100, bavail: 50 },
		{ bsize: BLOCK, blocks: 100, bavail: NaN },
		{ bsize: BLOCK, blocks: -1, bavail: 0 },
	]) {
		const sample = await readDisk({ statfsImpl: () => stats });
		assert.equal(sample.available, false, JSON.stringify(stats));
		assert.equal(sample.source, "unavailable");
		assert.ok(sample.detail && sample.detail.length > 0);
	}
});

test("a real reading of the root filesystem is internally consistent", async () => {
	const sample = await readDisk();
	if (!sample.available) {
		assert.equal(sample.source, "unavailable");
		assert.ok(sample.detail && sample.detail.length > 0, "an unavailable sample must say why");
		return;
	}
	assert.equal(sample.source, "statfs");
	assert.ok(sample.totalBytes > 0);
	assert.ok(sample.freeBytes >= 0 && sample.freeBytes <= sample.totalBytes);
	assert.ok(sample.freeFraction >= 0 && sample.freeFraction <= 1);
});
