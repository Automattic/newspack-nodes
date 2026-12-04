/**
 * useBatchedPoll — the mount and batching boilerplate every poll-pattern
 * dashboard would otherwise re-wire, so that a dashboard hook is only its
 * slices. It sets four things up, and the caller never touches them:
 *
 *  - the exospine mount, which raises the `_command_interpreter` sinking into
 *    `_router`, plus that backbone's `_http` HttpOut egress, and the
 *    observe-only `<group>:shell` Tap of every group a slice targets,
 *  - the `_http` command client, which is the I/O boundary HttpOut defaults to,
 *  - a fan-out `Tee` and a router-hitchhiking `Timer` targeting it, so one tick
 *    reaches every slice,
 *  - the page-visibility gate. A hidden tab unregisters the Timer from the
 *    Router's TIMER channel, so nothing fans out and nothing POSTs; a visible
 *    one registers it again and polls at once, as an unpause does.
 *
 * It brackets nothing itself. The Router owns the `HttpOut` lock and flush
 * around a tick, so every command that tick mints leaves in ONE POST; opening a
 * bracket here would make this mount a second bracket owner and cost the tick a
 * second POST. A first load or a `pollNow()` marks this Timer due and then runs
 * the Router's tick, which is how whatever else was due rides the same POST.
 *
 * The caller supplies a `build( { interpreter, tee } )` adding ONLY the
 * dashboard-specific nodes, typically one `addSliceFetcher` per slice. The
 * caller still names the egress target path: the exospine provides `_http` and
 * the Tap of each group a slice's target names, and the caller names the group
 * and the server CI mount owning the command, which `egressPath( group, ci )`
 * spells.
 *
 *   useBatchedPoll( {
 *     build:      ( { interpreter, tee } ) => slices.forEach( … ),
 *     timerName:  'insights:timer',
 *     teeName:    'insights:tee',
 *     intervalMs: 10000,
 *     paused,          // suspend the poll without unmounting (a drag in flight)
 *   } );
 *
 * It returns the live interpreter and a `pollNow()`, and re-renders after every
 * build so that each widget's `useNodeField` re-subscribes to the freshly
 * mounted view nodes.
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import type { MutableRefObject } from 'react';
import {
	TeeNode,
	TimerNode,
	mountExospine,
	hasSession,
	useNodeField,
} from '@newspack-nodes/runtime';
import { addSliceFetcher } from '../helpers/addSliceFetcher';
import { armTimer, keepUnsignedDue, pollTimerNow } from '../helpers/armTimer';
import { egressPath } from '../helpers/egressPath';
import { holdsSlice, isSliceViewNode } from '../nodes/slice-view-node';
import usePageVisibility from './usePageVisibility';

import type { NodeClassOrName } from '../../runtime/node';
import type { CommandInterpreterNode } from '../../runtime/command-interpreter-node';
import type { Exospine, ExospineBuild } from '../../runtime/exospine';

/**
 * What a `build` callback is handed: the backbone it registers its slices on,
 * and the Tee the tick reaches them through.
 */
type BatchedPollSpine = Pick< Exospine, 'interpreter' > & {
	/** The owned fan-out Tee, already the Timer's target. */
	tee: TeeNode;
};

/** A batched poll's configuration. */
interface BatchedPollOptions {
	/**
	 * Adds the dashboard's slice nodes onto the owned Tee. A function it
	 * returns runs as cleanup, before those nodes are removed.
	 */
	build: ( spine: BatchedPollSpine ) => unknown;
	/** Name for the owned router-hitchhike Timer. */
	timerName: string;
	/** Name for the owned fan-out Tee. */
	teeName: string;
	/**
	 * Suspend polling while true (stops the Timer hitchhike, like a hidden
	 * tab); going false polls at once, then resumes the cadence. A paused
	 * mount STILL delivers its one first load — see `enabled` for the gate
	 * that does not.
	 */
	paused?: boolean;
	/**
	 * False costs nothing at all: no first load, no timer. `paused` suspends
	 * a surface that is open; this is for one that was never opened. Flipping
	 * it true delivers the first load then.
	 */
	enabled?: boolean;
	/**
	 * True to clip onto a backbone somebody else owns — a poll that is a PART
	 * of a page rather than its graph. The owner keeps Reset Graph and the
	 * full rebuild; a passenger re-attaches when the backbone comes back.
	 */
	passenger?: boolean;
	/**
	 * Poll cadence in ms, REQUIRED and >= 1000 — TimerNode's hitchhike
	 * threshold, so the tick stays inside the lock/flush bracket. 1000 rides
	 * every router tick, which lands just after each boundary of the same
	 * grid, unless its last fire was stamped after the boundary that tick is
	 * due at, which takes a tick whose work ran past a whole second; above
	 * that `fireCb` throttles to the interval against the shared wall-clock
	 * grid (ADR-17), so two surfaces on one cadence meet on the same tick and
	 * share the POST. Changing it re-arms the Timer.
	 */
	intervalMs: number;
}

/**
 * Listener id for the one-shot first load. Its presence in the Timer's FIRE
 * registrations is the whole record that the load is still owed, so there is no
 * second copy of that state to fall out of step with it.
 */
const FIRST_LOAD_LISTENER = 'useBatchedPoll:first-load';

/**
 * Default cadence for a catalog slice, in milliseconds.
 *
 * A catalog changes when someone EDITS it, so its poll is a retry rather than a
 * feed: slow enough that the palette's whole class list is not on the wire every
 * second, often enough that a turned-over session recovers without a reload. A
 * list moving on a clock of its own — rows that expire — states a faster cadence
 * through `intervalMs`.
 */
const CATALOG_MS = 30000;

/**
 * Does this mount still owe its one first load?
 *
 * The first-load listener retires itself by answering false on the tick that
 * delivers it, and `Node`'s `notify()` drops a listener that does, so asking
 * whether it is still registered is asking whether the load has happened.
 *
 * @param timer The owned Timer node.
 * @return True while the first load is still owed.
 */
function isFirstLoadPending( timer: TimerNode ) {
	return Object.prototype.hasOwnProperty.call(
		timer.registrations.FIRE,
		FIRST_LOAD_LISTENER
	);
}

/**
 * Arm or disarm the owned Timer against the gates deciding whether this mount
 * should be polling at all. Arming a disarmed Timer polls at once: a resume or
 * an owed first load.
 *
 * A paused mount stays armed while its first load is still owed, because pause
 * suspends a CADENCE and a surface that has never shown its data has no cadence
 * to suspend. `enabled` carries no such exemption: an unopened surface owes
 * nothing.
 *
 * @param timer         The owned Timer node.
 * @param isPageVisible Whether the tab is showing.
 * @param paused        The caller's pause flag.
 * @param intervalMs    Cadence to arm, in milliseconds.
 * @param enabled       False disarms outright.
 */
function syncTimer(
	timer: TimerNode,
	isPageVisible: boolean,
	paused: boolean | undefined,
	intervalMs: number,
	enabled = true
): void {
	if (
		enabled &&
		isPageVisible &&
		( ! paused || isFirstLoadPending( timer ) )
	) {
		armTimer( timer, intervalMs );
	} else {
		timer.stopTimer();
	}
}

/**
 * Mounts the batched-poll graph once and keeps it in step with page visibility,
 * pause, and cadence. See the module overview above for what it wires up.
 *
 * @param  opts Poll configuration.
 * @return A ref to the live interpreter, and `pollNow()` — fire the batched poll tick off-cadence.
 * @throws {TypeError} When `intervalMs` is absent or below the 1000ms floor.
 */
export function useBatchedPoll( opts: BatchedPollOptions ): {
	interpreterRef: MutableRefObject< CommandInterpreterNode | null >;
	pollNow: () => void;
} {
	// @longform
	// Required, and >= 1000, which is TimerNode's own hitchhike threshold.
	// A sub-second value takes an own setInterval slot, off the Router's
	// tick and its wall-clock grid (ADR-17), so its POST never joins the
	// tick's with the page's other polls. Sub-second polling belongs to
	// `useRouterTick`. The floor also makes
	// arming a plain `setTimer( intervalMs )` with no branch: a bare
	// `setTimer()` takes its interval from the Router and would discard the
	// caller's cadence without a word.
	if ( ! ( opts.intervalMs >= 1000 ) ) {
		throw new TypeError(
			`useBatchedPoll( { timerName: '${ opts.timerName }' } ) needs an intervalMs >= 1000`
		);
	}
	// Read opts live inside build without re-running the once-only effect.
	const optsRef = useRef( opts );
	optsRef.current = opts;

	// Bumped after (re)build so widgets' useNodeField rebinds to new views.
	const [ , bumpBuild ] = useState( 0 );

	// Interpreter and Timer, captured in build so the sync effect reaches them.
	const interpreterRef = useRef< CommandInterpreterNode | null >( null );
	const timerRef = useRef< TimerNode | null >( null );

	// Runs ONE batched tick; captured during build like the two refs above.
	const fireTickRef = useRef< ( () => void ) | null >( null );

	// Pause polling while the tab is hidden.
	const isPageVisible = usePageVisibility();

	// An unopened surface owns NOTHING — no request, and no named node.
	const enabled = false !== opts.enabled;

	useEffect( () => {
		if ( ! enabled ) {
			return undefined;
		}
		const build: ExospineBuild = ( { interpreter } ) => {
			// The fan-out Tee + the router-hitchhike Timer that fans each tick.
			const { teeName, timerName } = optsRef.current;
			const tee = interpreter.makeNode( TeeNode, teeName );

			// The caller adds its slice nodes onto the owned Tee.
			const cleanup = optsRef.current.build( { interpreter, tee } );

			const timer = interpreter.makeNode( TimerNode, timerName );
			timer.connectNode( teeName );
			timerRef.current = timer;

			interpreterRef.current = interpreter;

			// Ask into THIS tick and let the Router run it; see pollTimerNow.
			const fireTick = () => pollTimerNow( timer );
			fireTickRef.current = fireTick;

			// An unsigned tick minted nothing, so re-offer it on the next.
			keepUnsignedDue( timer );

			// @longform The first load lands on the first SIGNED tick, then
			// retires itself by answering false. A paused mount armed only
			// to get it stops again here, which is why pause is re-read
			// rather than trusted from arming time.
			timer.register( 'FIRE', FIRST_LOAD_LISTENER, () => {
				if ( ! hasSession() ) {
					return;
				}
				if ( optsRef.current.paused ) {
					timer.stopTimer();
				}
				return false;
			} );

			// ARM first: the Router fires only what its TIMER holds.
			const visible = 'visible' === document.visibilityState;
			// Paused still rides the router until one signed first load fires.
			syncTimer(
				timer,
				visible,
				optsRef.current.paused,
				optsRef.current.intervalMs
			);
			if ( visible ) {
				fireTick();
			}

			// Re-render so each widget's useNodeField rebinds to the new view.
			bumpBuild( ( n ) => n + 1 );

			// Undo the non-node hooks before the nodes are removed on teardown.
			return () => {
				timerRef.current = null;
				interpreterRef.current = null;
				fireTickRef.current = null;
				if ( 'function' === typeof cleanup ) {
					cleanup();
				}
			};
		};

		const { teardown } = mountExospine( build, {
			passenger: true === optsRef.current.passenger,
		} );
		return teardown;
	}, [ enabled ] );

	/**
	 * Run the ROUTER's tick NOW, off-cadence, having marked this poll due —
	 * one batched POST of every slice, with each `argsFn()` reading the
	 * caller's current refs.
	 *
	 * This is how a consumer refreshes after a filter change. The tick already
	 * fans to every slice inside the Router's lock/flush bracket, so nothing
	 * is left to hand-batch: rebuilding that bracket around hand-sent copies of
	 * the same commands re-implements this one line.
	 */
	const pollNow = useCallback( () => fireTickRef.current?.(), [] );

	// Sync visibility/pause/cadence; a pending first load overrides pause.
	useEffect( () => {
		const timer = timerRef.current;
		if ( ! timer ) {
			return;
		}
		syncTimer(
			timer,
			isPageVisible,
			opts.paused,
			opts.intervalMs,
			enabled
		);
	}, [ isPageVisible, opts.paused, opts.intervalMs, enabled ] );

	return { interpreterRef, pollNow };
}

/**
 * useCatalogSlice — poll one CI's catalog command as a slice and read what it
 * published: the whole of a catalog hook that is not its own field names.
 *
 * Every catalog wants this — the palette's classes, the OPEN dialog's saved
 * topologies, the vault_id dropdown's vaults. A one-shot load behind a latch or
 * a memoised promise empties its list for the life of the page the first time it
 * fails; polled, the tick IS the retry, and a save owes the list no reload.
 * Riding the router tick, batched with everything else due on it, the poll costs
 * no request of its own. Not `useCatalog` — that name is the console's catalog
 * CONTEXT.
 *
 * The caller names the model's type `M`, which its view class declares.
 *
 * @param o Options.
 * @return The published model, plus `loading`, `error`, and a
 *         `refresh()` for the caller that just CHANGED the list and
 *         should not wait out the cadence to see it.
 */
export function useCatalogSlice< M extends object >( {
	scope,
	group,
	ci,
	viewClass,
	key,
	command = 'list',
	enabled = true,
	intervalMs = CATALOG_MS,
}: {
	/** Names this catalog's own nodes. */
	scope: string;
	/** The surface asking, whose Tap the command passes. */
	group: string;
	/** The server CI mount owning the command. */
	ci: string;
	/**
	 * The catalog verb; `list` by default, and `dump` for a CI whose rows
	 * each carry a nested structure.
	 */
	command?: string;
	/** The view class publishing the slice, or its registered name (ADR-16). */
	viewClass: NodeClassOrName;
	/**
	 * The model field holding the list — empty until the first reply lands,
	 * which is what `loading` reads.
	 */
	key: keyof M & string;
	/** False costs no request at all, so a surface that is never opened is free. */
	enabled?: boolean;
	/**
	 * Cadence; defaults to the catalog cadence. A list that moves on a clock
	 * of its own — rows that expire — states a faster one.
	 */
	intervalMs?: number;
} ): Partial< M > & {
	loading: boolean;
	error: string | null;
	refresh: () => void;
} {
	const { pollNow } = useBatchedPoll( {
		build: ( { interpreter, tee } ) =>
			addSliceFetcher( interpreter, {
				fetcher: `${ scope }:fetch`,
				receiver: `${ scope }:in`,
				command,
				view: `${ scope }:view`,
				viewClass,
				tee,
				target: egressPath( group, ci ),
			} ),
		timerName: `${ scope }:timer`,
		teeName: `${ scope }:tee`,
		enabled,
		intervalMs,
	} );

	const view = useNodeField( `${ scope }:view`, isSliceViewNode, 'view' );
	const model: Partial< M > & { error?: string | null } = holdsSlice<
		Partial< M >
	>( view, key )
		? view
		: {};

	return {
		...model,
		loading: enabled && ! model[ key ] && ! model.error,
		error: model.error ?? null,
		refresh: pollNow,
	};
}
