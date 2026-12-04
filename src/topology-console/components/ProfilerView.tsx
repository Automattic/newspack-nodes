/**
 * ProfilerView — the Inspector's Profiler modal: the Router's per-node
 * self-time table, which is `list_profiles` and nothing else.
 *
 * It renders exactly the command's columns (AVERAGE / TIME / COUNT / WINDOW /
 * RATE / AGE / WHAT), taken as rows via `-s` rather than parsed back out of the
 * fixed-width text — same derivation, so the grid and the REPL can never
 * disagree. `--total--` rides in as the last row and is pinned to the footer.
 *
 * One `Poller` node (a router-TIMER-hitchhiking TimerNode publishing its reply
 * as `reply`) is mounted on the backbone while the modal is open, routed
 * through `_cwd` so it reports the current scope — browser-local at root, the
 * cd'd worker when pivoted. PHP and JS emit the same keys, so either renders
 * unchanged. The toolbar sets profiling in that same scope, so one modal both
 * starts the measurement and reads it.
 */

import { useEffect, useMemo, useRef, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import { Core } from '../../runtime/core';
import { FROM, TO } from '../../runtime/message';
import { isDumperNode, isPollerNode } from '../../runtime/node-kinds';
import type { Node } from '../../runtime/node';
import type { ProfileStats } from '../../runtime/command-interpreter-node';
import { usePoller } from '../hooks/usePoller';
import names from '../../runtime/reserved-node-names.json';
import { Grid, useSortState } from './SortableGrid';
import './inspector-views.scss';

/**
 * The one poller node the view mounts and reads. `Core` is a per-page registry
 * every dashboard on the page shares, so the name is prefixed to keep it clear
 * of the other views' pollers.
 */
const POLLER = 'profiler:fetch';

/** The command answers rows rather than a text table. */
const SORTABLE = [ '-s' ];

/**
 * Format one numeric cell to a fixed number of decimals, as the command's own text
 * table prints it.
 *
 * @param places Decimals to keep.
 * @return The column's cell formatter.
 */
const fixed = ( places: number ) => ( v: number ) => v.toFixed( places );

/**
 * `list_profiles`' own columns, in its own order, at the decimals its text
 * table prints: AVERAGE to six, TIME, WINDOW and RATE to two. Everything but
 * WHAT sorts numerically on the raw value.
 */
const COLS = [
	{ key: 'avg', label: 'AVERAGE', numeric: true, format: fixed( 6 ) },
	{ key: 'time', label: 'TIME', numeric: true, format: fixed( 2 ) },
	{ key: 'count', label: 'COUNT', numeric: true },
	{ key: 'window', label: 'WINDOW', numeric: true, format: fixed( 2 ) },
	{ key: 'rate', label: 'RATE', numeric: true, format: fixed( 2 ) },
	{ key: 'age', label: 'AGE', numeric: true },
	{ key: 'what', label: 'WHAT' },
];

/**
 * Send a modal button's command to the viewed scope, `_cwd`, apart from the REPL:
 * FROM is bare `_ui`, so its reply reaches the transcript, and its echo is
 * written there, only while `debug_ui` is on. `minter` mints and signs it;
 * FROM and TO are written afterwards, since the signature covers the
 * semantics alone (ADR-15).
 *
 * @param minter The node that mints and signs the command.
 * @param verb   The command `_cwd` runs.
 * @param args   Its argument tokens.
 * @return Whether it was sent: false with no interpreter, or while
 *   a session is being re-established and nothing can sign.
 */
export function sendFromUi(
	minter: Pick< Node, 'command' > | null,
	verb: string,
	args: string[]
): boolean {
	const interpreter = Core.node( names.COMMAND_INTERPRETER );
	const m = interpreter ? minter?.command( verb, args ) : null;
	if ( ! interpreter || ! m ) {
		return false;
	}
	m[ FROM ] = names.UI;
	m[ TO ] = names.CWD;
	Core.nodeOf( names.OUTPUT, isDumperNode )?.appendUi( {
		kind: 'sent',
		text: [ 'command_node', names.CWD, verb, ...args ].join( ' ' ),
	} );
	interpreter.fill( m );
	return true;
}

/**
 * One `list_profiles -s` row: the stats the command derives from a raw profile
 * record, plus the node name — or `--total--` — in `what`.
 */
type ProfileRow = ProfileStats & { what: string };

/**
 * Mount the poller, render its rows as a sortable grid, and stand the
 * profiling control above them.
 *
 * @return The Profiler modal view.
 */
export default function ProfilerView() {
	const [ sort, onSort ] = useSortState( 'avg', 'desc' );
	const { value: reply, pollNow } = usePoller( {
		name: POLLER,
		guard: isPollerNode,
		verb: 'list_profiles',
		args: SORTABLE,
		field: 'reply',
	} );
	const all = Array.isArray( reply ) ? reply : null;
	// Profiling off answers with the --total-- row alone (count 0).
	const profilingOn = null !== all && all.length > 1;

	// Optimistic override; each poll reply reconciles it (server truth wins).
	const [ optimistic, setOptimistic ] = useState< boolean | null >( null );
	// Override: agreement clears; one stale reply tolerated; two surrender.
	const disagreeRef = useRef( 0 );
	useEffect( () => {
		if ( null === optimistic ) {
			return;
		}
		if ( profilingOn === optimistic || disagreeRef.current >= 1 ) {
			disagreeRef.current = 0;
			setOptimistic( null );
			return;
		}
		disagreeRef.current += 1;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ reply ] );
	const showStop = null !== optimistic ? optimistic : profilingOn;

	/**
	 * Set profiling in the viewed scope, and show the new state on the click
	 * rather than a poll later: the button reads optimistically until a reply
	 * confirms or overrules it.
	 *
	 * Sends the explicit `profile on` / `profile off` rather than the bare
	 * toggle, because a toggle carries the reading it was clicked against — a
	 * stale one turns profiling off in the scope the operator meant to
	 * measure. The poller mints it, and the button reads its answer off the
	 * next poll, since a reply landing on the poller would stand in for the
	 * rows. Polling again straight after puts that poll on the next tick, not
	 * the next interval.
	 *
	 * @param enable Whether profiling should run in that scope.
	 */
	const setProfiling = ( enable: boolean ) => {
		disagreeRef.current = 0;
		setOptimistic( enable );
		if (
			sendFromUi( Core.node( POLLER ), 'profile', [
				enable ? 'on' : 'off',
			] )
		) {
			pollNow();
		}
	};

	const rows = useMemo(
		() =>
			( all ?? [] ).filter( ( r: ProfileRow ) => '--total--' !== r.what ),
		[ all ]
	);
	const footer = useMemo(
		() =>
			( all ?? [] ).find( ( r: ProfileRow ) => '--total--' === r.what ) ??
			null,
		[ all ]
	);

	return (
		<div className="nodes-profiler" data-testid="profiler-view">
			<div className="nodes-profiler__toolbar">
				<button
					type="button"
					className={ `button is-compact${
						showStop ? ' is-active' : ''
					}` }
					onClick={ () => setProfiling( ! showStop ) }
				>
					{ showStop
						? __( 'stop profiling', 'newspack-nodes' )
						: __( 'profile', 'newspack-nodes' ) }
				</button>
			</div>
			<Grid
				testid="profiler-grid"
				cols={ COLS }
				rows={ rows }
				sort={ sort }
				onSort={ onSort }
				footer={ footer }
			/>
		</div>
	);
}
