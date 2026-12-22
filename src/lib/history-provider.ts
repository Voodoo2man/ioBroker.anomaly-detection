/** A numerical state sample returned by a history provider. */
export interface HistorySample {
	/** Numeric state value. */
	value: number;
	/** Unix timestamp in milliseconds. */
	timestamp: number;
}

/** Generic access contract for an ioBroker history adapter. */
export interface HistoryProvider {
	/** Loads raw history samples for a state and time range. */
	getHistory(sourceId: string, start: number, end: number, limit: number): Promise<unknown>;
}

/** Normalized history with diagnostics from the original response. */
export interface SanitizedHistoryResult {
	/** Sorted, deduplicated and optionally downsampled measurements. */
	samples: HistorySample[];
	/** Number of valid measurements before deduplication. */
	validSamples: number;
	/** Count of measurements removed due to duplicate timestamps. */
	duplicateSamplesRemoved: number;
}

/** Inclusive Unix-millisecond bounds of a history request. */
export interface HistoryRange {
	/** Earliest permitted measurement timestamp. */
	start: number;
	/** Latest permitted measurement timestamp. */
	end: number;
}

export type HistoryAggregation = "none" | "minmax";

/** Parameters passed to the history provider message API. */
export interface HistoryRequestOptions {
	/** Inclusive start in epoch milliseconds. */
	start: number;
	/** Inclusive end in epoch milliseconds. */
	end: number;
	/** Requested raw or min/max aggregation. */
	aggregate: HistoryAggregation;
	/** Desired number of returned entries. */
	count: number;
	/** Do not silently drop coverage of the oldest part of the interval. */
	returnNewestEntries: false;
}

/**
 * Builds a bounded history provider request.
 *
 * @param start Inclusive request start.
 * @param end Inclusive request end.
 * @param count Maximum number of entries to request.
 * @param aggregate Requested aggregation.
 */
export function createHistoryRequestOptions(
	start: number,
	end: number,
	count: number,
	aggregate: HistoryAggregation = "none",
): HistoryRequestOptions {
	return { start, end, aggregate, count, returnNewestEntries: false };
}

function parseFiniteNumber(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value !== "string" || value.trim() === "") {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Normalizes the result shapes commonly returned by ioBroker history adapters.
 * Duplicate timestamps keep the final value; evenly spaced downsampling preserves whole-range coverage.
 *
 * @param raw History response to normalize.
 * @param limit Maximum number of representative samples.
 * @param preserveTimestamps Timestamps that must remain represented when reducing the sample count.
 */
export function sanitizeHistory(
	raw: unknown,
	limit: number,
	preserveTimestamps: readonly number[] = [],
): HistorySample[] {
	return sanitizeHistoryWithDiagnostics(raw, limit, preserveTimestamps).samples;
}

/**
 * Validates provider values, metadata, ordering and duplicates before sampling.
 *
 * @param raw History provider response.
 * @param limit Maximum number of representative samples.
 * @param preserveTimestamps Timestamps to retain when reducing sample count.
 * @param range Optional inclusive time filter.
 */
export function sanitizeHistoryWithDiagnostics(
	raw: unknown,
	limit: number,
	preserveTimestamps: readonly number[] = [],
	range?: HistoryRange,
): SanitizedHistoryResult {
	if (!Number.isInteger(limit) || limit < 1) {
		return { samples: [], validSamples: 0, duplicateSamplesRemoved: 0 };
	}
	interface RawResponse {
		/** Returned history rows. */
		result?: unknown;
	}
	interface RawEntry {
		/** Recorded measurement value. */
		val?: unknown;
		/** Recorded measurement timestamp. */
		ts?: unknown;
		/** Optional acknowledgement metadata. */
		ack?: unknown;
		/** Optional quality metadata. */
		q?: unknown;
	}
	const entries = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object" && Array.isArray((raw as RawResponse).result)
			? ((raw as RawResponse).result as unknown[])
			: [];
	const byTimestamp = new Map<number, HistorySample>();
	let validSamples = 0;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") {
			continue;
		}
		const candidate = entry as RawEntry;
		// Some providers do not include quality/ack metadata. Keep those compatible;
		// where present, accept boolean/0-1 or database string representations of acknowledged good values only.
		if (candidate.ack != null && candidate.ack !== true && candidate.ack !== 1 && candidate.ack !== "1") {
			continue;
		}
		if (candidate.q != null && candidate.q !== 0 && candidate.q !== "0") {
			continue;
		}
		const value = parseFiniteNumber(candidate.val);
		const timestamp = parseFiniteNumber(candidate.ts);
		if (
			value !== undefined &&
			timestamp !== undefined &&
			timestamp > 0 &&
			(!range || (timestamp >= range.start && timestamp <= range.end))
		) {
			validSamples++;
			byTimestamp.set(timestamp, { value, timestamp });
		}
	}
	const sorted = [...byTimestamp.values()].sort((left, right) => left.timestamp - right.timestamp);
	if (sorted.length <= limit) {
		return {
			samples: sorted,
			validSamples,
			duplicateSamplesRemoved: validSamples - sorted.length,
		};
	}
	if (limit === 1) {
		return { samples: [sorted[0]], validSamples, duplicateSamplesRemoved: validSamples - sorted.length };
	}
	const protectedSamples = sorted.filter(sample => preserveTimestamps.includes(sample.timestamp));
	if (protectedSamples.length >= limit) {
		return {
			samples: protectedSamples.slice(0, limit),
			validSamples,
			duplicateSamplesRemoved: validSamples - sorted.length,
		};
	}
	const result: HistorySample[] = [...protectedSamples];
	const protectedSet = new Set(protectedSamples.map(sample => sample.timestamp));
	const candidates = sorted.filter(sample => !protectedSet.has(sample.timestamp));
	const remaining = limit - result.length;
	for (let index = 0; index < remaining; index++) {
		result.push(candidates[Math.round((index * (candidates.length - 1)) / Math.max(1, remaining - 1))]);
	}
	return {
		samples: result.sort((left, right) => left.timestamp - right.timestamp),
		validSamples,
		duplicateSamplesRemoved: validSamples - sorted.length,
	};
}
