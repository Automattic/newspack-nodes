/**
 * RuntimeView — a live view of the current scope's Event_Framework: its
 * registered timers and its cURL/EventSource handles, each as a click-to-sort
 * grid; the handles grid shows only when there are handles. A timer due every
 * tick (NEXT <= 0) whose FIRES keep climbing is a drain spinner; those rows
 * take the alert tint and a ⚠ in the flag column.
 *
 * Shown inside the Inspector's Runtime modal. It mounts TWO `Poller` nodes
 * (router-TIMER-hitchhiking TimerNodes publishing their reply as `reply`) on
 * the backbone while the modal is open — one per command, `list_timers -s` and
 * `list_handles -s` — each routed through `_cwd` so it reports the current
 * scope: browser-local at root, the cd'd worker when pivoted. One node per
 * command is the contract rather than a convenience — a reply comes back
 * addressed to the node that minted it, so nothing here correlates anything
 * (ADR-7) — and both mints still leave in the one POST the tick batches.
 *
 * `-s` hands back the same rows the text tables print, so the grid sorts
 * structured values instead of parsing a fixed-width table, and the REPL and
 * the grid cannot disagree about what a row means. The two scopes fill those
 * rows differently: PHP knows when each timer next fires and numbers its
 * handles, while the browser reports `next_ms` as null and puts the
 * EventSource readyState in the handle ID column. Spinner detection reads
 * `next_ms`, so it flags only in a worker scope.
 */

import { useEffect, useRef, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import { usePoller } from '../hooks/usePoller';
import { isPollerNode } from '../../runtime/node-kinds';
import { Grid, useSortState } from './SortableGrid';
import type { Row } from './SortableGrid';
import './inspector-views.scss';

/** Registered name of the `list_timers` poller the timers grid reads. */
const TIMER_POLLER = 'timers:fetch';

/** Registered name of the `list_handles` poller the handles grid reads. */
const HANDLE_POLLER = 'handles:fetch';

/** Both commands answer rows rather than a text table. */
const SORTABLE = [ '-s' ];

/**
 * Timer grid columns, in `list_timers`' own order. A `numeric` column sorts by
 * value; lexically, FIRES 10 files between 1 and 2.
 */
const TIMER_COLS = [
	{ key: 'id', label: 'ID', numeric: true },
	{ key: 'active', label: 'ACTIVE' },
	{ key: 'interval_ms', label: 'INTERVAL', numeric: true },
	{ key: 'mode', label: 'MODE' },
	{ key: 'next_ms', label: 'NEXT', numeric: true },
	{ key: 'oneshot', label: 'ONESHOT' },
	{ key: 'fires', label: 'FIRES', numeric: true },
	{ key: 'type', label: 'TYPE' },
	{ key: 'name', label: 'NAME' },
];

/**
 * Handle grid columns, in `list_handles`' own order. ID is deliberately not
 * numeric: PHP hands back an integer handle id, the browser the EventSource
 * readyState label, and a numeric sort collapses every label to one value.
 */
const HANDLE_COLS = [
	{ key: 'id', label: 'ID' },
	{ key: 'count', label: 'COUNT', numeric: true },
	{ key: 'type', label: 'TYPE' },
	{ key: 'name', label: 'NAME' },
];

/**
 * Render the Runtime modal body: the current scope's timers and handles.
 *
 * @return The Runtime modal view.
 */
export default function RuntimeView() {
	const [ timerSort, onTimerSort ] = useSortState( 'name' );
	const [ handleSort, onHandleSort ] = useSortState( 'name' );
	// One poller per command, both asking `_cwd`; null until the first reply.
	const { value: data } = usePoller( {
		name: TIMER_POLLER,
		guard: isPollerNode,
		verb: 'list_timers',
		args: SORTABLE,
		field: 'reply',
	} );
	const timers = Array.isArray( data ) ? data : [];
	const { value: handleData } = usePoller( {
		name: HANDLE_POLLER,
		guard: isPollerNode,
		verb: 'list_handles',
		args: SORTABLE,
		field: 'reply',
	} );
	const handles = Array.isArray( handleData ) ? handleData : [];

	/**
	 * The reply already folded into the baseline. StrictMode double-invokes
	 * this effect on the same reply, and a second fold would measure the poll
	 * against a baseline it had just written, clearing every flag.
	 */
	const lastDataRef = useRef< unknown >( null );
	/** FIRES per timer name at the previous poll — the baseline a climb beats. */
	const prevFiresRef = useRef( new Map() );
	/** Timer names whose FIRES grew between the last two polls. */
	const [ climbing, setClimbing ] = useState( () => new Set() );
	useEffect( () => {
		if ( lastDataRef.current === data ) {
			return;
		}
		lastDataRef.current = data;
		const next = new Map();
		const grew = new Set();
		for ( const t of Array.isArray( data ) ? data : [] ) {
			const fires = Number( t.fires ) || 0;
			next.set( t.name, fires );
			if (
				prevFiresRef.current.has( t.name ) &&
				fires > prevFiresRef.current.get( t.name )
			) {
				grew.add( t.name );
			}
		}
		prevFiresRef.current = next;
		setClimbing( grew );
	}, [ data ] );

	/**
	 * The extra class for one timer row. A timer due every tick whose FIRES
	 * climbed since the last poll is spinning the drain loop; one with a
	 * future `next_ms` is doing its job, however fast it fires.
	 *
	 * The typeof guard is what leaves the browser scope unflagged: it reports
	 * `next_ms` as null for every timer, and `null <= 0` is true.
	 *
	 * @param r One `list_timers -s` row.
	 * @return The class to append, or '' for an ordinary row.
	 */
	const timerRowClass = ( r: Row ) =>
		'number' === typeof r.next_ms &&
		r.next_ms <= 0 &&
		climbing.has( r.name )
			? ' nodes-runtime__row--spinner'
			: '';

	return (
		<div className="nodes-runtime" data-testid="runtime-view">
			<div className="nodes-runtime__section">
				<h3 className="nodes-runtime__title">
					{ __( 'Timers', 'newspack-nodes' ) }
				</h3>
				<Grid
					testid="runtime-timers"
					cols={ TIMER_COLS }
					rows={ timers }
					sort={ timerSort }
					onSort={ onTimerSort }
					rowClass={ timerRowClass }
				/>
			</div>
			{ handles.length > 0 && (
				<div className="nodes-runtime__section">
					<h3 className="nodes-runtime__title">
						{ __( 'Handles', 'newspack-nodes' ) }
					</h3>
					<Grid
						testid="runtime-handles"
						cols={ HANDLE_COLS }
						rows={ handles }
						sort={ handleSort }
						onSort={ onHandleSort }
					/>
				</div>
			) }
		</div>
	);
}
