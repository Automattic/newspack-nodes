/**
 * The always-on Overview sampler: one timer (`SAMPLE_INTERVAL_MS`, 5 seconds,
 * on the shared grid of ADR-17) driving `IoTelemetry.sample()`, so the overlay's rate charts carry
 * continuous history whether or not the panel is open or the Overview tab is
 * selected. `DebugOverlay` holds a reference for as long as `isDebugEnabled()`
 * says the overlay is on.
 *
 * Ref-counted on a window singleton, like Core and IoTelemetry: a page can
 * mount more than one DebugOverlay from separately built bundles, and they must
 * share ONE timer. Two would append two rows per cadence into a fixed-size
 * ring, halving the wall-clock span the persisted chart covers. The timer
 * starts on the first `startOverviewSampler()` and stops on the last balanced
 * `stopOverviewSampler()`.
 *
 * It does NOT ride the Router (`useRouterTick`): it is always-on, independent
 * of any graph, and its whole job is to keep sampling when a graph is torn
 * down or was never mounted. Riding the thing it measures would blind it
 * exactly when the history matters. An unnamed `TimerNode` holds a slot of its
 * own, which still fires on the grid's boundaries.
 */

import { IoTelemetry, SAMPLE_INTERVAL_MS } from '../runtime/io-telemetry';
import { TimerNode } from '../runtime/timer-node';

/** An unnamed timer whose every fire takes one sample. */
class SamplerTimer extends TimerNode {
	/** Take the sample; there is no message to send. */
	fire(): void {
		IoTelemetry.sample();
	}
}

/**
 * Window property holding the shared `{ id, refs }` record. The window is the
 * sharing surface because every consumer bundle inlines its own copy of this
 * module, so a module-level record would give each copy a timer of its own —
 * the same reason IoTelemetry parks its accumulator there.
 */
const GLOBAL_KEY = '__newspackNodesOverviewSamplerTimer';

/** The armed timer, null while stopped, and the count of live references. */
interface SamplerRecord {
	timer: TimerNode | null;
	refs: number;
}

/** `window`, carrying the record once a copy creates it. */
type SamplerWindow = Window & { [ GLOBAL_KEY ]?: SamplerRecord };

/**
 * Read the shared sampler record, creating it when the window holds none.
 * Every call re-checks the window rather than caching the object here, so
 * deleting the property — how the unit test resets between cases — yields a
 * clean record instead of a stale one this module still points at.
 *
 * @return The armed timer, null while stopped, and the count of live
 *   references.
 */
function store(): SamplerRecord {
	const host = window as SamplerWindow;
	if ( ! host[ GLOBAL_KEY ] ) {
		host[ GLOBAL_KEY ] = { timer: null, refs: 0 };
	}
	return host[ GLOBAL_KEY ];
}

/**
 * Take a reference on the shared sampler, starting the `IoTelemetry.sample()`
 * timer if this is the first caller. Every start must be balanced by a
 * `stopOverviewSampler()`, or the timer outlives the overlay that wanted it.
 */
export function startOverviewSampler(): void {
	const s = store();
	s.refs += 1;
	if ( null === s.timer ) {
		s.timer = new SamplerTimer();
		// fireCb() fires only a timer with somewhere to send.
		s.timer.sink = s.timer;
		s.timer.setTimer( SAMPLE_INTERVAL_MS );
	}
}

/**
 * Release one reference taken by `startOverviewSampler()`, stopping the shared
 * timer once the last holder lets go. Safe to call with every reference
 * already released: the count floors at zero, where a count left negative would
 * carry into the next start and leave its timer running after every holder
 * has let go.
 */
export function stopOverviewSampler(): void {
	const s = store();
	if ( s.refs > 0 ) {
		s.refs -= 1;
	}
	if ( 0 === s.refs && null !== s.timer ) {
		s.timer.stopTimer();
		s.timer = null;
	}
}
