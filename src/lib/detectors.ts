import { clamp, type SampleSeries } from "./model/statistics";

/** Result produced by an anomaly detector. */
export interface DetectorResult {
	/** Detector identifier. */
	name: "value" | "context" | "rate" | "stuck" | "changePoint" | "trend";
	/** Normalized anomaly score from 0 to 100. */
	score: number;
	/** Human-readable explanation of the result. */
	reason: string;
	/** Stable machine-readable reason code. */
	reasonCode?:
		| "unexpected_value"
		| "context_deviation"
		| "unexpected_rate_change"
		| "stuck_value"
		| "persistent_level_shift"
		| "unusual_trend";
}

/**
 * Scores deviation from the learned median using median absolute deviation.
 *
 * @param value Current numeric observation.
 * @param series Retained baseline samples.
 * @param minimumSamples Minimum evidence required to evaluate.
 * @param sensitivity Robust deviation used to scale the score.
 */
export function detectMadDeviation(
	value: number,
	series: SampleSeries,
	minimumSamples: number,
	sensitivity: number,
): DetectorResult | undefined {
	if (series.count < minimumSamples) {
		return undefined;
	}
	const median = series.median();
	const mad = series.mad();
	if (median === undefined || mad === undefined) {
		return undefined;
	}
	const deviation = Math.abs(value - median);
	const robustZ = mad === 0 ? (deviation === 0 ? 0 : Number.POSITIVE_INFINITY) : (0.6745 * deviation) / mad;
	const score = robustZ === Number.POSITIVE_INFINITY ? 100 : clamp((robustZ / sensitivity) * 100, 0, 100);
	return {
		name: "value",
		score,
		reason: "Value is significantly outside the normal range for this time period",
		reasonCode: "unexpected_value",
	};
}

/**
 * Scores an unusual rate of change against the learned rate distribution.
 *
 * @param rate Current calculated rate, if available.
 * @param series Retained baseline rate samples.
 * @param minimumSamples Minimum evidence required to evaluate.
 * @param sensitivity Robust deviation used to scale the score.
 */
export function detectRateDeviation(
	rate: number | undefined,
	series: SampleSeries,
	minimumSamples: number,
	sensitivity: number,
): DetectorResult | undefined {
	if (rate === undefined || !Number.isFinite(rate) || series.count < minimumSamples) {
		return undefined;
	}
	const median = series.median();
	const mad = series.mad();
	if (median === undefined || mad === undefined) {
		return undefined;
	}
	const deviation = Math.abs(rate - median);
	const robustZ = mad === 0 ? (deviation === 0 ? 0 : Number.POSITIVE_INFINITY) : (0.6745 * deviation) / mad;
	const score = robustZ === Number.POSITIVE_INFINITY ? 100 : clamp((robustZ / sensitivity) * 100, 0, 100);
	return { name: "rate", score, reason: "Rate of change is unusually high", reasonCode: "unexpected_rate_change" };
}

/**
 * Detects unchanged values whose duration exceeds the configured threshold.
 *
 * @param repeatedSince Timestamp when the value last began repeating.
 * @param timestamp Timestamp of the current observation.
 * @param stuckDurationMinutes Configured minimum duration for stuck-value detection.
 */
export function detectStuck(
	repeatedSince: number | undefined,
	timestamp: number,
	stuckDurationMinutes: number,
): DetectorResult | undefined {
	if (repeatedSince === undefined || timestamp < repeatedSince) {
		return undefined;
	}
	const duration = timestamp - repeatedSince;
	const limit = stuckDurationMinutes * 60_000;
	if (limit <= 0 || duration < limit) {
		return undefined;
	}
	return {
		name: "stuck",
		score: clamp((duration / limit) * 50, 50, 100),
		reason: "Value has remained unchanged significantly longer than configured",
		reasonCode: "stuck_value",
	};
}
