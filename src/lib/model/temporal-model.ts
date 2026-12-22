import { DEFAULT_MAX_SAMPLES, SampleSeries, type SampleSeriesData } from "./statistics";

/** Serializable bounded sample series for the available temporal baseline scopes. */
export interface TemporalModelData {
	/** Baseline containing observations across all times. */
	global: SampleSeriesData;
	/** Time-of-day baselines keyed by bucket index. */
	timeBuckets: Record<string, SampleSeriesData>;
	/** Weekday and time-of-day baselines keyed by their combination. */
	contextBuckets: Record<string, SampleSeriesData>;
}

/** Selected baseline and the scope that supplied it. */
export interface Baseline {
	/** Retained sample series used to evaluate a value. */
	series: SampleSeries;
	/** Most specific sufficiently trained scope, or the global fallback. */
	scope: "context" | "time" | "global";
}

/**
 * Stores only bounded samples per broad baseline, time bucket and optional day context.
 * The selection cascade avoids treating a sparse context as a reliable baseline.
 */
export class TemporalModel {
	private readonly global: SampleSeries;
	private readonly timeBuckets = new Map<string, SampleSeries>();
	private readonly contextBuckets = new Map<string, SampleSeries>();

	/**
	 * Initializes and restores the bounded temporal sample series.
	 *
	 * @param bucketMinutes Duration of each time-of-day bucket.
	 * @param maxSamples Maximum samples retained per series.
	 * @param data Optional serialized series to restore.
	 */
	public constructor(
		private readonly bucketMinutes: number,
		private readonly maxSamples = DEFAULT_MAX_SAMPLES,
		data?: TemporalModelData,
	) {
		this.global = new SampleSeries(maxSamples, data?.global.values);
		for (const [key, series] of Object.entries(data?.timeBuckets ?? {})) {
			this.timeBuckets.set(key, new SampleSeries(maxSamples, series.values));
		}
		for (const [key, series] of Object.entries(data?.contextBuckets ?? {})) {
			this.contextBuckets.set(key, new SampleSeries(maxSamples, series.values));
		}
	}

	/**
	 * Adds an observation to the global and any enabled narrower baseline scopes.
	 *
	 * @param value Numeric observation to retain.
	 * @param timestamp Observation timestamp in milliseconds.
	 * @param useTimeContext Whether to populate time-of-day buckets.
	 * @param useWeekdayContext Whether to populate weekday and time buckets.
	 */
	public add(value: number, timestamp: number, useTimeContext: boolean, useWeekdayContext: boolean): void {
		this.global.add(value);
		if (!useTimeContext) {
			return;
		}
		const timeKey = this.getTimeKey(timestamp);
		this.getOrCreate(this.timeBuckets, timeKey).add(value);
		if (useWeekdayContext) {
			this.getOrCreate(this.contextBuckets, `${this.getDayKey(timestamp)}:${timeKey}`).add(value);
		}
	}

	/**
	 * Selects the most specific sufficiently populated baseline, falling back to the global series.
	 *
	 * @param timestamp Observation timestamp in milliseconds.
	 * @param minSamples Minimum evidence required for a narrower baseline.
	 * @param useTimeContext Whether to consider time-of-day baselines.
	 * @param useWeekdayContext Whether to consider weekday and time baselines.
	 */
	public baseline(
		timestamp: number,
		minSamples: number,
		useTimeContext: boolean,
		useWeekdayContext: boolean,
	): Baseline {
		if (useTimeContext) {
			const timeKey = this.getTimeKey(timestamp);
			if (useWeekdayContext) {
				const contextual = this.contextBuckets.get(`${this.getDayKey(timestamp)}:${timeKey}`);
				if (contextual && contextual.count >= minSamples) {
					return { series: contextual, scope: "context" };
				}
			}
			const time = this.timeBuckets.get(timeKey);
			if (time && time.count >= minSamples) {
				return { series: time, scope: "time" };
			}
		}
		return { series: this.global, scope: "global" };
	}

	/** Number of observations retained in the global sample series. */
	public get sampleCount(): number {
		return this.global.count;
	}

	/** Serializes all bounded temporal baseline scopes. */
	public toJSON(): TemporalModelData {
		return {
			global: this.global.toJSON(),
			timeBuckets: Object.fromEntries([...this.timeBuckets].map(([key, value]) => [key, value.toJSON()])),
			contextBuckets: Object.fromEntries([...this.contextBuckets].map(([key, value]) => [key, value.toJSON()])),
		};
	}

	private getOrCreate(map: Map<string, SampleSeries>, key: string): SampleSeries {
		let series = map.get(key);
		if (!series) {
			series = new SampleSeries(this.maxSamples);
			map.set(key, series);
		}
		return series;
	}

	private getTimeKey(timestamp: number): string {
		const date = new Date(timestamp);
		return String(Math.floor((date.getHours() * 60 + date.getMinutes()) / this.bucketMinutes));
	}

	private getDayKey(timestamp: number): string {
		return String(new Date(timestamp).getDay());
	}
}
