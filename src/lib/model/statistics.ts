export const MODEL_SCHEMA_VERSION = 2;
export const DEFAULT_MAX_SAMPLES = 240;

/** Serializable sample reservoir data. */
export interface SampleSeriesData {
	/** Retained finite samples in observation order. */
	values: number[];
}

/** A bounded sample reservoir. Keeping samples rather than raw history makes median and MAD robust and restart-safe. */
export class SampleSeries {
	private readonly values: number[];
	private cachedMedian: number | undefined;
	private cachedMad: number | undefined;

	/**
	 * Initializes a bounded series from optional persisted samples.
	 *
	 * @param maxSamples Maximum retained samples.
	 * @param values Previously retained samples, oldest first.
	 */
	public constructor(
		private readonly maxSamples = DEFAULT_MAX_SAMPLES,
		values: number[] = [],
	) {
		this.values = values.filter(Number.isFinite).slice(-maxSamples);
	}

	/**
	 * Adds a finite observation, evicting older samples and invalidating cached statistics.
	 *
	 * @param value New measured value.
	 */
	public add(value: number): void {
		if (!Number.isFinite(value)) {
			return;
		}
		this.cachedMedian = undefined;
		this.cachedMad = undefined;
		this.values.push(value);
		if (this.values.length > this.maxSamples) {
			this.values.splice(0, this.values.length - this.maxSamples);
		}
	}

	/** Number of retained observations. */
	public get count(): number {
		return this.values.length;
	}

	/** Returns the median of retained samples, reusing it until the series changes. */
	public median(): number | undefined {
		return (this.cachedMedian ??= median(this.values));
	}

	/** Returns the median absolute deviation of the retained samples. */
	public mad(): number | undefined {
		const center = this.median();
		return center === undefined
			? undefined
			: (this.cachedMad ??= median(this.values.map(value => Math.abs(value - center))));
	}

	/** Copies the samples for persistence without storing derived statistics. */
	public toJSON(): SampleSeriesData {
		return { values: [...this.values] };
	}
}

/**
 * Computes the median of finite values without changing the input.
 *
 * @param values Unsorted observations.
 */
export function median(values: readonly number[]): number | undefined {
	const finite = values.filter(Number.isFinite).sort((left, right) => left - right);
	if (finite.length === 0) {
		return undefined;
	}
	const middle = Math.floor(finite.length / 2);
	if (finite.length % 2 !== 0) {
		return finite[middle];
	}
	const lower = finite[middle - 1];
	const upper = finite[middle];
	// Avoid overflowing when two large finite values have the same sign. For
	// opposite signs, halve first so the subtraction cannot overflow.
	return lower < 0 && upper > 0 ? lower / 2 + upper / 2 : lower + (upper - lower) / 2;
}

/**
 * Restricts a numerical result to an inclusive range.
 *
 * @param value Result to bound.
 * @param min Lower bound.
 * @param max Upper bound.
 */
export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
