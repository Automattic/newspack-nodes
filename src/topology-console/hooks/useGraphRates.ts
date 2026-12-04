/**
 * Per-node message and byte rates for the topology console's sparklines.
 *
 * `dump_metadata` reports CUMULATIVE counters, on a cadence that scales with
 * graph size (`computePollIntervalMs`, 2 seconds for a small graph), so a
 * rate exists nowhere in a snapshot. This file keeps every node's previous reading and
 * divides each delta by the wall-clock time that elapsed, so a slower
 * poll on a large graph does not read as a busier node. The canvas cards, the
 * Inspector's Activity section and `aggregateSeries` all plot what it
 * accumulates.
 */

import { useRef } from '@wordpress/element';
import type { MetadataGraphNode } from '../../runtime/metadata-node';

/** One node's rates, and the readings they were taken from. */
export interface RateEntry {
	/** Cumulative message counter at the last reading — the baseline the next delta subtracts. */
	count: number;
	/** Cumulative bytes read at the last reading. */
	bytesRead: number;
	/** Cumulative bytes written at the last reading. */
	bytesWritten: number;
	/** Wall-clock seconds of that reading. */
	ts: number;
	/** Messages per second over the last interval. */
	rate: number;
	/** Bytes read per second over the last interval. */
	readRate: number;
	/** Bytes written per second over the last interval. */
	writtenRate: number;
	/** Seconds of the last reading whose message counter MOVED, or of the seed reading while the node is still cold. The Inspector shows it as `last_seen`. */
	lastChangedTs: number;
	/** Trailing `rate` samples, oldest first, capped at `RATE_HISTORY_MAX`. */
	history: number[];
	/** Trailing `readRate` samples. */
	readHistory: number[];
	/** Trailing `writtenRate` samples. */
	writtenHistory: number[];
	/** The node has reported messages. Sticky, so a respawn zeroing the counters does not pull the row out of the Inspector. */
	hasMessages: boolean;
	/** The node has reported bytes read. Sticky. */
	hasRead: boolean;
	/** The node has reported bytes written. Sticky. */
	hasWritten: boolean;
	/** A baseline reading carrying data exists, so the next reading yields a real delta. */
	warm: boolean;
}

/** A poll snapshot, as far as the rates read it. */
interface Snapshot {
	nodes: ( Pick< MetadataGraphNode, 'id' > &
		Partial<
			Pick< MetadataGraphNode, 'count' | 'bytesRead' | 'bytesWritten' >
		> )[];
}

/**
 * Samples of trailing rate history kept per series, per node.
 *
 * The window this covers is this count times the metadata poll interval, which
 * is why `formatActivityWindow` computes the Activity label from both rather
 * than printing a fixed one. Exported because the card sparkline right-aligns
 * its points against this same capacity: a second copy would shift every
 * plotted point the moment one of them moved.
 */
export const RATE_HISTORY_MAX = 60;

/**
 * Fold one snapshot's counters into the rate map.
 *
 * A node's first reading carrying data is a BASELINE, never a sample. The
 * canvas paints a node before `dump_metadata` backfills its cumulative
 * counters, and reading that backfill as one interval's traffic plots the
 * node's whole lifetime as a single spike — which then sets the scale every
 * real sample is drawn against. A negative delta clamps to zero for the same
 * reason, a worker respawn restarting the counters at zero. The interval
 * floors at one second, so a snapshot arriving milliseconds after the last one
 * reads low rather than dividing a delta by nearly nothing.
 *
 * @param rates The map, mutated.
 * @param graph The snapshot.
 * @return Whether any entry changed.
 */
function sample( rates: Map< string, RateEntry >, graph: Snapshot ) {
	const now = Date.now() / 1000;
	let touched = false;
	for ( const n of graph.nodes ) {
		const prevEntry = rates.get( n.id );
		const count = n.count || 0;
		const bytesRead = n.bytesRead || 0;
		const bytesWritten = n.bytesWritten || 0;
		const hasMessages = ( prevEntry && prevEntry.hasMessages ) || count > 0;
		const hasRead = ( prevEntry && prevEntry.hasRead ) || bytesRead > 0;
		const hasWritten =
			( prevEntry && prevEntry.hasWritten ) || bytesWritten > 0;
		// A node warms on the first reading that carries data.
		const warm = !! ( prevEntry && prevEntry.warm );
		const hasData = count > 0 || bytesRead > 0 || bytesWritten > 0;
		if ( prevEntry && warm && prevEntry.ts < now ) {
			const rawDCount = count - prevEntry.count;
			const dCount = rawDCount < 0 ? 0 : rawDCount;
			const rawDRead = bytesRead - ( prevEntry.bytesRead || 0 );
			const dRead = rawDRead < 0 ? 0 : rawDRead;
			const rawDWritten = bytesWritten - ( prevEntry.bytesWritten || 0 );
			const dWritten = rawDWritten < 0 ? 0 : rawDWritten;
			const dTime = Math.max( 1, now - prevEntry.ts );
			const rate = dCount / dTime;
			const readRate = dRead / dTime;
			const writtenRate = dWritten / dTime;
			const history = prevEntry.history || [];
			const readHistory = prevEntry.readHistory || [];
			const writtenHistory = prevEntry.writtenHistory || [];
			history.push( rate );
			readHistory.push( readRate );
			writtenHistory.push( writtenRate );
			if ( history.length > RATE_HISTORY_MAX ) {
				history.shift();
			}
			if ( readHistory.length > RATE_HISTORY_MAX ) {
				readHistory.shift();
			}
			if ( writtenHistory.length > RATE_HISTORY_MAX ) {
				writtenHistory.shift();
			}
			rates.set( n.id, {
				count,
				bytesRead,
				bytesWritten,
				ts: now,
				rate,
				readRate,
				writtenRate,
				lastChangedTs: dCount > 0 ? now : prevEntry.lastChangedTs,
				history,
				readHistory,
				writtenHistory,
				hasMessages,
				hasRead,
				hasWritten,
				warm: true,
			} );
			touched = true;
		} else if ( ! prevEntry || ! warm ) {
			// Seed a baseline: a rate needs a second reading.
			rates.set( n.id, {
				count,
				bytesRead,
				bytesWritten,
				ts: now,
				rate: 0,
				readRate: 0,
				writtenRate: 0,
				lastChangedTs: now,
				history: [],
				readHistory: [],
				writtenHistory: [],
				hasMessages,
				hasRead,
				hasWritten,
				warm: hasData,
			} );
			touched = true;
		}
	}
	// Drop entries for nodes that vanished from the graph.
	const liveIds = new Set( graph.nodes.map( ( n ) => n.id ) );
	for ( const id of rates.keys() ) {
		if ( ! liveIds.has( id ) ) {
			rates.delete( id );
			touched = true;
		}
	}
	return touched;
}

/**
 * Track every graph node's message and byte rates across snapshots.
 *
 * Each snapshot is sampled during the render that receives it, once per graph
 * object, so a poll costs one commit rather than a commit for the graph and a
 * second for the rates it changed. A null snapshot — no poll reply yet, or one
 * carrying no node — samples nothing and keeps every history.
 *
 * `resetKey` clears the map when the console swaps worker or topology. A node
 * id is a node NAME, and the partitions of one topology mount the same names,
 * so a delta carried across the swap would subtract one worker's counters from
 * another's. The graph held at the swap still belongs to the previous worker,
 * so it counts as seen and is never sampled: the next graph object is the new
 * worker's first baseline.
 *
 * `rateRef` is stable and its history arrays are mutated in place, so React
 * sees nothing change: `rateVersion` is what a derivation off
 * `rateRef.current` lists as its dependency.
 *
 * @param graph    Poll snapshot whose per-node counters drive the rates, or null.
 * @param resetKey Identity key; a change clears the accumulated map.
 * @return The rate map behind a stable ref, and the counter that ticks whenever it changes.
 */
export function useGraphRates( graph: Snapshot | null, resetKey: string ) {
	const rateRef = useRef( new Map< string, RateEntry >() );
	const seen = useRef< {
		graph: Snapshot | null;
		resetKey: string;
		version: number;
	} >( { graph: null, resetKey, version: 0 } );
	const last = seen.current;
	if ( last.resetKey !== resetKey ) {
		rateRef.current = new Map();
		last.resetKey = resetKey;
		last.version++;
	}
	// Once per graph object, so a re-render or StrictMode's replay adds none.
	if ( last.graph !== graph ) {
		last.graph = graph;
		if ( graph && sample( rateRef.current, graph ) ) {
			last.version++;
		}
	}
	return { rateRef, rateVersion: last.version };
}
