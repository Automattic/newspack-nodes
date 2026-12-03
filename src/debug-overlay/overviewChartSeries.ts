/**
 * Reshape IoTelemetry's rate ring into the series model `TimeChart` draws, so
 * the debug overlay's Overview tab draws its rates through the shared
 * `TimeChart` instead of growing a chart of its own. The shape matches
 * `topicChartSeries` — `{ [label]: { points:[{ts,value}], max } }` — over two
 * fixed labels, In and Out, where the dashboards carry one label per topic,
 * and over two panels, message rate and byte rate.
 *
 * A ring row is `[ t, msgInRate, msgOutRate, byteInRate, byteOutRate ]`: one
 * row per 5-second sample, each rate already divided by IoTelemetry. The series
 * carry no `mode`, so the chart reads them as RATEs, and the points no `weight`,
 * so a bucket spanning several samples takes their plain mean, which is what
 * one fixed cadence wants.
 *
 * Reading nothing but the ring is what lets `useOverviewStats` memoize on
 * `IoTelemetry.revision`: the sampler appends in place, so a memo keyed on the
 * array itself would never see a new sample.
 */

import { maxOf } from '@newspack-nodes/shared/utils/buildAlignedSeries';

/** One TimeChart series: a ring column's points and their largest value. */
interface ChartSeries {
	points: Array< { ts: number; value: number } >;
	max: number;
}

/** One TimeChart panel: its series by label. */
export type ChartPanel = Record< string, ChartSeries >;

/** Ring column: the sample instant, in whole seconds. */
const T = 0;

/** Ring column: messages per second in, over SSE and command responses. */
const MSG_IN = 1;

/** Ring column: messages per second out, in command requests. */
const MSG_OUT = 2;

/** Ring column: bytes per second in. */
const BYTE_IN = 3;

/** Ring column: bytes per second out. */
const BYTE_OUT = 4;

/**
 * Build one TimeChart series from a single ring column.
 *
 * `buildAlignedSeries` ranks a panel's series by `max`, so the busier direction
 * draws first. An empty ring yields empty points with a zero max, which
 * TimeChart renders as a blank panel.
 *
 * @param ring The rate ring, oldest row first.
 * @param col  Column index to read from each row.
 * @return One chart series.
 */
function seriesFromColumn( ring: number[][], col: number ): ChartSeries {
	const points = ring.map( ( row ) => ( {
		ts: row[ T ],
		value: row[ col ],
	} ) );
	return { points, max: maxOf( points ) };
}

/**
 * Split the rate ring into the two In/Out panels the Overview tab renders.
 *
 * @param ring IoTelemetry's rate ring, from `getSeries()`.
 * @return The message-rate and byte-rate panels, each keyed `In` and `Out`.
 */
export function overviewChartSeries( ring: number[][] ): {
	msgRate: ChartPanel;
	byteRate: ChartPanel;
} {
	return {
		msgRate: {
			In: seriesFromColumn( ring, MSG_IN ),
			Out: seriesFromColumn( ring, MSG_OUT ),
		},
		byteRate: {
			In: seriesFromColumn( ring, BYTE_IN ),
			Out: seriesFromColumn( ring, BYTE_OUT ),
		},
	};
}
