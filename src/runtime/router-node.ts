/**
 * Router — `_router`, where a TO path becomes a delivery, and the one heartbeat
 * the whole page graph ticks on.
 *
 * Addressing is by name and path rather than by reference, so a node holds no
 * handle on its peers: `a/b/c` means "find `a`, give it `b/c`". The same node
 * owns the tick, because a graph already paying for one heartbeat should not
 * grow a second — every periodic poller hitchhikes this one, and everything
 * they mint during a tick leaves in `HttpOut`'s one batched POST.
 */

import { TimerNode } from './timer-node';
import { isHttpOutNode, isTimerNode } from './node-kinds';
import { MAX_FROM_SIZE } from './node';
import type { Node, NodeSchemaRecord } from './node';
import type { ProfileInfo } from './command-interpreter-node';
import { Core } from './core';
import {
	FROM,
	TO,
	TYPE,
	ID,
	VALUE,
	TIMESTAMP,
	TM_ERROR,
	TM_COMMAND,
	TM_NOREPLY,
	newMessage,
} from './message';
import type { Message } from './message';
import names from './reserved-node-names.json';
import { isRecord } from './guards';

/**
 * The one cadence every hitchhiking poller rides, in milliseconds.
 *
 * The value is load-bearing at both ends. `TimerNode.setTimer()` sends any
 * interval of at least 1000ms to the Router rather than to a slot of its own,
 * and `TimerNode.fireCb()` throttles a hitchhiker above it to its grid, and
 * one at exactly this cadence to the same grid less a tenth of a tick. The
 * Router's own tick lands just after each boundary of that grid, so a poller
 * armed at this cadence fires on every tick unless its last fire was stamped
 * after the boundary that tick is due at, which takes a tick whose work ran
 * past a whole second.
 */
export const ROUTER_TICK_MS = 1000;

/**
 * Dispatches messages by path and drives the TIMER channel.
 *
 * `fill()` peels the head segment off TO and hands the message to the node that
 * segment names. The Router has no sink and refuses one: what it cannot peel it
 * drops, and a miss answers NOT_AVAILABLE back along FROM.
 *
 * The second job is why it extends `TimerNode`. `fireCb()` calls each TIMER
 * registrant's own `fireCb()` directly — the Router-hitchhike pattern, which
 * buys a node periodic work without a slot of its own, ported from Tachikoma's
 * `Router::fire_cb` and `notify_timer`. Overriding is what makes the pattern
 * possible: `TimerNode.fireCb()` returns early on a node with no sink, and the
 * Router has none. The Router cannot hitchhike itself either, so it takes its
 * own slot in the constructor.
 *
 * Dispatch profiling stays off until `profiles()` is handed a table, and while
 * it is null `fill()` takes a branch that costs nothing.
 */
export class RouterNode extends TimerNode {
	/** Seconds of idleness after which `trimProfiles()` drops an entry (Tachikoma: 900). */
	static PROFILE_TTL_S = 900;

	/**
	 * Clock seam replacing the two `Core.now()` reads that bracket a profiled
	 * dispatch. Tests assign a closure returning a scripted sequence, so
	 * elapsed times are exact; production leaves it null.
	 *
	 * Signature: `function (): number`, seconds.
	 */
	static clock: ( () => number ) | null = null;

	/**
	 * Per-node self-time profiles keyed by node name; null = profiling off.
	 * Static like Router.pm's package-global $PROFILES: the table belongs to
	 * the process rather than to any one Router instance.
	 *
	 * `time` is self-time in seconds, a nested dispatch having been subtracted
	 * back out of its parent. `oldest` and `timestamp` are the first and last
	 * dispatch recorded, which is the window `list_profiles` reports a rate
	 * over and the idleness `trimProfiles()` measures.
	 */
	static _profiles: Record< string, ProfileInfo > | null = null;

	/**
	 * Open dispatch frames, innermost last (Router.pm's @STACK). `_popProfile`
	 * reads the entry beneath the one it pops to find the parent the child's
	 * elapsed time comes out of.
	 */
	static _profileStack: string[] = [];

	declare _tickAsked: boolean;

	declare _ticking: boolean;

	declare _askedMidTick: boolean;

	declare handlingError: boolean;

	/**
	 * Arm the Router's own slot, ticking just after each boundary of the 1s
	 * grid. Every other Timer hitchhikes that tick, so the Router cannot
	 * hitchhike itself — `isRouter` is what opts it out.
	 */
	constructor() {
		super();
		this.isRouter = true;
		this._tickAsked = false;
		// Inside fireCb's bracket, and whether a tick was asked for there.
		this._ticking = false;
		this._askedMidTick = false;
		this.handlingError = false;
		this.setTimer( ROUTER_TICK_MS );
	}

	/**
	 * Route one message: peel the head segment off TO and fill the node it
	 * names.
	 *
	 * The counter counts messages taken in rather than delivered, so a miss
	 * that bounces a TM_ERROR back through this same `fill()` bumps it twice.
	 * The PHP Router counts identically.
	 *
	 * FROM is measured here rather than trusted. `stampMessage()` guards the
	 * path on the way out of each node, but a message arriving off the wire was
	 * stamped in another process; dropping over `MAX_FROM_SIZE` is what keeps a
	 * routing cycle from growing an unbounded path.
	 *
	 * TO becomes the remainder before the target sees it, so each hop reads
	 * only the path below itself and a deeper Router peels its own head in
	 * turn.
	 *
	 * A TM_NOREPLY command that misses throws instead of bouncing: it asked for
	 * no reply, so a TM_ERROR could not carry the miss. PHP's `send_error()`
	 * throws identically.
	 *
	 * @param  message The 7-field positional message; TO is peeled in place.
	 * @throws {Error} NOT_AVAILABLE for an unanswered TM_NOREPLY command.
	 */
	fill( message: Message ): void {
		this.counter++;

		if ( '' === message[ TO ] ) {
			if ( ! ( message[ TYPE ] & TM_ERROR ) ) {
				this.dropMessage( message, 'message not addressed' );
			}
			return;
		}
		if ( ( message[ FROM ]?.length ?? 0 ) > MAX_FROM_SIZE ) {
			this.dropMessage(
				message,
				`path exceeded ${ MAX_FROM_SIZE } bytes`
			);
			return;
		}

		const to = message[ TO ];
		const slash = to.indexOf( '/' );
		const head = -1 === slash ? to : to.slice( 0, slash );
		const rest = -1 === slash ? '' : to.slice( slash + 1 );

		const target = Core.node( head );
		if ( null === target ) {
			if (
				message[ TYPE ] & TM_COMMAND &&
				message[ TYPE ] & TM_NOREPLY
			) {
				// No bounce can carry it: a load line to a missing node fails.
				const asked = message[ VALUE ];
				const verb = isRecord( asked ) ? asked.name ?? '' : '';
				throw new Error( `NOT_AVAILABLE: ${ to } ${ verb }`.trimEnd() );
			}
			if ( message[ TYPE ] & TM_ERROR ) {
				return;
			}
			if ( this.handlingError ) {
				this.dropMessage( message, 'breaking recursion' );
				return;
			}
			if ( '' !== message[ FROM ] ) {
				const err = newMessage();
				err[ TYPE ] = TM_ERROR;
				err[ TIMESTAMP ] = Core.now();
				err[ FROM ] = message[ TO ];
				err[ TO ] = message[ FROM ];
				err[ ID ] = message[ ID ];
				err[ VALUE ] = 'NOT_AVAILABLE\n';
				this.handlingError = true;
				try {
					this.fill( err );
				} finally {
					this.handlingError = false;
				}
			}
			this.dropMessage( message, 'NOT_AVAILABLE' );
			return;
		}
		message[ TO ] = rest;

		if ( null !== RouterNode._profiles ) {
			const before = this._pushProfile( head );
			try {
				target.fill( message );
			} finally {
				this._popProfile( before );
			}
			return;
		}
		target.fill( message );
	}

	/**
	 * The tick: fire every TIMER registrant, bracketed by `_http`'s lock and
	 * flush.
	 *
	 * This replaces `TimerNode.fireCb()` rather than extending it. That one
	 * returns early on a sinkless node and emits a heartbeat message the Router
	 * would have nowhere to send; this one dispatches `notifyTimer()` instead,
	 * which is the whole hitchhike.
	 *
	 * The bracket is what lets `HttpOut` batch a whole tick's commands into one
	 * POST. There is one `_http` per graph and the Router looks it up itself,
	 * so batching is a property of having a graph rather than of which consumer
	 * mounted last: a mount opening a bracket of its own would make that tick
	 * pay for a second POST. The `finally` flushes even when a subscriber
	 * throws, and trims idle profile entries while profiling is on.
	 *
	 * A tick asked for from INSIDE the walk — a rail refresh sending its command
	 * — is served in the same bracket, by one more pass firing only the
	 * timers marked due, so its commands join this POST. That pass is the
	 * only one: an ask it makes leaves its timer due for the next cadence
	 * tick, so a cycle of asks costs one fire per second rather than a tab
	 * that never yields.
	 */
	fireCb(): void {
		this.fireCount++;
		const http = Core.nodeOf( names.HTTP, isHttpOutNode );
		http?.lock();
		this._ticking = true;
		try {
			this.notifyTimer();
			if ( this._askedMidTick ) {
				this._askedMidTick = false;
				this.notifyTimer( true );
			}
		} finally {
			this._ticking = false;
			this._askedMidTick = false;
			http?.flush();
			if ( null !== RouterNode._profiles ) {
				this.trimProfiles();
			}
		}
	}

	/**
	 * Open a dispatch frame for `name`.
	 *
	 * @param name Node the message is about to be handed to.
	 * @return Start time in seconds, handed straight back to `_popProfile()`.
	 */
	_pushProfile( name: string ): number {
		RouterNode._profileStack.push( name );
		return null !== RouterNode.clock ? RouterNode.clock() : Core.now();
	}

	/**
	 * Close the innermost frame and fold its elapsed time into that node's
	 * entry.
	 *
	 * The same elapsed comes back out of the enclosing frame, so every entry
	 * reports SELF time: a node whose work is one nested dispatch shows the
	 * cost against the callee, not against itself.
	 *
	 * Profiling can be switched off between the push and the pop, so
	 * `_profiles` is re-read; the frame left open then costs nothing, because
	 * `profiles()` empties the stack on any set.
	 *
	 * @param before Start time from `_pushProfile()`.
	 */
	_popProfile( before: number ): void {
		if ( null === RouterNode._profiles ) {
			return;
		}
		const name = RouterNode._profileStack.pop();
		if ( undefined === name ) {
			return;
		}
		const after =
			null !== RouterNode.clock ? RouterNode.clock() : Core.now();
		const profiles = RouterNode._profiles;
		const info = profiles[ name ] ?? {
			time: 0,
			count: 0,
			avg: 0,
			oldest: 0,
			timestamp: 0,
		};
		info.time += after - before;
		info.count++;
		info.avg = info.time / info.count;
		info.oldest = 0 !== info.oldest ? info.oldest : before;
		info.timestamp = after;
		profiles[ name ] = info;

		const stack = RouterNode._profileStack;
		if ( stack.length > 0 ) {
			const parent = stack[ stack.length - 1 ];
			profiles[ parent ] ??= {
				time: 0,
				count: 0,
				avg: 0,
				oldest: 0,
				timestamp: 0,
			};
			profiles[ parent ].time -= after - before;
		}
	}

	/**
	 * Drop profile entries idle longer than `PROFILE_TTL_S`, which the tick
	 * does on every pass while profiling is on. Idleness is measured against
	 * `Core.now()`: the `clock` seam times dispatches, not this sweep.
	 */
	trimProfiles(): void {
		const profiles = RouterNode._profiles ?? {};
		for ( const key of Object.keys( profiles ) ) {
			if (
				Core.now() - profiles[ key ].timestamp >
				RouterNode.PROFILE_TTL_S
			) {
				delete profiles[ key ];
			}
		}
	}

	/**
	 * Call each TIMER registrant's `fireCb()` DIRECTLY — no message, no
	 * `fill()`.
	 *
	 * The channel holds NAMES, so each is resolved fresh on every tick: a name
	 * whose node is gone would be looked up on every tick forever, so it costs
	 * one warning and loses its registration.
	 *
	 * Iterating `Object.keys()` walks a snapshot, so a registrant unregistering
	 * itself or a peer from inside its own `fireCb()` cannot disturb the walk.
	 *
	 * @param dueOnly Fire only the registrants due as the pass begins and still due when reached.
	 */
	notifyTimer( dueOnly = false ): void {
		const registrations = this.registrations.TIMER;
		// Due as the pass begins; an ask made during it waits for the cadence.
		const walk = dueOnly
			? Object.keys( registrations ).filter(
					( n ) => Core.nodeOf( n, isTimerNode )?.due
			  )
			: Object.keys( registrations );
		for ( const name of walk ) {
			const node = Core.nodeOf( name, isTimerNode );
			if ( ! node ) {
				this.stderr( `WARNING: ${ name } forgot to unregister` );
				delete registrations[ name ];
				continue;
			}
			if ( dueOnly && ! node.due ) {
				continue;
			}
			node.fireCb();
		}
	}

	/**
	 * Ask for a tick NOW, coalesced: many asks in one commit run ONE tick.
	 *
	 * A mount that wants its first load says so here rather than opening a
	 * bracket of its own. Three mounts in one commit are three asks and one
	 * tick, so their commands share one lock and flush rather than one each.
	 *
	 * The window is the microtask checkpoint closing the current commit, and
	 * the ask is cleared before the tick runs, so an ask arriving afterwards is
	 * a later tick rather than a lost one. An ask from inside a tick belongs to that
	 * tick: `fireCb()` fires the timers marked due before the flush.
	 */
	requestTick(): void {
		if ( this._ticking ) {
			this._askedMidTick = true;
			return;
		}
		if ( this._tickAsked ) {
			return;
		}
		this._tickAsked = true;
		Promise.resolve().then( () => {
			this._tickAsked = false;
			this.fireCb();
		} );
	}

	/**
	 * Get the profile table, or set it: an object turns profiling on, null
	 * turns it off. Either kind of set empties the frame stack, because
	 * whatever frames stood open belonged to a table that is no longer the one
	 * being written.
	 *
	 * Variadic because null is a VALUE here, so a `set = null` parameter could
	 * not tell a disable from a read.
	 *
	 * @param set New table when given.
	 * @return The table, or null while profiling is off.
	 */
	static profiles(
		...set: Array< Record< string, ProfileInfo > | null >
	): Record< string, ProfileInfo > | null {
		if ( set.length > 0 ) {
			RouterNode._profiles = set[ 0 ];
			RouterNode._profileStack = [];
		}
		return RouterNode._profiles;
	}

	/**
	 * The Router has no sink: it routes by peeling TO.
	 *
	 * Accessor-over-property is the mechanism, not an accident: the base `Node`
	 * constructor assigns `this.sink = null` in its BODY, so that assignment
	 * runs through the setter below and every later one is refused.
	 *
	 * @return Always null.
	 */
	get sink(): null {
		return null;
	}

	/**
	 * Reject every sink but null, so wiring one fails loudly instead of quietly
	 * creating a second, unrouted way out of the Router.
	 *
	 * @param  node Must be null; any node throws.
	 * @throws {Error} When given anything but null.
	 */
	set sink( node: Node | null ) {
		if ( null !== node ) {
			throw new Error(
				'Router must not have a sink; it routes by TO and drops what it cannot peel.'
			);
		}
	}

	/**
	 * The two registration channels the base constructor seeds, and the only
	 * names `register()` accepts here: TIMER for the hitchhiking pollers this
	 * node fires, and FIRE inherited from `TimerNode`'s declaration — the
	 * Router's `fireCb()` runs `notifyTimer()` in place of `fire()`, so
	 * nothing notifies FIRE here. A route miss publishes no state at all; the
	 * bounce back along FROM is what reports it.
	 *
	 * Nothing else is declared because the rest goes unread: the Router is
	 * placed by `mountExospine` and never listed in `includeNodes`, so
	 * a palette or `help` lookup never reaches this schema. PHP spells the
	 * same exclusion as a `Hidden` category.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return { registrations: [ 'FIRE', 'TIMER' ] };
	}
}
