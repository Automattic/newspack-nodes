/**
 * The one per-partition fold over a topology's worker rows, shared by
 * `TopologyRow`'s badges, `fleetSummary`'s running count and
 * `useTopologyManager`'s health derivation.
 *
 * `reconstructWorkers` emits one row per handler a consumer feeds, per
 * partition, so a consumer fanning through a Tee to three processors
 * contributes three rows describing ONE worker process. Counting rows reports
 * a single-partition topology as three workers. Every consumer therefore needs
 * this fold, and a fourth hand-rolled copy of it is how they drift apart.
 */

import type { WorkerRow } from './nodes/reconstructWorkers';

/**
 * One worker process, as the dashboards read it: the partition index it
 * owns, its state (`live`, `stale`, `held`, `idle` or `down`, as `wp nodes
 * status` reads the slot), when it started and last beat, and whether a
 * restart is queued on the partition's lock dir.
 */
export type PartitionSummary = Pick<
	WorkerRow,
	'partition' | 'state' | 'started_at' | 'heartbeat_age' | 'restart_pending'
>;

/**
 * Reduce a topology's worker rows to one summary per partition.
 *
 * The first row of a partition supplies the process fields, because every row
 * of a partition reads the same lock dir: `state`, `started_at` and
 * `heartbeat_age` are identical across them. `restart_pending` folds with OR
 * instead, so a flag on any row survives.
 *
 * `state` rides through as the server's verdict. The server judges each
 * heartbeat against the topology's OWN declared `stale_timeout`, which the
 * job pools raise to 600s, so a threshold applied here would call a live
 * job-worker stalled and contradict `wp nodes status` reading that same
 * heartbeat.
 *
 * @param workers A topology's worker rows, each carrying these fields plus its
 *                own handler, source and probe state. Null summarizes as no
 *                partitions.
 * @return One summary per partition, ordered by partition number rather than
 *   by the order the rows arrived in.
 */
export function partitionSummaries(
	workers: readonly PartitionSummary[] | null
) {
	const byPartition = new Map< number, PartitionSummary >();
	( workers || [] ).forEach( ( wk ) => {
		const cur = byPartition.get( wk.partition );
		if ( ! cur ) {
			byPartition.set( wk.partition, {
				partition: wk.partition,
				// The server's verdict, never re-derived from a hardcoded age.
				state: wk.state,
				started_at: wk.started_at,
				heartbeat_age: wk.heartbeat_age,
				restart_pending: !! wk.restart_pending,
			} );
		} else if ( wk.restart_pending ) {
			cur.restart_pending = true;
		}
	} );
	return [ ...byPartition.values() ].sort(
		( a, b ) => a.partition - b.partition
	);
}
