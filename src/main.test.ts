import { expect } from "chai";
import { AdvancedDetectors } from "./lib/advanced-detectors";
import { createContextPart } from "./lib/context-value";
import {
	contextValue,
	isMeasuredNumber,
	OrderedStateInputs,
	ownRetrainSourceId,
	missingSourceHealthFindings,
} from "./lib/runtime-input";
import { legacySourceId, isGeneratedSourceId, resolveSourceStorage } from "./lib/source-identity";
import { detectMadDeviation, detectRateDeviation, detectStuck } from "./lib/detectors";
import { createHistoryRequestOptions, sanitizeHistory, sanitizeHistoryWithDiagnostics } from "./lib/history-provider";
import {
	HistorySourceResolver,
	isCompleteInstanceId,
	selectHistorySource,
	type HistoryObjectStore,
} from "./lib/history-source-resolver";
import { ContextualModel } from "./lib/model/contextual-model";
import { SampleSeries } from "./lib/model/statistics";
import { TemporalModel } from "./lib/model/temporal-model";
import { scoreDetectors } from "./lib/scoring";
import { decisionRangeFor, evaluateCurrentSourceValue, parseStoredModel, SourceMonitor } from "./lib/source-monitor";
const chartYDomain = (values: readonly number[], bounds: readonly number[] = []): { min: number; max: number } => {
	const numeric = [...values, ...bounds].filter(value => Number.isFinite(value));
	if (numeric.length === 0) {
		return { min: 0, max: 1 };
	}
	const rawMin = Math.min(...numeric);
	const rawMax = Math.max(...numeric);
	const rawSpan = rawMax - rawMin || Math.max(1, Math.abs(rawMax) * 0.01);
	return { min: rawMin >= 0 ? 0 : rawMin - rawSpan * 0.05, max: rawMax + rawSpan * 0.05 };
};

const makeSeries = (values: number[]): SampleSeries => new SampleSeries(240, values);

describe("history provider request options", () => {
	it("uses min/max aggregation for charts and raw values by default", () => {
		expect(createHistoryRequestOptions(100, 200, 500, "minmax")).to.deep.equal({
			start: 100,
			end: 200,
			aggregate: "minmax",
			count: 500,
			returnNewestEntries: false,
		});
		expect(createHistoryRequestOptions(100, 200, 1000).aggregate).to.equal("none");
	});
});

describe("robust statistical detectors", () => {
	it("keeps the chart axis at or above zero for non-negative values", () => {
		expect(chartYDomain([0, 140, 342], [318, 323]).min).to.equal(0);
	});
	it("allows a negative chart axis when real negative values exist", () => {
		expect(chartYDomain([-2, 0, 10]).min).to.be.lessThan(0);
	});
	it("preserves diagnostic timestamps when history is downsampled", () => {
		const samples = sanitizeHistory(
			Array.from({ length: 10 }, (_, index) => ({ val: index, ts: 1_000 + index })),
			4,
			[1_005],
		);
		expect(samples.map(sample => sample.timestamp)).to.include(1_005);
		expect(samples).to.have.length(4);
	});
	it("derives the displayed decision range from the detector threshold", () => {
		const range = decisionRangeFor(320, 2, 3.5, 70);
		expect(range?.low).to.be.closeTo(312.735, 0.001);
		expect(range?.high).to.be.closeTo(327.265, 0.001);
	});
	it("keeps normal values low and identifies an obvious MAD outlier", () => {
		const series = makeSeries([9.8, 10, 10.1, 10.2, 9.9, 10.05]);
		expect(detectMadDeviation(10.1, series, 5, 3.5)?.score).to.be.lessThan(50);
		expect(detectMadDeviation(30, series, 5, 3.5)?.score).to.equal(100);
	});

	it("handles constant, negative, decimal and insufficient samples safely", () => {
		expect(detectMadDeviation(1, makeSeries([1, 1, 1, 1, 1]), 5, 3.5)?.score).to.equal(0);
		expect(detectMadDeviation(2, makeSeries([1, 1, 1, 1, 1]), 5, 3.5)?.score).to.equal(100);
		expect(
			detectMadDeviation(-12.4, makeSeries([-12.2, -12.3, -12.1, -12.2, -12.3]), 5, 3.5)?.score,
		).to.be.greaterThan(0);
		expect(detectMadDeviation(10, makeSeries([10, 11]), 5, 3.5)).to.equal(undefined);
	});

	it("calculates rates over elapsed time and rejects invalid intervals", () => {
		const rates = makeSeries([0.9, 1, 1.1, 1, 0.95]);
		expect(detectRateDeviation(1, rates, 5, 3.5)?.score).to.be.lessThan(50);
		expect(detectRateDeviation(10, rates, 5, 3.5)?.score).to.equal(100);
		expect(detectRateDeviation(undefined, rates, 5, 3.5)).to.equal(undefined);
	});

	it("only declares a stuck value after repeated updates exceed the configured duration", () => {
		expect(detectStuck(1_000, 60_000, 2)).to.equal(undefined);
		expect(detectStuck(1_000, 121_000, 2)?.score).to.be.at.least(50);
	});
});

describe("temporal model", () => {
	it("uses time and weekday context, then falls back to time and global samples", () => {
		const mondayNine = new Date(2026, 0, 5, 9, 0).getTime();
		const sundayNine = new Date(2026, 0, 4, 9, 0).getTime();
		const model = new TemporalModel(60);
		for (let index = 0; index < 5; index++) {
			model.add(10, mondayNine + index, true, true);
		}
		for (let index = 0; index < 5; index++) {
			model.add(20, sundayNine + index, true, true);
		}
		expect(model.baseline(mondayNine, 5, true, true).scope).to.equal("context");
		expect(model.baseline(new Date(2026, 0, 6, 9, 0).getTime(), 5, true, true).scope).to.equal("time");
		expect(model.baseline(new Date(2026, 0, 6, 10, 0).getTime(), 5, true, true).scope).to.equal("global");
	});
});

describe("advanced detection", () => {
	it("keeps context baselines separate and bounds their count", () => {
		const model = new ContextualModel(60, 2);
		for (let index = 0; index < 5; index++) {
			model.add("on=false", 0, index, false, false);
		}
		expect(model.baseline("on=false", 10, 5, false, false)?.series.median()).to.equal(0);
		model.add("mode=eco", 1, 11, false, false);
		model.add("mode=boost", 2, 12, false, false);
		expect(Object.keys(model.toJSON().contexts)).to.deep.equal(["mode=eco", "mode=boost"]);
	});

	it("requires persistence for a level shift and detects a timestamp-based trend", () => {
		const change = new AdvancedDetectors();
		let changeResult;
		for (let index = 0; index < 14; index++) {
			changeResult = change.observe(20, index * 60_000, 0, 2, true, false, 3.5);
		}
		expect(changeResult?.changePoint?.reason).to.equal("Persistent upward level shift detected");
		const trend = new AdvancedDetectors();
		let trendResult;
		for (let index = 0; index < 12; index++) {
			trendResult = trend.observe(index, index * 60 * 60 * 1000, 0, 1, false, true, 3.5);
		}
		expect(trendResult?.trend?.reason).to.equal("Sustained upward trend outside normal behavior");
	});
});

describe("context-aware monitoring", () => {
	const settings = {
		enabled: true,
		id: "alias.0.tv.power",
		minimumSamples: 5,
		timeContext: false,
		enableContext: true,
		enableRate: true,
		enableStuck: false,
		enableChangePoint: true,
		enableTrend: true,
		minimumAnomalyDurationMinutes: 0,
	};
	const on = "alias.0.tv.relay=boolean:true";
	const off = "alias.0.tv.relay=boolean:false";

	it("preserves valid falsy context values and supported string values", () => {
		expect(createContextPart("relay", false)).to.equal("relay=boolean:false");
		expect(createContextPart("relay", true)).to.equal("relay=boolean:true");
		expect(createContextPart("load", 0, 5)).to.equal("load=number:0:5");
		expect(createContextPart("load", 1, 5)).to.equal("load=number:0:5");
		expect(createContextPart("mode", "off")).to.equal("mode=string:off");
		expect(createContextPart("mode", "on")).to.equal("mode=string:on");
	});

	it("uses a mature OFF context for normal zero power and flags an unexpected load", () => {
		const monitor = new SourceMonitor({ ...settings, enableRate: false });
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 6; index++) {
			monitor.observe(300 + (index % 2) * 10, start + index * 60_000, on);
		}
		for (let index = 0; index < 6; index++) {
			monitor.observe(0, start + (index + 6) * 60_000, off);
		}
		const normal = monitor.observe(0, start + 12 * 60_000, off)!;
		expect(normal.expected).to.equal(0);
		expect(normal.score).to.equal(0);
		expect(normal.detected).to.equal(false);
		expect(normal.baselineScope).to.equal("context");
		expect(normal.activeContext).to.equal("alias.0.tv.relay=false");
		expect(normal.baselineSampleCount).to.be.at.least(5);
		expect(normal.contextSampleCount).to.be.at.least(5);
		expect(normal.relevantSampleCount).to.equal(normal.contextSampleCount);
		expect(normal.relevantSampleScope).to.equal("context");
		expect(normal.evaluationAvailable).to.equal(true);
		expect(normal.statusCode).to.equal("normal");
		expect(normal.actual).to.equal(0);
		const anomaly = monitor.observe(150, start + 13 * 60_000, off)!;
		expect(anomaly.score).to.equal(100);
		expect(anomaly.reason).to.equal("Value is significantly outside the normal range for the current context");
	});

	it("keeps zero distinct from missing values across context changes", () => {
		const monitor = new SourceMonitor({
			...settings,
			enableRate: false,
			minimumAnomalyDurationMinutes: 0,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 6; index++) {
			monitor.observe(0, start + index * 60_000, off);
		}
		for (let index = 0; index < 6; index++) {
			monitor.observe(320, start + (index + 6) * 60_000, on);
		}
		const onResult = monitor.observe(320, start + 12 * 60_000, on)!;
		expect(onResult.actual).to.equal(320);
		expect(onResult.statusCode).to.equal("normal");
		const offResult = monitor.observe(0, start + 13 * 60_000, off)!;
		expect(offResult.actual).to.equal(0);
		expect(offResult.statusCode).to.equal("normal");
		expect(monitor.observe(null, start + 14 * 60_000, off)).to.equal(undefined);
		expect(monitor.observe(undefined, start + 15 * 60_000, off)).to.equal(undefined);
	});

	it("keeps a new valid context in learning instead of scoring it against an unrelated global baseline", () => {
		const monitor = new SourceMonitor(settings);
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 30; index++) {
			monitor.observe(300, start + index * 60_000, on);
		}
		const newOffContext = monitor.observe(0, start + 30 * 60_000, off)!;
		expect(newOffContext.expected).to.equal(undefined);
		expect(newOffContext.score).to.equal(0);
		expect(newOffContext.status).to.equal("learning");
		expect(newOffContext.reason).to.equal("Insufficient data for the current context");
		expect(newOffContext.baselineScope).to.equal("insufficient");
		expect(newOffContext.baselineSampleCount).to.equal(0);
		expect(newOffContext.contextSampleCount).to.equal(1);
		expect(newOffContext.relevantSampleCount).to.equal(1);
		expect(newOffContext.relevantSampleScope).to.equal("context");
		expect(newOffContext.evaluationAvailable).to.equal(false);
		expect(newOffContext.sampleCount).to.equal(31);
	});

	it("does not compare or learn global rates while a new context is still learning", () => {
		const baselineMonitor = new SourceMonitor({ ...settings, enableContext: false });
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 8; index++) {
			baselineMonitor.observe(300, start + index * 60_000);
		}
		const monitor = new SourceMonitor(settings, baselineMonitor.toJSON());
		const beforeRateSamples = monitor.toJSON().rate.global.values.length;
		monitor.observe(0, start + 8 * 60_000, off);
		const newContext = monitor.observe(600, start + 9 * 60_000, off)!;
		expect(newContext.statusCode).to.equal("learning");
		expect(newContext.detectors.map(detector => detector.name)).not.to.include("rate");
		expect(newContext.score).to.equal(0);
		expect(monitor.toJSON().rate.global.values).to.have.length(beforeRateSamples);
	});

	it("shows the global baseline reason when no usable context baseline is selected", () => {
		const monitor = new SourceMonitor({ ...settings, enableContext: false, enableRate: false });
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 5; index++) {
			monitor.observe(300, start + index * 60_000);
		}
		const result = monitor.observe(0, start + 5 * 60_000)!;
		expect(result.expected).to.equal(300);
		expect(result.score).to.equal(100);
		expect(result.baselineScope).to.equal("global");
		expect(result.reason).to.equal("Value is significantly outside the learned global normal range");
	});

	it("suppresses rate and residual detectors at context transitions and restores context diagnostics", () => {
		const monitor = new SourceMonitor(settings);
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 6; index++) {
			monitor.observe(300, start + index * 60_000, on);
		}
		for (let index = 0; index < 6; index++) {
			monitor.observe(0, start + (index + 6) * 60_000, off);
		}
		const switchedOn = monitor.observe(300, start + 12 * 60_000, on)!;
		expect(switchedOn.score).to.equal(0);
		expect(switchedOn.reason).to.equal("Normal");
		expect(switchedOn.baselineScope).to.equal("context");
		const restored = new SourceMonitor(settings, monitor.toJSON());
		const restoredOff = restored.observe(0, start + 13 * 60_000, off)!;
		expect(restoredOff.score).to.equal(0);
		expect(restoredOff.baselineScope).to.equal("context");
		expect(restoredOff.activeContext).to.equal("alias.0.tv.relay=false");
		expect(restoredOff.baselineSampleCount).to.be.at.least(5);
	});

	it("does not carry ON level-shift state into a learned OFF context", () => {
		const monitor = new SourceMonitor({
			...settings,
			enableRate: false,
			enableTrend: true,
			enableChangePoint: true,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 8; index++) {
			monitor.observe(0, start + index * 60_000, off);
		}
		for (let index = 0; index < 8; index++) {
			monitor.observe(320, start + (index + 8) * 60_000, on);
		}
		monitor.observe(320, start + 16 * 60_000, on);
		monitor.observe(100, start + 17 * 60_000, on);
		monitor.observe(320, start + 18 * 60_000, on);
		const result = monitor.observe(0, start + 19 * 60_000, off)!;
		expect(result.expected).to.equal(0);
		expect(result.score).to.equal(0);
		expect(result.reasonCode).to.equal("normal");
		expect(result.statusCode).to.equal("normal");
		expect(result.detectors.some(detector => detector.name === "changePoint")).to.equal(false);
		expect(result.detectors.some(detector => detector.name === "trend")).to.equal(false);
	});
});

describe("scoring and learning lifecycle", () => {
	it("combines enabled detectors, clamps output, and boosts detector agreement", () => {
		expect(scoreDetectors([]).score).to.equal(0);
		const one = scoreDetectors([{ name: "value", score: 40, reason: "value" }]);
		const several = scoreDetectors([
			{ name: "value", score: 100, reason: "value" },
			{ name: "rate", score: 100, reason: "rate" },
		]);
		expect(one.score).to.equal(40);
		expect(one.reason).to.equal("Normal");
		expect(one.reasonCode).to.equal("normal");
		expect(several.score).to.equal(100);
		expect(several.reason).to.equal("Multiple anomaly detectors agree");
	});

	it("returns explainability details without treating detector scores as contributions", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 5,
			enableRate: false,
			anomalyThreshold: 70,
			minimumAnomalyDurationMinutes: 0,
			timeContext: false,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 5; index++) {
			const normal = monitor.observe(10, start + index * 60_000)!;
			expect(normal.statusCode).to.equal(index < 4 ? "insufficient_data" : "normal");
		}
		const anomaly = monitor.observe(100, start + 5 * 60_000)!;
		expect(anomaly.statusCode).to.equal("anomaly");
		expect(anomaly.reasonCode).to.equal("unexpected_value");
		expect(anomaly.expectedLow).to.equal(10);
		expect(anomaly.expectedHigh).to.equal(10);
		expect(anomaly.detectors).to.deep.include({ name: "value", score: 100, reasonCode: "unexpected_value" });
	});

	it("distinguishes a currently deviating value from a persisted anomaly", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 5,
			enableRate: false,
			anomalyThreshold: 70,
			minimumAnomalyDurationMinutes: 15,
			timeContext: false,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 5; index++) {
			monitor.observe(10, start + index * 60_000);
		}
		const deviating = monitor.observe(100, start + 5 * 60_000)!;
		expect(deviating.statusCode).to.equal("deviating");
		expect(deviating.detected).to.equal(false);
		expect(monitor.diagnosticSnapshots.at(-1)?.statusCode).to.equal("deviating");

		const confirmed = monitor.observe(100, start + 20 * 60_000)!;
		expect(confirmed.statusCode).to.equal("anomaly");
		expect(confirmed.detected).to.equal(true);
		expect(monitor.diagnosticSnapshots.at(-1)?.statusCode).to.equal("anomaly");
	});

	it("does not learn strong anomalies and restores a persisted model safely", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			enableRate: false,
			anomalyThreshold: 70,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 30; index++) {
			monitor.observe(10, start + index * 60_000);
		}
		const before = monitor.toJSON().value.global.values.length;
		const anomaly = monitor.observe(100, start + 31 * 60_000);
		expect(anomaly?.score).to.equal(100);
		expect(monitor.toJSON().value.global.values.length).to.equal(before);
		const restored = new SourceMonitor({ enabled: true, id: "test.0.value", enableRate: false }, monitor.toJSON());
		expect(restored.observe(10, start + 32 * 60_000)?.status).to.equal("monitoring");
		expect(parseStoredModel("not json")).to.deep.equal({});
		expect(parseStoredModel(JSON.stringify({ invalid: { schemaVersion: 99 } }))).to.deep.equal({});
	});

	it("reports a normal current evaluation after an anomaly recovers", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			enableRate: false,
			minimumAnomalyDurationMinutes: 0,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		for (let index = 0; index < 30; index++) {
			monitor.observe(10, start + index * 60_000);
		}
		const anomaly = monitor.observe(100, start + 31 * 60_000);
		expect(anomaly?.score).to.equal(100);
		expect(anomaly?.detected).to.equal(true);
		const recovered = monitor.observe(10, start + 32 * 60_000);
		expect(recovered?.score).to.equal(0);
		expect(recovered?.detected).to.equal(false);
		expect(recovered?.reason).to.equal("Normal");
	});
});

describe("historical bootstrap", () => {
	it("rejects invalid numeric values and timestamps while preserving valid zeros", () => {
		const history = sanitizeHistory(
			[
				{ val: 0, ts: 1_000 },
				{ val: "0", ts: "2000" },
				{ val: -2.5, ts: 3_000 },
				{ val: "12.5", ts: 4_000 },
				{ val: null, ts: 5_000 },
				{ val: undefined, ts: 6_000 },
				{ val: "", ts: 7_000 },
				{ val: "  ", ts: 8_000 },
				{ val: false, ts: 9_000 },
				{ val: true, ts: 10_000 },
				{ val: Number.NaN, ts: 11_000 },
				{ val: Number.POSITIVE_INFINITY, ts: 12_000 },
				{ val: 1, ts: null },
				{ val: 1, ts: "" },
				{ val: 1, ts: false },
				{ val: 1, ts: Number.NaN },
				{ val: 1, ts: Number.POSITIVE_INFINITY },
				{ val: 1, ts: 0 },
			],
			20,
		);

		expect(history).to.deep.equal([
			{ value: 0, timestamp: 1_000 },
			{ value: 0, timestamp: 2_000 },
			{ value: -2.5, timestamp: 3_000 },
			{ value: 12.5, timestamp: 4_000 },
		]);
	});

	it("sanitizes, orders, deduplicates and range-samples history responses", () => {
		const history = sanitizeHistory(
			{
				result: [
					{ val: "4", ts: 4_000 },
					{ val: 1, ts: 1_000 },
					{ val: "invalid", ts: 2_000 },
					{ val: 2, ts: 2_000 },
					{ val: 3, ts: 3_000 },
					{ val: 22, ts: 2_000 },
					{ val: 5, ts: 5_000 },
				],
			},
			3,
		);
		expect(history).to.deep.equal([
			{ value: 1, timestamp: 1_000 },
			{ value: 3, timestamp: 3_000 },
			{ value: 5, timestamp: 5_000 },
		]);
		expect(sanitizeHistory([], 0)).to.deep.equal([]);
	});

	it("reports raw, deduplicated, and removed history sizes before downsampling", () => {
		const result = sanitizeHistoryWithDiagnostics(
			[
				{ val: 1, ts: 1_000 },
				{ val: 2, ts: 1_000 },
				{ val: "invalid", ts: 2_000 },
				{ val: 3, ts: 3_000 },
			],
			2,
		);
		expect(result.validSamples).to.equal(3);
		expect(result.samples).to.have.length(2);
		expect(result.duplicateSamplesRemoved).to.equal(1);
		expect(result.validSamples).to.equal(result.samples.length + 1);
	});

	it("counts only valid records inside the requested segment range", () => {
		const result = sanitizeHistoryWithDiagnostics(
			[
				{ val: 1, ts: 999 },
				{ val: 2, ts: 1_000 },
				{ val: 3, ts: 1_000 },
				{ val: 4, ts: 2_000 },
			],
			10,
			[],
			{ start: 1_000, end: 1_500 },
		);
		expect(result.validSamples).to.equal(2);
		expect(result.samples).to.deep.equal([{ value: 3, timestamp: 1_000 }]);
		expect(result.duplicateSamplesRemoved).to.equal(1);
	});

	it("uses historical values and rates without inferring a stuck state across gaps", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 5,
			enableStuck: true,
			stuckDurationMinutes: 1,
		});
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		const samples = [10, 10, 10, 10, 10, 10_000].map((value, index) => ({
			value,
			timestamp: start + index * 60_000,
		}));
		const imported = monitor.bootstrapFromHistory(
			samples,
			"influxdb.0",
			"test.0.value",
			start,
			start + 6 * 60_000,
			"config-a",
		);
		expect(imported).to.equal(5);
		expect(monitor.hasSufficientData).to.equal(true);
		expect(monitor.bootstrapMatches("config-a")).to.equal(true);
		expect(monitor.toJSON().rate.global.values).to.have.length(4);
		const next = monitor.observe(10, start + 8 * 60_000);
		expect(next?.reason).to.not.include("stuck");
		const restored = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 5 }, monitor.toJSON());
		expect(restored.bootstrapMatches("config-a")).to.equal(true);
		expect(restored.bootstrapMatches("config-b")).to.equal(false);
	});

	it("reports retained model samples rather than the unbounded import size", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 5 });
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		const samples = Array.from({ length: 300 }, (_, index) => ({ value: 10, timestamp: start + index * 60_000 }));
		expect(monitor.bootstrapFromHistory(samples, "history.0", "test.0.value", start, start, "config-a")).to.equal(
			300,
		);
		expect(monitor.sampleCount).to.equal(240);
	});

	it("keeps a working anomaly model when history import is below minimumSamples", () => {
		const settings = { enabled: true, id: "test.0.value", minimumSamples: 2 };
		const monitor = new SourceMonitor(settings);
		monitor.observe(10, 1_000);
		monitor.observe(12, 2_000);
		const before = monitor.toJSON();

		const imported = monitor.replaceFromHistory(
			[{ value: 11, timestamp: 3_000 }],
			"history.0",
			"test.0.value",
			3_000,
			4_000,
			"config-b",
		);

		expect(imported).to.equal(0);
		expect(monitor.toJSON()).to.deep.equal(before);
	});

	it("preserves a full 240-sample model when a replacement import has one sample", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value" });
		const start = new Date(2026, 0, 1, 12, 0).getTime();
		monitor.bootstrapFromHistory(
			Array.from({ length: 240 }, (_, index) => ({ value: 10 + (index % 3), timestamp: start + index * 60_000 })),
			"history.0",
			"test.0.value",
			start,
			start + 239 * 60_000,
			"config-a",
		);
		const before = monitor.toJSON();

		const imported = monitor.replaceFromHistory(
			[{ value: 25, timestamp: start + 240 * 60_000 }],
			"history.0",
			"test.0.value",
			start + 240 * 60_000,
			start + 240 * 60_000,
			"config-b",
		);

		expect(imported).to.equal(0);
		expect(monitor.toJSON()).to.deep.equal(before);
	});

	it("accepts history imports at the minimum sample count", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 2 });
		monitor.observe(10, 1_000);
		monitor.observe(12, 2_000);

		const imported = monitor.replaceFromHistory(
			[
				{ value: 20, timestamp: 3_000 },
				{ value: 21, timestamp: 4_000 },
			],
			"history.0",
			"test.0.value",
			3_000,
			4_000,
			"config-b",
		);

		expect(imported).to.equal(2);
		expect(monitor.toJSON().lastValue).to.equal(21);
	});

	it("preserves live context baselines when replacing time and rate history", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 1,
			enableContext: true,
			timeContext: false,
			enableRate: false,
		});
		monitor.observe(10, 1_000, "mode:on");
		monitor.observe(12, 2_000, "mode:on");
		const contextBefore = monitor.toJSON().context;

		monitor.replaceFromHistory(
			[
				{ value: 20, timestamp: 3_000 },
				{ value: 21, timestamp: 4_000 },
			],
			"history.0",
			"test.0.value",
			3_000,
			4_000,
			"config-b",
		);

		expect(monitor.toJSON().context).to.deep.equal(contextBefore);
	});

	it("accepts imports above the configured minimum", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 2 });
		const imported = monitor.replaceFromHistory(
			[
				{ value: 20, timestamp: 3_000 },
				{ value: 21, timestamp: 4_000 },
				{ value: 22, timestamp: 5_000 },
			],
			"history.0",
			"test.0.value",
			3_000,
			5_000,
			"config-b",
		);

		expect(imported).to.equal(3);
		expect(monitor.hasSufficientData).to.equal(true);
	});

	it("allows a small initial history import to start a new source learning", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 30 });
		const imported = monitor.replaceFromHistory(
			[{ value: 20, timestamp: 3_000 }],
			"history.0",
			"test.0.value",
			3_000,
			3_000,
			"config-a",
		);

		expect(imported).to.equal(1);
		expect(monitor.hasSufficientData).to.equal(false);
		expect(monitor.toJSON().lastValue).to.equal(20);
	});

	it("replaces the old anomaly model only after history has usable samples", () => {
		const settings = { enabled: true, id: "test.0.value", minimumSamples: 2 };
		const monitor = new SourceMonitor(settings);
		monitor.observe(10, 1_000);
		monitor.observe(12, 2_000);

		const imported = monitor.replaceFromHistory(
			[
				{ value: 20, timestamp: 3_000 },
				{ value: 21, timestamp: 4_000 },
			],
			"history.0",
			"test.0.value",
			3_000,
			4_000,
			"config-b",
		);

		expect(imported).to.equal(2);
		expect(monitor.toJSON().lastValue).to.equal(21);
		expect(monitor.toJSON().lastTimestamp).to.equal(4_000);
		expect(monitor.bootstrapMatches("config-b")).to.equal(true);
	});
});

describe("restart sample deduplication", () => {
	it("represents missing current values without reusing an earlier value or inventing zero", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value" });
		monitor.observe(42, 1_000);
		const unavailable = evaluateCurrentSourceValue(monitor, undefined, undefined, undefined, 30, 2_000);

		expect(unavailable.actual).to.equal(undefined);
		expect(unavailable.statusCode).to.equal("unavailable");
		expect(unavailable.detected).to.equal(false);
		expect(monitor.sampleCount).to.equal(1);
		expect(monitor.toJSON().lastTimestamp).to.equal(1_000);
	});

	it("keeps both history retraining and live reset unavailable when no source state exists", () => {
		const historyMonitor = new SourceMonitor({ enabled: true, id: "test.0.history", minimumSamples: 2 });
		historyMonitor.replaceFromHistory(
			[
				{ value: 10, timestamp: 1_000 },
				{ value: 11, timestamp: 2_000 },
			],
			"history.0",
			"test.0.history",
			1_000,
			2_000,
			"history-config",
		);
		const historyResult = evaluateCurrentSourceValue(historyMonitor, undefined, undefined, undefined, 2, 3_000);

		const liveMonitor = new SourceMonitor({ enabled: true, id: "test.0.live", minimumSamples: 2 });
		liveMonitor.observe(10, 1_000);
		liveMonitor.reset();
		const liveResult = evaluateCurrentSourceValue(liveMonitor, undefined, undefined, undefined, 2, 3_000);

		expect(historyResult.actual).to.equal(undefined);
		expect(historyResult.statusCode).to.equal("unavailable");
		expect(historyMonitor.sampleCount).to.equal(2);
		expect(liveResult.actual).to.equal(undefined);
		expect(liveResult.statusCode).to.equal("unavailable");
		expect(liveMonitor.sampleCount).to.equal(0);
	});

	it("rejects a stale retrain-time value and leaves the prior model untouched", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value" });
		monitor.observe(42, 2_000);
		const result = evaluateCurrentSourceValue(monitor, 99, 1_000, undefined, 30, 3_000);

		expect(result.actual).to.equal(undefined);
		expect(result.statusCode).to.equal("unavailable");
		expect(monitor.sampleCount).to.equal(1);
		expect(monitor.toJSON().lastTimestamp).to.equal(2_000);
	});

	it("evaluates the current value after reset without relearning it or retaining an alarm", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 5,
			enableRate: false,
			enableChangePoint: false,
			enableTrend: false,
			minimumAnomalyDurationMinutes: 0,
		});
		for (let index = 0; index < 6; index++) {
			monitor.observe(10 + (index % 2), 10_000 + index);
		}
		const alarm = monitor.observe(100, 10_006);
		expect(alarm?.detected).to.equal(true);

		monitor.reset();
		const current = monitor.evaluateCurrent(100, 10_006);

		expect(current?.detected).to.equal(false);
		expect(current?.statusCode).to.equal("insufficient_data");
		expect(current?.evaluationAvailable).to.equal(false);
		expect(monitor.sampleCount).to.equal(0);
		expect(monitor.toJSON().lastTimestamp).to.equal(undefined);
		expect(monitor.diagnosticSnapshots).to.have.length(0);
	});

	it("evaluates valid zero and negative retrain-time values without adding a training event", () => {
		for (const value of [0, -12.5]) {
			const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 30 });
			monitor.observe(5, 1_000);
			const result = evaluateCurrentSourceValue(monitor, value, 2_000, undefined, 30, 3_000);
			expect(result.actual).to.equal(value);
			expect(result.statusCode).not.to.equal("unavailable");
			expect(monitor.sampleCount).to.equal(1);
			expect(monitor.toJSON().lastTimestamp).to.equal(1_000);
		}
	});

	it("keeps actual zero and negative source values available without learning them during refresh", () => {
		for (const value of [0, -12.5]) {
			const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 30 });
			monitor.observe(5, 1_000);
			const result = monitor.evaluateCurrent(value, 2_000);
			expect(result?.actual).to.equal(value);
			expect(result?.statusCode).not.to.equal("unavailable");
			expect(monitor.sampleCount).to.equal(1);
			expect(monitor.toJSON().lastTimestamp).to.equal(1_000);
		}
	});

	it("evaluates repeated and stale samples without learning them again", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 1,
			enableMad: false,
			enableRate: false,
		});
		const first = monitor.observe(0, 0);
		const initialSampleCount = monitor.sampleCount;

		expect(first).to.exist;
		expect(monitor.isNewTimestamp(0)).to.equal(false);
		const repeated = monitor.observe(5, 0);
		expect(repeated).to.exist;
		expect(repeated?.actual).to.equal(5);
		expect(monitor.diagnosticSnapshots).to.have.length(1);
		expect(monitor.sampleCount).to.equal(initialSampleCount);
		expect(monitor.toJSON().lastValue).to.equal(0);
		expect(monitor.observe(5, 1)).to.exist;
		expect(monitor.sampleCount).to.equal(initialSampleCount + 1);
		expect(monitor.toJSON().lastValue).to.equal(5);
		expect(monitor.toJSON().lastTimestamp).to.equal(1);
		expect(monitor.isNewTimestamp(1)).to.equal(false);
		expect(monitor.isNewTimestamp(2)).to.equal(true);
	});

	it("does not learn or advance deduplication when evaluating a repeated current value", () => {
		const monitor = new SourceMonitor({ enabled: true, id: "test.0.value", minimumSamples: 10 });
		monitor.observe(10, 1_000);
		const result = monitor.evaluateCurrent(20, 2_000);

		expect(result?.actual).to.equal(20);
		expect(monitor.sampleCount).to.equal(1);
		expect(monitor.toJSON().lastTimestamp).to.equal(1_000);
		expect(monitor.isNewTimestamp(2_000)).to.equal(true);
	});

	it("does not cache an invalid value timestamp before a valid correction arrives", () => {
		const monitor = new SourceMonitor({
			enabled: true,
			id: "test.0.value",
			minimumSamples: 1,
			enableMad: false,
			enableRate: false,
		});
		const invalid = monitor.observe("not numeric", 1_000);
		const valid = monitor.observe(0, 1_000);

		expect(invalid).to.equal(undefined);
		expect(valid?.actual).to.equal(0);
		expect(monitor.sampleCount).to.equal(1);
	});

	it("does not let an older context sample reset anomaly state or diagnostics", () => {
		const settings = {
			enabled: true,
			id: "test.0.value",
			enableContext: true,
			timeContext: false,
			enableRate: false,
			enableTrend: false,
			enableChangePoint: false,
			minimumSamples: 5,
			minimumAnomalyDurationMinutes: 0,
		};
		const monitor = new SourceMonitor(settings);
		const start = 10_000;
		for (let index = 0; index < 6; index++) {
			monitor.observe(10, start + index, "mode=on");
		}
		const anomaly = monitor.observe(100, start + 6, "mode=on");
		const diagnosticsBeforeStaleSample = monitor.diagnosticSnapshots.length;
		expect(anomaly?.detected).to.equal(true);

		const stale = monitor.observe(0, start + 3, "mode=off");

		expect(stale).to.exist;
		expect(monitor.diagnosticSnapshots).to.have.length(diagnosticsBeforeStaleSample);
		expect(monitor.observe(100, start + 7, "mode=on")?.detected).to.equal(true);
	});

	it("does not relearn a persisted sample across repeated restarts", () => {
		let persisted = new SourceMonitor({ enabled: true, id: "test.0.value" });
		persisted.observe(10, 1_000);

		for (let restart = 0; restart < 3; restart++) {
			const restored = new SourceMonitor({ enabled: true, id: "test.0.value" }, persisted.toJSON());
			const sampleCount = restored.sampleCount;
			expect(restored.observe(10, 1_000)).to.exist;
			expect(restored.sampleCount).to.equal(sampleCount);
			expect(restored.toJSON().lastTimestamp).to.equal(1_000);
			persisted = restored;
		}
	});
});

const historyState = (custom: Record<string, unknown> = {}, alias?: ioBroker.StateCommon["alias"]): ioBroker.Object =>
	({
		type: "state",
		common: { name: "History state", type: "number", role: "value", read: true, write: false, custom, alias },
		native: {},
	}) as ioBroker.StateObject;

const historyInstance = (enabled = true, getHistory = true): ioBroker.Object =>
	({
		type: "instance",
		common: { name: "History provider", enabled, getHistory },
		native: {},
	}) as ioBroker.InstanceObject;

const resolverFor = (objects: Record<string, ioBroker.Object>): HistorySourceResolver => {
	const store: HistoryObjectStore = {
		getForeignObjectAsync: id => Promise.resolve(objects[id]),
	};
	return new HistorySourceResolver(store);
};

describe("history source resolution", () => {
	it("returns only enabled supported providers for a direct state", async () => {
		const resolver = resolverFor({
			"sensor.0.value": historyState({ "influxdb.0": { enabled: true }, "history.0": { enabled: true } }),
			"system.adapter.influxdb.0": historyInstance(),
			"system.adapter.history.0": historyInstance(),
		});
		expect(await resolver.resolve("sensor.0.value")).to.deep.equal([
			{ instanceId: "history.0", sourceId: "sensor.0.value" },
			{ instanceId: "influxdb.0", sourceId: "sensor.0.value" },
		]);
	});

	it("excludes unconfigured, disabled and non-history providers", async () => {
		const resolver = resolverFor({
			"sensor.0.value": historyState({
				"influxdb.0": { enabled: false },
				"history.0": { enabled: true },
				"sql.0": { enabled: true },
			}),
			"system.adapter.history.0": historyInstance(false),
			"system.adapter.sql.0": historyInstance(true, false),
		});
		expect(await resolver.resolve("sensor.0.value")).to.deep.equal([]);
	});

	it("returns no provider for a state without history and supports sql instances", async () => {
		const resolver = resolverFor({
			"sensor.0.none": historyState(),
			"sensor.0.sql": historyState({ "sql.1": { enabled: true } }),
			"system.adapter.sql.1": historyInstance(),
		});
		expect(await resolver.resolve("sensor.0.none")).to.deep.equal([]);
		expect(await resolver.resolve("sensor.0.sql")).to.deep.equal([
			{ instanceId: "sql.1", sourceId: "sensor.0.sql" },
		]);
	});

	it("resolves alias history first and otherwise uses the read target", async () => {
		const resolver = resolverFor({
			"alias.0.water": historyState(
				{ "history.0": { enabled: true }, "influxdb.0": { enabled: true } },
				{ id: { read: "device.0.water", write: "device.0.water" } },
			),
			"device.0.water": historyState({ "influxdb.0": { enabled: true }, "sql.0": { enabled: true } }),
			"system.adapter.history.0": historyInstance(),
			"system.adapter.influxdb.0": historyInstance(),
			"system.adapter.sql.0": historyInstance(),
		});
		expect(await resolver.resolve("alias.0.water")).to.deep.equal([
			{ instanceId: "history.0", sourceId: "alias.0.water" },
			{ instanceId: "influxdb.0", sourceId: "alias.0.water" },
			{ instanceId: "sql.0", sourceId: "device.0.water" },
		]);
	});

	it("handles malformed aliases safely and rejects invalid persisted selections before a request", async () => {
		const resolver = resolverFor({
			"alias.0.broken": historyState({}, { id: { read: "", write: "" } }),
			"alias.0.missing": historyState({}, { id: "device.0.missing" }),
		});
		expect(await resolver.resolve("alias.0.broken")).to.deep.equal([]);
		expect(await resolver.resolve("alias.0.missing")).to.deep.equal([]);
		expect(isCompleteInstanceId("0")).to.equal(false);
		expect(() => selectHistorySource("alias.0.broken", "0", [])).to.throw("Invalid history instance '0'");
		expect(() => selectHistorySource("sensor.0.value", "influxdb.0", [])).to.throw("not enabled");
		expect(
			selectHistorySource("sensor.0.value", "influxdb.0", [
				{ instanceId: "influxdb.0", sourceId: "sensor.0.value" },
			]),
		).to.deep.equal({ instanceId: "influxdb.0", sourceId: "sensor.0.value" });
	});
});

describe("generated source cleanup", () => {
	const kept = "adapter.0.kept";
	const removed = "adapter.0.removed";
	const keepKey = legacySourceId(kept);
	const removeKey = legacySourceId(removed);
	it("deletes only the removed source tree and its persisted models", () => {
		const result = resolveSourceStorage(
			new Set([kept]),
			[
				{ safeId: keepKey, sourceId: kept },
				{ safeId: removeKey, sourceId: removed },
			],
			{ [keepKey]: { configuredSourceId: kept }, [removeKey]: { configuredSourceId: removed } },
			{ [removeKey]: { configuredSourceId: removed } },
		);
		expect(result.staleDeviceIds).to.deep.equal([removeKey]);
		expect(result.models).to.deep.equal({ [keepKey]: { configuredSourceId: kept } });
		expect(result.predictive).to.deep.equal({});
	});
	it("uses persisted source metadata rather than a model key alone", () => {
		const result = resolveSourceStorage(new Set([kept]), [], { [keepKey]: { configuredSourceId: removed } }, {});
		expect(result.models).to.deep.equal({});
	});
	it("retains configured sources even when their original state is temporarily unavailable", () => {
		const result = resolveSourceStorage(
			new Set([kept]),
			[{ safeId: keepKey, sourceId: kept }],
			{ [keepKey]: { configuredSourceId: undefined } },
			{},
		);
		expect(result.staleDeviceIds).to.deep.equal([]);
		expect(result.models).to.deep.equal({ [keepKey]: { configuredSourceId: kept } });
	});
	it("uses source metadata to distinguish similarly sanitized source IDs", () => {
		const a = "adapter.0.same-name";
		const b = "adapter_0_same-name";
		const ak = legacySourceId(a);
		const bk = legacySourceId(b);
		const result = resolveSourceStorage(
			new Set([a]),
			[
				{ safeId: ak, sourceId: a },
				{ safeId: bk, sourceId: b },
			],
			{ [ak]: { configuredSourceId: undefined }, [bk]: { configuredSourceId: undefined } },
			{},
		);
		expect(result.staleDeviceIds).to.deep.equal([bk]);
		expect(result.models).to.deep.equal({ [ak]: { configuredSourceId: a } });
	});
	it("retains unrecognized trees and lets a re-added source start without an old model", () => {
		const devices = [
			{ safeId: "user_created", sourceId: removed },
			{ safeId: "other.namespace", sourceId: removed },
		];
		const result = resolveSourceStorage(new Set(), devices, { [removeKey]: { configuredSourceId: removed } }, {});
		expect(result.staleDeviceIds).to.deep.equal([]);
		expect(result.models).to.deep.equal({});
		const readded = resolveSourceStorage(new Set([removed]), devices, result.models, result.predictive);
		expect(readded.models).to.deep.equal({});
	});
});

describe("runtime measurement safety", () => {
	const state = (val: ioBroker.StateValue, ts = 1000, ack = true, q?: ioBroker.State["q"]): ioBroker.State =>
		({ val, ts, ack, q }) as ioBroker.State;
	it("filters explicitly bad quality and unacknowledged historical rows without requiring optional provider fields", () => {
		const samples = sanitizeHistory(
			[
				{ val: 10, ts: 1000 },
				{ val: 11, ts: 2000, ack: true, q: 0 },
				{ val: 12, ts: 3000, ack: 1, q: "0" },
				{ val: 13, ts: 4000, ack: "1", q: null },
				{ val: 14, ts: 5000, ack: false },
				{ val: 15, ts: 6000, ack: 0 },
				{ val: 16, ts: 7000, ack: "0" },
				{ val: 17, ts: 8000, ack: true, q: 0x42 },
				{ val: 18, ts: 9000, q: 0x01 },
				{ val: 19, ts: 10000, q: "66" },
			],
			100,
		);
		expect(samples.map(sample => sample.value)).to.deep.equal([10, 11, 12, 13]);
	});

	it("accepts only good acknowledged numeric values and contexts, including zero and false", () => {
		expect(isMeasuredNumber(state(0))).to.equal(true);
		expect(isMeasuredNumber(state(0, 1000, true, 0))).to.equal(true);
		for (const q of [1, 2, 16, 32, 64, 128, 0x42] as const) {
			expect(isMeasuredNumber(state(10, 1000, true, q))).to.equal(false);
			expect(contextValue("context", state(false, 1000, true, q))).to.equal(undefined);
		}
		expect(isMeasuredNumber(state(10, 1000, false))).to.equal(false);
		expect(isMeasuredNumber(state(null))).to.equal(false);
		expect(contextValue("context", state(false))).to.equal(false);
		expect(contextValue("context", state("off"))).to.equal("off");
		expect(contextValue("context", state(false, 1000, false))).to.equal(undefined);
		expect(contextValue("context", null)).to.equal(undefined);
	});
	it("rejects older events and prevents initial snapshots from replacing newer events or deletion", () => {
		const inputs = new OrderedStateInputs();
		const revision = inputs.revision("context");
		expect(inputs.accept("context", state(true, 2000))).to.equal(true);
		expect(inputs.accept("context", state(false, 1000), revision)).to.equal(false);
		expect(inputs.accept("context", state(false, 1999))).to.equal(false);
		const beforeDeletion = inputs.revision("context");
		expect(inputs.accept("context", null)).to.equal(true);
		expect(inputs.accept("context", state(true, 3000), beforeDeletion)).to.equal(false);
		expect(inputs.accept("context", state(true, 2001))).to.equal(true);
	});
	it("rejects delayed duplicates after deletion but accepts quality corrections and pending snapshots", () => {
		const inputs = new OrderedStateInputs();
		expect(inputs.accept("source", state(10, 100))).to.equal(true);
		expect(inputs.accept("source", null)).to.equal(true);
		expect(inputs.accept("source", state(10, 100))).to.equal(false);
		expect(inputs.accept("source", state(11, 101))).to.equal(true);
		expect(inputs.accept("source", state(11, 102, true, 0x42))).to.equal(true);
		expect(inputs.accept("source", state(11, 102))).to.equal(true);
		expect(inputs.accept("source", null, undefined, false)).to.equal(true);
		expect(inputs.accept("source", state(11, 102))).to.equal(true);
	});

	it("accepts retrain only from the exact instance path", () => {
		expect(ownRetrainSourceId("anomaly-detection.0", "anomaly-detection.0.sources.my_id.retrain")).to.equal(
			"my_id",
		);
		for (const id of [
			"other.0.sources.my_id.retrain",
			"anomaly-detection.1.sources.my_id.retrain",
			"prefix.anomaly-detection.0.sources.my_id.retrain",
			"anomaly-detection.0.sources.my_id.retrain.extra",
			"sources.my_id.retrain",
		]) {
			expect(ownRetrainSourceId("anomaly-detection.0", id)).to.equal(undefined);
		}
	});
	it("reports only sustained missing configured sources in Admin health", () => {
		const states = new Map([
			["missing", 1000],
			["recent", 59000],
			["notConfigured", 0],
		]);
		const ids = new Map([
			["missing", "a"],
			["recent", "b"],
		]);
		expect(missingSourceHealthFindings(states, ids, "anomaly-detection.0", 60999)).to.deep.equal([]);
		const findings = missingSourceHealthFindings(states, ids, "anomaly-detection.0", 61000);
		expect(findings).to.have.length(1);
		expect(findings[0]).to.include({
			check: "configuredSourceMissing",
			severity: "warning",
			lens: "config",
			subject: "anomaly-detection.0.sources.a",
		});
		states.delete("missing");
		expect(missingSourceHealthFindings(states, ids, "anomaly-detection.0", 61001)).to.deep.equal([]);
	});
	it("clears active alarms and continuity without losing the trained baseline", () => {
		const monitor = new SourceMonitor({
			id: "source",
			enabled: true,
			minimumSamples: 5,
			timeContext: false,
			enableMad: true,
			enableRate: false,
			minimumAnomalyDurationMinutes: 0,
		});
		for (let i = 1; i <= 8; i++) {
			monitor.observe(10, i * 1000);
		}
		expect(monitor.observe(50, 9000)?.detected).to.equal(true);
		const snapshot = monitor.toJSON();
		monitor.clearActiveAnomaly();
		const cleared = monitor.toJSON();
		expect(cleared.detected).to.equal(false);
		expect(cleared.anomalySince).to.equal(undefined);
		expect(cleared.lastTimestamp).to.equal(snapshot.lastTimestamp);
		expect(cleared.value).to.deep.equal(snapshot.value);
		const restored = new SourceMonitor(
			{ id: "source", enabled: true, minimumSamples: 5, timeContext: false },
			cleared,
		);
		expect(restored.sampleCount).to.equal(8);
	});
	it("continues learning without exposing alarms while history monitoring is paused, then resumes when enabled", () => {
		const monitor = new SourceMonitor({
			id: "source",
			enabled: true,
			minimumSamples: 5,
			timeContext: false,
			enableMad: true,
			enableRate: false,
			minimumAnomalyDurationMinutes: 0,
		});
		for (let i = 1; i <= 8; i++) {
			monitor.observe(10, i * 1000, undefined, true, false);
		}
		const paused = monitor.observe(50, 9000, undefined, true, false);
		expect(paused).to.include({
			statusCode: "learning",
			detected: false,
			score: 0,
			evaluationAvailable: false,
			reasonCode: "monitoring_paused",
		});
		expect(monitor.diagnosticSnapshots.at(-1)?.detected).to.equal(false);
		expect(monitor.sampleCount).to.equal(8);
		expect(monitor.observe(50, 10000)?.detected).to.equal(true);
	});
});

describe("source identity collision migration", () => {
	const prefix = "very.long.configured.source.with.identical.prefix.".repeat(2);
	const a = `${prefix}Aa`;
	const b = `${prefix}BB`;
	const base = legacySourceId(a);
	it("keeps existing generated IDs and relocates explicitly owned snapshots without overwriting the first source", () => {
		expect(base).to.equal(legacySourceId(b));
		const storage = resolveSourceStorage(
			new Set([b, a]),
			[{ safeId: base, sourceId: a }],
			{ [base]: { configuredSourceId: b, sample: 7 } },
			{ [base]: { basis: 7 } },
		);
		const second = storage.ids.get(b)!;
		expect(storage.ids.get(a)).to.equal(base);
		expect(second).not.to.equal(base);
		expect(isGeneratedSourceId(b, second)).to.equal(true);
		expect(storage.models[second]).to.deep.equal({ configuredSourceId: b, sample: 7 });
		expect(storage.predictive[second]).to.equal(undefined);
		expect(storage.predictive[base]).to.equal(undefined);
		const orphanKey = Object.keys(storage.predictive)[0];
		expect(orphanKey).to.match(/^unassigned_/);
		expect(storage.predictive[orphanKey]).to.deep.equal({ basis: 7, identityUnassigned: true });
		const interrupted = resolveSourceStorage(
			new Set([a, b]),
			[{ safeId: base, sourceId: a }],
			{ [base]: { configuredSourceId: b, sample: 7 } },
			storage.predictive,
		);
		expect(interrupted.ids.get(b)).to.equal(second);
		expect(interrupted.predictive).to.deep.equal(storage.predictive);
		expect(storage.models[base]).to.equal(undefined);
		const restarted = resolveSourceStorage(
			new Set([a, b]),
			[
				{ safeId: base, sourceId: a },
				{ safeId: second, sourceId: b },
			],
			storage.models,
			storage.predictive,
		);
		expect(restarted.ids.get(b)).to.equal(second);
		expect(restarted.models[second]).to.deep.equal(storage.models[second]);
		expect(restarted.predictive).to.deep.equal(storage.predictive);
	});
	it("does not assign an ambiguous pre-provenance snapshot to an unrelated source", () => {
		const storage = resolveSourceStorage(
			new Set([a, b]),
			[],
			{ [base]: { configuredSourceId: undefined, sample: 7 } },
			{},
		);
		expect(storage.ids.get(a)).not.to.equal(storage.ids.get(b));
		expect(storage.ids.get(a)).not.to.equal(base);
		expect(storage.ids.get(b)).not.to.equal(base);
		const orphanKey = Object.keys(storage.models)[0];
		expect(orphanKey).to.match(/^unassigned_/);
		expect(storage.models[orphanKey]).to.deep.equal({
			configuredSourceId: undefined,
			sample: 7,
			identityUnassigned: true,
		});
		const restarted = resolveSourceStorage(new Set([a]), [], storage.models, storage.predictive);
		expect(restarted.models[restarted.ids.get(a)!]).to.equal(undefined);
		expect(restarted.models[orphanKey]).to.deep.equal(storage.models[orphanKey]);
	});
	it("keeps explicitly owned forecasts and stamps unambiguous legacy forecasts before moving the anomaly model", () => {
		const devices = [{ safeId: base, sourceId: a }];
		const original = { [base]: { configuredSourceId: b, sample: 7 } };
		const storage = resolveSourceStorage(new Set([a, b]), devices, original, {
			[base]: { configuredSourceId: b, basis: 7 },
		});
		const second = storage.ids.get(b)!;
		expect(storage.predictive[second]).to.deep.equal({ configuredSourceId: b, basis: 7 });
		const resumed = resolveSourceStorage(new Set([a, b]), devices, original, storage.predictive);
		expect(resumed.ids.get(b)).to.equal(second);
		expect(resumed.predictive).to.deep.equal(storage.predictive);
		const legacy = resolveSourceStorage(new Set([a]), devices, {}, { [base]: { basis: 8 } });
		expect(legacy.predictive[base]).to.deep.equal({ configuredSourceId: a, basis: 8 });
	});
	it("keeps historical ownership until both snapshot migrations are durable", () => {
		const devices = [{ safeId: base, sourceId: a }];
		const original = { [base]: { sample: 7, configuredSourceId: undefined } };
		const forecast = { [base]: { basis: 9, configuredSourceId: b } };
		const storage = resolveSourceStorage(new Set([a]), devices, original, forecast);
		expect(storage.models[base]).to.equal(undefined);
		const orphanKey = Object.keys(storage.models)[0];
		expect(storage.models[orphanKey]).to.include({ sample: 7, identityUnassigned: true });
		expect(storage.predictionCheckpoint).to.deep.equal(forecast);
		expect(storage.predictive).to.deep.equal({});
		const resumed = resolveSourceStorage(new Set([a]), devices, storage.models, storage.predictionCheckpoint);
		expect(resumed.models).to.deep.equal(storage.models);
		expect(resumed.predictive).to.deep.equal(storage.predictive);
		const conflict = resolveSourceStorage(
			new Set([a, b]),
			devices,
			{ [base]: { configuredSourceId: b } },
			{ [base]: { basis: 9 } },
		);
		expect(conflict.predictionCheckpoint[base]).to.include({ identityUnassigned: true });
		const interrupted = resolveSourceStorage(new Set([a]), devices, conflict.models, conflict.predictionCheckpoint);
		expect(interrupted.predictive[base]).to.equal(undefined);
		expect(Object.values(interrupted.predictive)[0]).to.include({ identityUnassigned: true, basis: 9 });
	});
});
