import { expect } from "chai";
import { SampleSeries } from "./statistics";

describe("cached robust statistics", () => {
	it("invalidates median and MAD across bounded sample updates", () => {
		const series = new SampleSeries(3, [0, 0, 1]);
		expect(series.median()).to.equal(0);
		expect(series.mad()).to.equal(0);
		series.add(10);
		expect(series.median()).to.equal(1);
		expect(series.mad()).to.equal(1);
		series.add(20);
		expect(series.median()).to.equal(10);
		expect(series.mad()).to.equal(9);
		expect(series.toJSON()).to.deep.equal({ values: [1, 10, 20] });
	});
	it("handles an empty series, rejected values and persisted snapshots", () => {
		const series = new SampleSeries(3);
		expect(series.median()).to.equal(undefined);
		expect(series.mad()).to.equal(undefined);
		series.add(Number.NaN);
		series.add(-2);
		expect(series.median()).to.equal(-2);
		expect(series.mad()).to.equal(0);
		const restored = new SampleSeries(3, series.toJSON().values);
		expect(restored.median()).to.equal(-2);
		expect(restored.mad()).to.equal(0);
	});
});
