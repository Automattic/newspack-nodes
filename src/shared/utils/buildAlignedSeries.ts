/**
 * Snap every series of one Topics panel onto ONE shared, epoch-aligned
 * time-bucket grid, so a panel's topics all draw against the same X axis.
 *
 * Why a grid rather than the union of the raw point instants: each worker
 * process runs its own Topic_Probe sweeping on an independent 15s phase, so
 * topics living in different processes emit their samples at OFFSET instants.
 * On the raw union every topic then carries a gap at every OTHER topic's
 * instant, and a `?? 0` gap-fill turns a LEVEL gauge (backlog, cacheSize) into
 * a [3MB,0,3MB,0…] sawtooth under curveMonotoneX. Flooring each point to
 * `floor(ts/bucket)*bucket` lands two sweeps 15s out of phase in the SAME
 * bucket.
 *
 * A probe series arrives with that done already: the view nodes fold each
 * sweep into a `BUCKET_S` bucket on the same epoch grid, and
 * `topicChartSeries` stamps `step: BUCKET_S` on the series it builds, one
 * point per bucket. A stepped series keeps its grid, so a point stays in its
 * slot and the axis widens only by whole steps. A series with no `step`, such
 * as the debug overlay's, floors its samples here on the 15s base.
 *
 * How an empty bucket reads belongs to the metric, so each series carries its
 * own `mode`, which `topicChartSeries` stamps from its metric table; nothing
 * here infers it from a metric name. A series with none reads as a RATE.
 */

import { isRecord, optionalIs } from '../../runtime/message';

/**
 * One series over a chart's slots, each point its slot's `date` and value. A
 * chart takes the default point, whose missing or null value is unmeasured
 * and draws as a gap; an aligned series fills every slot (`AlignedPoint`).
 */
export interface TimeSeries<
	P extends { date: Date } = { date: Date; value?: number | null },
> {
	label: string;
	values: P[];
}

/** One slot of an aligned series: its bucket instant and its value. */
type AlignedPoint = { date: Date; value: number };

/** Seconds a sampled reading stays current, four 15-second probe sweeps. */
export const LIVE_WINDOW_S = 60;

/** One sample of a topic, ts in seconds; `weight` is the rate's denominator. */
interface Point {
	ts: number;
	value: number;
	weight?: number;
}

/** How a series' empty bucket reads, and how one bucket's points combine. */
export type SeriesMode = {
	fill: 'hold' | 'zero';
	agg: keyof typeof AGGREGATES;
};

/** One chart series: its points, their largest value, and how it buckets. */
export interface ChartSeries {
	points: Point[];
	max: number;
	/** How an empty bucket reads, and how a bucket's points combine. */
	mode?: SeriesMode;
	/** The seconds between points a series folded upstream holds. */
	step?: number;
}

/** One chart panel: its series by label. */
export type ChartPanel = Record< string, ChartSeries >;

/** Floors a ts onto its bucket instant. */
type BucketOf = ( ts: number ) => number;

/**
 * The largest value among some points, the max a chart ranks its series by.
 *
 * @param points One series' points.
 * @return The largest value; 0 for none.
 */
export const maxOf = ( points: Array< { value: number } > ): number =>
	points.reduce( ( m, p ) => Math.max( m, p.value ), 0 );

/** The Topic_Probe sweep cadence, and so the narrowest useful bucket. */
const BUCKET_BASE_S = 15;

/** RATE: a bucket re-divides Σwork by Σweight, and a gap reads 0. */
export const RATE_MODE: SeriesMode = { fill: 'zero', agg: 'rate' };

/**
 * Each aggregate's per-bucket reducer, by `mode.agg`. A weighted MEAN
 * re-divides its bucket exactly as a rate does; the two part only where
 * `topicChartSeries` combines the entries' buckets of one start.
 */
const AGGREGATES = {
	last: lastPerBucket,
	rate: ratePerBucket,
	mean: ratePerBucket,
	max: maxPerBucket,
};

/**
 * @param value A `series` field's value.
 * @return Whether it is a panel of series, each of the shape this draws.
 */
export function isChartPanel( value: unknown ): value is ChartPanel {
	return (
		isRecord( value ) &&
		! Array.isArray( value ) &&
		Object.values( value ).every(
			( series ) =>
				isRecord( series ) &&
				'number' === typeof series.max &&
				optionalIs( series.step, 'number' ) &&
				isMode( series.mode ) &&
				Array.isArray( series.points ) &&
				series.points.every( isPoint )
		)
	);
}

/**
 * @param value A series' `mode`.
 * @return Whether it is absent, or a fill and an aggregate this knows.
 */
function isMode( value: unknown ): boolean {
	return (
		undefined === value ||
		( isRecord( value ) &&
			( 'hold' === value.fill || 'zero' === value.fill ) &&
			'string' === typeof value.agg &&
			Object.hasOwn( AGGREGATES, value.agg ) )
	);
}

/**
 * @param value One point of a series.
 * @return Whether it holds a numeric ts and value, and maybe a weight.
 */
function isPoint( value: unknown ): boolean {
	return (
		isRecord( value ) &&
		'number' === typeof value.ts &&
		'number' === typeof value.value &&
		optionalIs( value.weight, 'number' )
	);
}

/**
 * Build one Topics panel's draw-ready model: rank the topics by peak, then fill
 * every bucket of the shared grid for each of them.
 *
 * The ranking is load-bearing. `TimeChart` indexes the palette and the legend
 * by position, so the busiest topic takes the first color and heads the legend.
 *
 * Fill mode:
 *
 * - LEVEL (`fill:'hold'`, `agg:'last'`): a bucket keeps its latest-ts value,
 *   and an empty bucket carries the topic's last known value forward — 0
 *   before its first sample, and each reading only until LIVE_WINDOW_S past
 *   it, then 0, the freshness rule the live cards apply. That bound holds
 *   after any point, so a gap mid-series (a fleet hold, an on-demand worker
 *   idling out) reads 0 until the series resumes. A smooth decline stays
 *   smooth, and a reader that stopped leaves a stacked total.
 * - RATE (`fill:'zero'`, `agg:'rate'`): a bucket re-divides its points,
 *   Σ(value × weight) / Σweight, the weighted mean of the rates it holds,
 *   each weighted by the denominator its point names: an overlay sample's own
 *   window, or a probe bucket's widest elapsed. A zero-weight point counts
 *   only in a bucket that holds no weight at all. An empty bucket is 0.
 * - MEAN (`fill:'zero'`, `agg:'mean'`): a per-unit mean such as a latency,
 *   weighted by the units it averages over, re-divided as a RATE is.
 * - MAX (`fill:'zero'`, `agg:'max'`): a bucket keeps its largest sample.
 *   An empty bucket is 0.
 *
 * Bucket width is the probe cadence, widened only enough to hold the axis at or
 * under `maxPoints`, which the caller sizes to its panel's width: an axis
 * denser than the pixels drawing it is sub-pixel, and the cap is what keeps the
 * d3 redraw cheap. A series carrying `step` sets the base to it, and widens
 * only by whole steps, so buckets folded upstream land one to a slot.
 *
 * @param series    One panel's topics from `topicChartSeries`, ts in seconds
 *                  and sorted.
 * @param maxPoints Cap on the rendered axis length; 0 or less holds the base bucket, the series' `step` when one is declared, else 15 s, however long the axis grows.
 * @return The topics busiest-first, plus the bucket instants they are aligned
 *   onto.
 */
export function buildAlignedSeries(
	series: ChartPanel | null | undefined,
	maxPoints: number
): {
	series: TimeSeries< AlignedPoint >[];
	dates: Date[];
} {
	const ranked = Object.entries( series || {} )
		.map( ( [ key, one ] ) => ( { key, ...one } ) )
		.filter( ( s ) => ( s.points || [] ).length > 0 )
		.sort( ( a, b ) => b.max - a.max );

	if ( 0 === ranked.length ) {
		return { series: [], dates: [] };
	}

	let minTs = Infinity;
	let maxTs = -Infinity;
	ranked.forEach( ( s ) =>
		s.points.forEach( ( p ) => {
			if ( p.ts < minTs ) {
				minTs = p.ts;
			}
			if ( p.ts > maxTs ) {
				maxTs = p.ts;
			}
		} )
	);

	const windowSec = maxTs - minTs;
	// A stepped series aligns on its own grid, widened only by whole steps.
	const step = Math.max( 0, ...ranked.map( ( s ) => s.step || 0 ) );
	const base = step || BUCKET_BASE_S;
	let bucketSec = base;
	// Widen the bucket so the axis stays at or under maxPoints.
	if ( maxPoints > 0 ) {
		// The -2 is headroom: flooring can add a bucket at each end.
		const denom = Math.max( 1, maxPoints - 2 );
		const wide = Math.max( base, Math.ceil( windowSec / denom ) );
		bucketSec = step ? Math.ceil( wide / step ) * step : wide;
	}

	const bucketOf = ( ts: number ) => Math.floor( ts / bucketSec ) * bucketSec;
	const minBucket = bucketOf( minTs );
	const maxBucket = bucketOf( maxTs );
	const buckets: number[] = [];
	const dates: Date[] = [];
	for ( let b = minBucket; b <= maxBucket; b += bucketSec ) {
		buckets.push( b );
		dates.push( new Date( b * 1000 ) );
	}

	const aligned = ranked.map( ( s ) => {
		const { fill, agg } = s.mode || RATE_MODE;
		const acc = AGGREGATES[ agg ]( s.points, bucketOf );
		// Each bucket's newest ts; points are ts-sorted, so the last one wins.
		const newest = new Map(
			s.points.map( ( p ) => [ bucketOf( p.ts ), p.ts ] )
		);
		const hold = 'hold' === fill ? LIVE_WINDOW_S : -Infinity;
		let carried = 0;
		let holdUntil = -Infinity;
		return {
			label: s.key,
			values: buckets.map( ( b, i ) => {
				const value = acc.get( b );
				if ( undefined !== value ) {
					const last = newest.get( b );
					if ( undefined === last ) {
						throw new Error(
							'buildAlignedSeries: bucket ts missing'
						);
					}
					carried = value;
					holdUntil = last + hold;
					return { date: dates[ i ], value: carried };
				}
				// Empty bucket: HOLD carries last value forward; ZERO reads 0.
				return {
					date: dates[ i ],
					value: b <= holdUntil ? carried : 0,
				};
			} ),
		};
	} );

	return { series: aligned, dates };
}

/**
 * LEVEL aggregate: a gauge's bucket reads its latest-ts sample.
 *
 * @param points   One topic's points.
 * @param bucketOf Floors a ts onto its bucket instant.
 * @return Each bucket instant to that bucket's value.
 */
function lastPerBucket(
	points: Point[],
	bucketOf: BucketOf
): Map< number, number > {
	const newest = new Map();
	const out = new Map();
	for ( const p of points ) {
		const b = bucketOf( p.ts );
		if ( ! newest.has( b ) || p.ts >= newest.get( b ) ) {
			newest.set( b, p.ts );
			out.set( b, p.value );
		}
	}
	return out;
}

/**
 * RATE aggregate: a bucket re-divides its points, Σ(value×weight) / Σweight,
 * the weighted mean of the rates it holds, each weighted by the denominator
 * its point names: an overlay sample's own window, or a probe bucket's
 * widest elapsed. Every point counts, unlike a bucket MAX, which keeps one
 * whenever two points from one source land together, as wide downsampled
 * buckets make routine.
 *
 * A point with no weight is an idle window: it is ignored when the bucket
 * holds positive weight, and the bucket reads the plain mean of its points
 * only when every one of them lacks weight.
 *
 * @param points   One topic's points.
 * @param bucketOf Floors a ts onto its bucket instant.
 * @return Each bucket instant to that bucket's rate.
 */
function ratePerBucket(
	points: Point[],
	bucketOf: BucketOf
): Map< number, number > {
	const sums = new Map();
	for ( const p of points ) {
		const b = bucketOf( p.ts );
		const cur = sums.get( b ) || { work: 0, weight: 0, total: 0, count: 0 };
		const weight = p.weight ?? 0;
		if ( weight > 0 ) {
			cur.work += p.value * weight;
			cur.weight += weight;
		}
		cur.total += p.value;
		cur.count += 1;
		sums.set( b, cur );
	}
	const out = new Map();
	for ( const [ b, { work, weight, total, count } ] of sums ) {
		out.set( b, weight > 0 ? work / weight : total / count );
	}
	return out;
}

/**
 * PEAK aggregate: a bucket keeps its largest sample, so one slow call in a
 * widened bucket still shows.
 *
 * @param points   One topic's points.
 * @param bucketOf Floors a ts onto its bucket instant.
 * @return Each bucket instant to its largest value.
 */
function maxPerBucket(
	points: Point[],
	bucketOf: BucketOf
): Map< number, number > {
	const out = new Map();
	for ( const p of points ) {
		const b = bucketOf( p.ts );
		out.set( b, Math.max( out.get( b ) ?? -Infinity, p.value ) );
	}
	return out;
}
