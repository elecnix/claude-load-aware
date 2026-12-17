/**
 * Free disk space reader.
 *
 * Reports how much space is free on the filesystem that holds `/`, from Node's
 * `statfs`. `freeBytes` counts blocks available to unprivileged processes
 * (`bavail`), which is the figure `df` prints as Avail; `totalBytes` counts
 * every block on the filesystem.
 *
 * The reading is a measurement, not a banded signal. It has no threshold and
 * never triggers a message on its own; it rides along in every combined
 * message. A failed or nonsensical reading is `available: false` so the report
 * leaves the line out instead of guessing.
 */

import { statfsSync } from "node:fs";

export type DiskSource = "statfs" | "unavailable";

export type DiskSample = {
	/** False when the filesystem could not be read. Never guess a value. */
	available: boolean;
	/** Total bytes on the filesystem. 0 when unavailable. */
	totalBytes: number;
	/** Bytes free for unprivileged use. 0 when unavailable. */
	freeBytes: number;
	/** freeBytes / totalBytes, clamped to [0, 1]. 0 when unavailable. */
	freeFraction: number;
	source: DiskSource;
	/** Why the sample is unavailable. */
	detail?: string;
};

/** The statfs fields this reader uses. `fs.StatsFs` satisfies it. */
export type FilesystemStats = {
	bsize: number;
	blocks: number;
	bavail: number;
};

export type DiskReaderOptions = {
	/** The path whose filesystem is read. Defaults to `/`. */
	path?: string;
	/** Injected for tests. Defaults to fs.statfsSync. */
	statfsImpl?: (path: string) => FilesystemStats;
};

function unavailable(detail: string): DiskSample {
	return { available: false, totalBytes: 0, freeBytes: 0, freeFraction: 0, source: "unavailable", detail };
}

/**
 * Read free disk space. Never throws: a failure is reported as
 * `available: false` so callers can leave the line out rather than guess.
 */
export async function readDisk(options: DiskReaderOptions = {}): Promise<DiskSample> {
	const path = options.path ?? "/";
	try {
		const stats = (options.statfsImpl ?? statfsSync)(path);
		const blockSize = Number(stats.bsize);
		const totalBlocks = Number(stats.blocks);
		const freeBlocks = Number(stats.bavail);
		if (![blockSize, totalBlocks, freeBlocks].every((value) => Number.isFinite(value) && value >= 0)) {
			return unavailable(`${path} reported non-numeric filesystem statistics`);
		}
		const totalBytes = totalBlocks * blockSize;
		if (totalBytes <= 0) return unavailable(`${path} reported zero total bytes`);
		const freeBytes = Math.min(freeBlocks * blockSize, totalBytes);
		return { available: true, totalBytes, freeBytes, freeFraction: freeBytes / totalBytes, source: "statfs" };
	} catch (error) {
		return unavailable(`${path} statfs failed: ${(error as Error).message}`);
	}
}
