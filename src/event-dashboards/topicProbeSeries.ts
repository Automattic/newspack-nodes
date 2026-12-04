/**
 * Roll a probe stream's per-identity BUCKETS up into per-GROUP time series for
 * the Topics panels: one series of points per group, plus the `max` the chart
 * ranks its series by, the `mode` it aggregates a slot under, and the `step`
 * the points sit on. Modeled on Tachikoma's Grafana Topics dashboard, which
 * charts rate and backlog ranked by peak.
 *
 * The grouping belongs to the caller — the group key, and whether it splits
 * per worker — and each metric's handling to `METRICS` here, the one reader
 * of it. Nothing here knows any stream: an entry needs its `buckets` and a
 * group key, and a metric reads the raw fields its buckets tally.
 *
 * Every bucket sits on the one `BUCKET_S` grid, so a group's entries combine
 * bucket by bucket as the metric's `agg` says, and each point is one bucket.
 * A point's `ts` is the newest sample it combines, so a held level lasts its
 * live window past the reading it shows. A rate's or a mean's point also
 * carries the `weight` its value is a quotient of, so a widened slot can
 * re-divide the points it holds (Σ(value × weight) / Σweight), and each series
 * carries `step`, so `buildAlignedSeries` widens the grid only by whole
 * buckets.
 */

import { BUCKET_S } from './nodes/probe-stream-view-node';
import type { Bucket } from './nodes/probe-stream-view-node';
import {
	RATE_MODE,
	maxOf,
} from '@newspack-nodes/shared/utils/buildAlignedSeries';
import type {
	ChartPanel,
	SeriesMode,
} from '@newspack-nodes/shared/utils/buildAlignedSeries';

/** A LEVEL gauge: a bucket keeps its last reading, and a gap carries it. */
const LEVEL: SeriesMode = { fill: 'hold', agg: 'last' };

/** A per-unit MEAN, such as a latency, zero-filled as an event metric. */
const MEAN: SeriesMode = { fill: 'zero', agg: 'mean' };

/**
 * One chart metric: its `mode`, the summed field it reads (`num`), and the
 * summed field a rate or a mean divides by (`den`).
 */
interface Metric {
	mode: SeriesMode;
	num: string;
	den: string;
}

/**
 * How each metric charts, where it departs from the default: a RATE of the
 * field named like the metric over the bucket's `elapsed` seconds. A
 * metric's `mode` is shared by every series of it.
 *
 * `queueLatencyMs` and `meanMs` are MEANs over the runs and the operations
 * they average, so a busy window and an idle one never weigh the same.
 */
const METRICS: Record< string, Metric > = Object.fromEntries(
	Object.entries< Partial< Metric > >( {
		msgRate: { num: 'msgs' },
		byteRate: { num: 'bytes' },
		runsRate: { num: 'runsDelta' },
		errorsRate: { num: 'errorsDelta' },
		opsRate: { num: 'opsDelta' },
		missRate: { num: 'misses' },
		queueLatencyMs: { mode: MEAN, num: 'queueDelta', den: 'runsDelta' },
		meanMs: { mode: MEAN, num: 'ms', den: 'opsDelta' },
		maxMs: { mode: { fill: 'zero', agg: 'max' } },
		backlog: { mode: LEVEL },
		cacheSize: { mode: LEVEL },
		fileBytes: { mode: LEVEL },
		fileDiskBytes: { mode: LEVEL },
		endBytes: { mode: LEVEL },
		diskBytes: { mode: LEVEL },
	} ).map( ( [ metric, spec ] ) => [ metric, metricSpec( metric, spec ) ] )
);

/**
 * A metric's full declaration over the defaults.
 *
 * @param metric The metric's name.
 * @param spec   What it overrides.
 * @return The declaration.
 */
function metricSpec( metric: string, spec: Partial< Metric > ): Metric {
	return { mode: RATE_MODE, num: metric, den: 'elapsed', ...spec };
}

/**
 * A metric's declaration: its `METRICS` entry, else a RATE of the field it
 * names, as an `op:<OP>` field is.
 *
 * @param metric The metric, such as `msgRate` or `op:GET`.
 * @return Its declaration.
 */
const metricOf = ( metric: string ) =>
	METRICS[ metric ] || metricSpec( metric, {} );

/**
 * Σ of a field in one bucket, 0 where the bucket does not tally it.
 *
 * @param f     A bucket's tallies.
 * @param field The field.
 * @return Its sum.
 */
const sumOf = ( f: Bucket[ 'f' ], field: string ) => f[ field ]?.sum ?? 0;

/**
 * One group's bucket as each `agg` accumulates it: its newest `ts`, and what
 * that `agg` reads.
 */
interface Accumulators {
	rate: { ts: number; value: number; weight: number };
	mean: { ts: number; num: number; den: number };
	last: {
		ts: number;
		/** The entries committed so far. */
		sum: number;
		/** The current entry, its newest reading and that reading's ts. */
		entry: object | null;
		cur: number;
		curTs: number;
	};
	max: { ts: number; value: number };
}

/** How one `agg` makes, joins and reads its accumulator. */
interface Aggregate< A > {
	init: () => A;
	add: ( acc: A, f: Bucket[ 'f' ], spec: Metric, c: object ) => void;
	read: ( acc: A ) => { value: number; weight: number };
}

/**
 * How each `agg` accumulates a group's buckets into one point. `init` makes
 * an accumulator holding only what its `read` needs, plus `ts`; `add` joins
 * one entry's bucket; `read` yields the point's value and weight.
 *
 * - A rate reads each entry's Σnum / Σden, 0 over no den, and adds the
 *   entries, which sweep one window; its weight is the widest den.
 * - A mean pools Σnum and Σden across entries and divides once, 0 over no
 *   den; its weight is the pooled den.
 * - A level takes each entry's newest reading across its rows, since an
 *   entry's workers measure one thing, such as a partition's directory or a
 *   Table's file, and then adds the entries. A max keeps the largest. Neither
 *   has a weight. A max starts from 0, a true floor, because every max metric
 *   is a duration `_delta` clamps non-negative.
 *
 * A level's accumulator holds the entries' committed sum and the current
 * entry's newest reading. `topicChartSeries` walks entry by entry, so each
 * accumulator sees all of one entry's rows before the next entry's.
 */
const AGG: {
	[ K in SeriesMode[ 'agg' ] ]: Aggregate< Accumulators[ K ] >;
} = {
	rate: {
		init: () => ( { ts: -Infinity, value: 0, weight: 0 } ),
		add: ( acc, f, { num, den } ) => {
			const d = sumOf( f, den );
			acc.value += d > 0 ? sumOf( f, num ) / d : 0;
			acc.weight = Math.max( acc.weight, d );
		},
		read: ( acc ) => ( { value: acc.value, weight: acc.weight } ),
	},
	mean: {
		init: () => ( { ts: -Infinity, num: 0, den: 0 } ),
		add: ( acc, f, { num, den } ) => {
			acc.num += sumOf( f, num );
			acc.den += sumOf( f, den );
		},
		read: ( acc ) => ( {
			value: acc.den > 0 ? acc.num / acc.den : 0,
			weight: acc.den,
		} ),
	},
	last: {
		init: () => ( {
			ts: -Infinity,
			sum: 0,
			entry: null,
			cur: 0,
			curTs: -Infinity,
		} ),
		add: ( acc, f, { num }, c ) => {
			const t = f[ num ];
			if ( acc.entry !== c ) {
				acc.sum += acc.cur;
				acc.entry = c;
				acc.cur = t.last;
				acc.curTs = t.lastTs;
			} else if ( t.lastTs >= acc.curTs ) {
				acc.cur = t.last;
				acc.curTs = t.lastTs;
			}
		},
		read: ( acc ) => ( { value: acc.sum + acc.cur, weight: 0 } ),
	},
	max: {
		init: () => ( { ts: -Infinity, value: 0 } ),
		add: ( acc, f, { num } ) => {
			acc.value = Math.max( acc.value, f[ num ].max );
		},
		read: ( acc ) => ( { value: acc.value, weight: 0 } ),
	},
};

/**
 * Each entry plots under its own key.
 *
 * @param c A job identity, a Table, or an operation.
 * @return Its key.
 */
export const byKey = ( c: { key: string } ) => c.key;

/**
 * Each consumer plots under the partition it reads.
 *
 * @param c A `topicprobe:view` consumer.
 * @return Its source partition, undefined for an entry naming none.
 */
export const bySource = ( c: { source?: string } ) => c.source;

/**
 * Per-group time series for ONE metric, one point per bucket, its entries'
 * buckets combined as the metric's `agg` says. An entry whose group key is
 * empty is skipped rather than collected under `''`, because a nameless
 * series has nothing for the legend to show. A bucket that does not tally
 * the metric's `num`, a figure that does not apply to it, charts no point,
 * and a group with no point charts no series.
 *
 * Whether a group splits per worker is for the caller to say, because it
 * depends on the key, not the metric: a job identity or an Overview source
 * does not name a worker, so two workers' buckets of it chart apart as
 * `<key> · <worker>`, while a Table charts whole, because its level counts
 * once, as its newest reading across rows, and its rates add. A bucket
 * without a worker keeps the bare key. An entry lists each row's
 * buckets in turn, so the group key is worked out once per row.
 *
 * @param  entries Probe-stream entries keyed by identity — `topicprobe:view`
 *                 consumers, `jobstats:view` handlers, `tablestats:view`
 *                 Tables.
 * @param  metric  The chart metric, such as `msgRate`, `backlog` or
 *                 `queueLatencyMs`.
 * @param  keyOf   Group key per entry: `bySource`, `byKey`, or the caller's
 *                 own.
 * @param  options How the caller groups.
 * @return Per group key, its series.
 * @throws {TypeError} When the caller does not say whether to split by worker.
 */
export function topicChartSeries< E >(
	entries:
		| Readonly< Record< string, E & { buckets?: readonly Bucket[] } > >
		| null
		| undefined,
	metric: string,
	keyOf: ( entry: E ) => string | undefined,
	{
		byWorker,
	}: {
		/** Chart each worker of a key apart. */
		byWorker: boolean;
	}
) {
	if ( 'boolean' !== typeof byWorker ) {
		throw new TypeError(
			`topicChartSeries( ${ metric } ): byWorker must be a boolean`
		);
	}
	const spec = metricOf( metric );
	const out: ChartPanel = {};
	const groups = groupPoints( spec.mode.agg, spec, entries, keyOf, byWorker );
	for ( const [ key, points ] of Object.entries( groups ) ) {
		out[ key ] = {
			points,
			max: maxOf( points ),
			mode: spec.mode,
			step: BUCKET_S,
		};
	}
	return out;
}

/**
 * Each group's points under one `agg`, a point per bucket start in order:
 * `topicChartSeries`' walk, generic in the `agg` so the accumulator its
 * `init` makes is the one its `add` and `read` take.
 *
 * @param agg      The metric's `mode.agg`.
 * @param spec     The metric.
 * @param entries  As `topicChartSeries` takes them.
 * @param keyOf    Group key per entry.
 * @param byWorker Chart each worker of a key apart.
 * @return Per group key, its points.
 */
function groupPoints< K extends SeriesMode[ 'agg' ], E >(
	agg: K,
	spec: Metric,
	entries:
		| Readonly< Record< string, E & { buckets?: readonly Bucket[] } > >
		| null
		| undefined,
	keyOf: ( entry: E ) => string | undefined,
	byWorker: boolean
) {
	const { init, add, read }: Aggregate< Accumulators[ K ] > = AGG[ agg ];
	const groups: Record< string, Map< number, Accumulators[ K ] > > = {};
	for ( const c of Object.values( entries || {} ) ) {
		const base = keyOf( c ) || '';
		if ( '' === base ) {
			continue;
		}
		let worker = null;
		let byStart = null;
		for ( const b of c.buckets || [] ) {
			const t = b.f[ spec.num ];
			if ( ! t ) {
				continue;
			}
			if ( null === byStart || b.worker !== worker ) {
				worker = b.worker;
				const key =
					byWorker && worker ? `${ base } · ${ worker }` : base;
				byStart = groups[ key ] ||= new Map();
			}
			let acc = byStart.get( b.start );
			if ( ! acc ) {
				acc = init();
				byStart.set( b.start, acc );
			}
			add( acc, b.f, spec, c );
			acc.ts = Math.max( acc.ts, t.lastTs );
		}
	}
	return Object.fromEntries(
		Object.entries( groups ).map( ( [ key, byStart ] ) => [
			key,
			[ ...byStart ]
				.sort( ( a, b ) => a[ 0 ] - b[ 0 ] )
				.map( ( [ , acc ] ) => ( { ts: acc.ts, ...read( acc ) } ) ),
		] )
	);
}
