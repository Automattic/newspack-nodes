/**
 * The one freshness rule every live Overview tile applies to a reader's
 * or a partition's `latest` probe sample: "Msgs read/s", "Backlog", "Total
 * Cache", "Total Size" and "Total On Disk", summed by `liveTotal`.
 *
 * A live card shows the fleet as of the newest message seen, so a sample counts
 * only while it is within a minute of the stream head: the newest `latest.ts`
 * across the readers. The `topicprobe:view` model keeps every reader's 24h
 * buckets for the charts and the 24h cards, which is why a reader that stopped
 * hours ago is still in the map: its `latest` sample — often a catch-up burst —
 * must not read as current.
 *
 * Every stamp comes from the workers' clock, so judging against the head rather
 * than the browser's clock leaves no skew to allow for. A fleet gone silent
 * keeps its last head, and with it the readers fresh relative to that head.
 */

import { LIVE_WINDOW_S } from '@newspack-nodes/shared/utils/buildAlignedSeries';
import type { TopicProbeMap } from './nodes/topic-probe-view-node';

/**
 * The stream head: the newest sample timestamp any entry in the map reports.
 *
 * @param consumers A probe view's map, such as `topicprobe:view`'s consumers
 *                  or `tablestats:view`'s Tables; a missing map counts as
 *                  empty.
 * @return Epoch seconds of the newest dated sample; -Infinity without a dated
 *   sample.
 */
export function streamHead(
	consumers:
		| Readonly< Record< string, { latest?: { ts?: number } } > >
		| null
		| undefined
) {
	let head = -Infinity;
	for ( const c of Object.values( consumers || {} ) ) {
		const ts = c.latest?.ts;
		if ( 'number' === typeof ts && ts > head ) {
			head = ts;
		}
	}
	return head;
}

/** A numeric `latest` field a live card sums. */
export type LiveField =
	| 'msgRate'
	| 'backlog'
	| 'cacheSize'
	| 'endBytes'
	| 'diskBytes';

/**
 * Sum one numeric field of every live reader's newest sample.
 *
 * A reader counts when it names the source the charts plot it under and its
 * newest sample is live. Nothing is deduped by source: each reader owns its
 * rate, backlog and offsetlog, so two topologies tailing `firehose.p0` are
 * two distinct values and both count, as both stack in the Overview's charts.
 * A reader that died keeps its last sample in the map, and the live test
 * keeps that stale burst or debt out of the card. The partitions map is keyed
 * by source already, so each live directory counts once.
 *
 * @param consumers The `topicprobe:view` consumers or partitions map; a
 *                  missing map counts as empty.
 * @param headS     The stream head, from `streamHead()`.
 * @param field     The `latest` field to sum: `msgRate`, `backlog`,
 *                  `cacheSize`, `endBytes` or `diskBytes`.
 * @return The summed field; 0 without a live reader. A reader whose field is
 *   null, unmeasured, adds nothing.
 */
export function liveTotal(
	consumers: TopicProbeMap< 'source' | 'latest' > | null | undefined,
	headS: number,
	field: LiveField
) {
	let total = 0;
	for ( const c of Object.values( consumers || {} ) ) {
		if ( c.source && c.latest && isLiveSample( c.latest, headS ) ) {
			const latest: Partial< Record< LiveField, number | null > > =
				c.latest;
			total += latest[ field ] || 0;
		}
	}
	return total;
}

/**
 * Whether a probe sample is current enough for a live card to count.
 *
 * A sample with no numeric `ts` never counts: a live card cannot show what it
 * cannot date.
 *
 * @param sample A reader's `latest` probe sample.
 * @param headS  The stream head, from `streamHead()`.
 * @return True when the sample is at most LIVE_WINDOW_S behind the head.
 */
export function isLiveSample(
	sample: { ts?: number } | null | undefined,
	headS: number
): boolean {
	const ts = sample?.ts;
	return 'number' === typeof ts && headS - ts <= LIVE_WINDOW_S;
}
