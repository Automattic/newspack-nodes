import { markLocal, readyToMint } from './command-auth';
import { Core } from './core';
import { Node } from './node';
import type { NodeSchemaRecord } from './node';
import { replyAddress, replySubject } from './reply-subject';
import names from './reserved-node-names.json';
import {
	asString,
	newMessage,
	TYPE,
	FROM,
	VALUE,
	TM_COMMAND,
	TM_ERROR,
	TM_RESPONSE,
} from './message';

/** Seconds an unanswered ask stands before the next trigger asks again. */
const RETRY_AFTER_S = 15;

/**
 * Seconds an ask may stand at all, however it is configured.
 *
 * A write is never re-asked — an unanswered one may already have applied — but
 * it must not sit here for ever either: a consumer reads the outbox to know
 * what it is still waiting for, and an ask that is never answered leaves a
 * spinner turning and a button disabled for the life of the page.
 */
const ASK_EXPIRY_S = 120;

/**
 * One ask: what a trigger puts on the wire, and what a reply settles.
 */
export interface Ask {
	/**
	 * Argument tokens to send. Null marks the ask for removal at the end of
	 * this trigger.
	 */
	args: string[] | null;
	/** The subject it is about, ridden on FROM; null addresses the receiver. */
	path: string | null;
	/** Seconds when it went on the wire, 0 until then. */
	askedAt: number;
	/**
	 * Minted from `command_args`, so a re-ask reads the getter again instead
	 * of replaying it.
	 */
	live: boolean;
}

/**
 * Fetcher — turn ANY trigger message into ONE configured command send. The
 * dashboard composition primitive:
 * `Timer → Tee → Fetchers → <group>:shell/_http/<ci>`, where the Timer tick
 * hitchhikes every fetcher's command into one HTTP POST.
 *
 * args = `<receiver> <command> [<command_args>...]` (Tachikoma positional style):
 *  - receiver — the local node the server's reply routes back TO (stamped as FROM).
 *  - command  — the verb to send.
 *  - command_args — the remaining tokens, passed through as the command arguments.
 *
 * `command_args` may also be assigned a FUNCTION (a fire-time getter): when it is,
 * the trigger CALLS it to get the current args token array. This lets a poll
 * dashboard emit live arguments that track React UI state (filter / sort / page)
 * without re-wiring the graph — the getter reads the current state at fire time.
 * A `null` return means there is nothing to send THIS tick. Any other non-array
 * return coerces to []. A static token array is sent as it stands.
 *
 * A trigger mints ONE ask, and mints nothing while any ask still stands — so a
 * one-second refresh on a four-second command asks once and waits, instead of
 * queueing four identical commands the server is still working through. An ask
 * goes into the `outbox` when it is sent and leaves when its reply settles it
 * or it stands past `ASK_EXPIRY_S`; either way, leaving notifies `settled`.
 * `retry_after_s` is the fail-open valve: an answer that never came stops
 * holding the outbox open after that long. Zero disables it, which is what a
 * WRITE wants — an unanswered write may already have applied.
 *
 * `send()` is the other way in, for a caller with an answer to wait on: it parks
 * arguments the next trigger puts on the wire, so a mutation rides the same
 * batch as everything else instead of a POST apart from the tick's POST. It also
 * parks the SUBJECT the ask is about, which rides on FROM so the answer comes
 * back naming it — that is how ONE Fetcher serves many rows with nothing
 * correlated (ADR-7). `withdraw()` takes every ask back without sending a new one.
 *
 * `fill()` IGNORES a trigger's payload — every message that is not a REPLY is
 * just a trigger. The command is configured on the node, never read from the
 * message (a node that sends the command carried in its message is a Shell,
 * which is verboten). It emits ONE TM_COMMAND whose FROM = receiver, forwarded
 * through `sink` with TO stamped from `target` by the base `fill()`.
 */
export class FetcherNode extends Node {
	/**
	 * The local node the reply routes back to. It is stamped as the emitted
	 * command's FROM, and the server answers TO=FROM.
	 */
	declare receiver: string;

	/**
	 * The verb to send. NOT named `command`: that would shadow the inherited
	 * `Node#command()` minting helper away on this class alone.
	 */
	declare verb: string;

	/**
	 * The command's argument tokens, or the fire-time getter described in the
	 * class docblock. `''` is the unconfigured state.
	 */
	declare command_args: string | string[] | ( () => string[] | null );

	/**
	 * The asks on the wire, or waiting for the next trigger. A reply naming an
	 * ask's `path` takes it out, and so does the expiry. Read it to know what
	 * is outstanding — a table reads the paths to see which row waits.
	 */
	declare outbox: Ask[];

	/** Seconds before an unanswered ask is asked again. 0 never re-asks. */
	declare retry_after_s: number;

	/**
	 * Whether the asks still queued go on the wire when the node is removed or
	 * the page is left: what a WRITE declares, because its caller is gone by
	 * then and the change must still land. Off for a read, whatever its retry
	 * window, since nobody is left to read it.
	 */
	declare sends_on_removal: boolean;

	/**
	 * Predeclare the configured fields the `arguments` setter fills — where the
	 * server's reply routes back to, which verb to send and with which
	 * arguments — plus the outbox those asks stand in and the retry window that
	 * re-asks an unanswered one.
	 */
	constructor() {
		super();
		this.receiver = '';
		this.verb = '';
		this.command_args = '';
		this.outbox = [];
		this.retry_after_s = RETRY_AFTER_S;
		this.sends_on_removal = false;
	}

	/**
	 * Declared because the setter below would otherwise shadow the inherited
	 * getter away, leaving `arguments` unreadable on this class alone.
	 *
	 * @return The `<receiver> <command> [<command_args>...]` tokens.
	 */
	get arguments(): string[] {
		return super.arguments;
	}

	/**
	 * Split the token list into the three configured fields. An empty list
	 * assigns nothing, leaving whatever the node already holds.
	 *
	 * @param value `<receiver> <command> [<command_args>...]` tokens.
	 */
	set arguments( value: string[] ) {
		super.arguments = value;
		const tokens = Array.isArray( value ) ? value : [];
		if ( 0 === tokens.length ) {
			return;
		}
		const [ receiver, verb, ...rest ] = tokens;
		this.receiver = receiver;
		this.verb = verb ?? '';
		this.command_args = rest;
	}

	/**
	 * Settle a reply, or send what the trigger is due to send.
	 *
	 * A trigger's type, VALUE and addressing are ignored: it sends every ask
	 * that is due, retires the ones that have stood too long, and mints one
	 * more only when the outbox is empty. It sends nothing at all while the
	 * browser holds no signing session, and nothing new while the fire-time
	 * getter reports nothing to send.
	 *
	 * @param message A command REPLY, or any message at all as a trigger.
	 */
	fill( message ): void {
		const type = message[ TYPE ];
		if ( type & ( TM_RESPONSE | TM_ERROR ) ) {
			this._settle( message );
			return;
		}
		// @longform
		// BEFORE the getter: a one-shot's getter TAKES its arguments as it
		// reads them, so asking first would eat the command on a tick that
		// cannot send it — and nothing would ever send it again.
		if ( ! readyToMint() ) {
			return; // unauthenticated; re-auth is under way, next poll carries it
		}
		const now = Core.now();
		for ( const ask of this.outbox ) {
			if ( ! this._isDue( ask, now ) ) {
				continue;
			}
			// @longform A LIVE ask re-reads the getter rather than replaying:
			// its args were the state at mint time, and the reason it is being
			// asked again is that time has passed. Replaying asks yesterday's
			// question, and the stale answer renders into a view already
			// showing the new one as loading.
			if ( ask.live && ! this._refresh( ask ) ) {
				continue;
			}
			this._ask( ask, now );
		}
		// @longform A live ask whose getter went quiet has nothing left to ask
		// about, and one nothing ever answered stops being worth waiting for.
		for ( const ask of this.outbox ) {
			if ( 0 < ask.askedAt && now - ask.askedAt >= ASK_EXPIRY_S ) {
				ask.args = null;
			}
		}
		this.outbox = this.outbox.filter( ( ask ) => {
			if ( null !== ask.args ) {
				return true;
			}
			this.notify( 'settled', ask );
			return false;
		} );
		// An ask already stands: asking the same question again says nothing.
		if ( this.outbox.length ) {
			return;
		}
		// command_args: fire-time getter or static token array.
		const args =
			'function' === typeof this.command_args
				? this.command_args()
				: this.command_args;
		if ( null === args || undefined === args ) {
			return; // nothing pending; a one-shot between its sends
		}
		const ask = this.send( args );
		// Minted from the getter, so a re-ask reads it again.
		ask.live = true;
		this._ask( ask, now );
	}

	/**
	 * Re-read a live ask's arguments before asking again.
	 *
	 * @param ask The outbox entry, mutated with the current args.
	 * @return False when the getter has nothing to ask about now, in which case
	 *         the ask is marked for removal.
	 */
	_refresh( ask: Ask ): boolean {
		const args =
			'function' === typeof this.command_args
				? this.command_args()
				: this.command_args;
		if ( null === args || undefined === args ) {
			ask.args = null;
			return false;
		}
		ask.args = Array.isArray( args ) ? args : [];
		return true;
	}

	/**
	 * `send( args, path, true )`, then trigger it now.
	 *
	 * @param args The command's argument tokens.
	 * @param path The subject, as `send()` takes it.
	 * @return The ask just parked.
	 */
	askNow( args: unknown, path: string | null = null ): Ask {
		const ask = this.send( args, path, true );
		this.fill( newMessage() );
		return ask;
	}

	/**
	 * Park an ask for the next trigger to send.
	 *
	 * @param args      The command's argument tokens; a non-array sends none.
	 * @param path      The subject this ask is about: it rides on FROM as one
	 *                  escaped segment, so the reply arrives naming it. Null
	 *                  addresses the bare receiver.
	 * @param supersede Replace what is waiting instead of queueing behind it —
	 *                  nobody wants the older answer once a newer question has
	 *                  been asked.
	 * @return The ask just parked, so a caller sending it in the same breath
	 *         need not go looking for what it pushed.
	 */
	send( args: unknown, path: string | null = null, supersede = false ): Ask {
		const ask: Ask = {
			args: Array.isArray( args ) ? args : [],
			path: path || null,
			askedAt: 0,
			// Set by the mint path: a live ask re-reads `command_args`.
			live: false,
		};
		this.outbox = supersede ? [ ask ] : [ ...this.outbox, ask ];
		return ask;
	}

	/**
	 * Whether a reply answers a standing ask: its remaining TO and the
	 * arguments it echoes, as `asks()` reads them.
	 *
	 * @param reply The reply as it reached the receiver.
	 * @return True when it answers a standing ask.
	 */
	answers( reply ): boolean {
		return this.asks( replySubject( reply ), reply[ VALUE ]?.arguments );
	}

	/**
	 * Whether an ask with that path and exactly those tokens stands.
	 *
	 * @param path The subject, as `send()` was given it.
	 * @param args The argument tokens; anything else asks nothing.
	 * @return True while that ask stands.
	 */
	asks( path: string | null, args: unknown ): boolean {
		return Array.isArray( args ) && 0 <= this._indexOf( path, args );
	}

	/**
	 * Whether this ask goes on the wire now: never sent, or unanswered for
	 * longer than the window.
	 *
	 * @param ask One outbox entry.
	 * @param now Seconds, read once for the whole trigger.
	 * @return True when the trigger should send it.
	 */
	_isDue( ask: Ask, now: number ): boolean {
		if ( 0 === ask.askedAt ) {
			return true;
		}
		return (
			0 < this.retry_after_s && now - ask.askedAt >= this.retry_after_s
		);
	}

	/**
	 * Take the answered ask out of the outbox and notify `settled`.
	 *
	 * A transport refusal is not an answer: the batch never reached the command,
	 * so an ask that may be asked again is re-armed for the next trigger rather
	 * than left to wait out its window. One that may not — a write — settles,
	 * because the caller waiting on it needs the refusal.
	 *
	 * @param message The reply; its remaining TO names what it answers, with
	 *                the arguments it echoes when it echoes them.
	 */
	_settle( message ): void {
		// Terminal for this message (no sink): count the answer here.
		this.counter++;
		const at = this._indexOf(
			replySubject( message ),
			message[ VALUE ]?.arguments
		);
		if ( 0 > at ) {
			return;
		}
		if (
			true === message[ VALUE ]?.undelivered &&
			0 < this.retry_after_s
		) {
			this.outbox[ at ].askedAt = 0;
			return;
		}
		const [ ask ] = this.outbox.splice( at, 1 );
		this.notify( 'settled', ask );
	}

	/**
	 * @param path The subject an ask is about.
	 * @param args Its tokens, compared as strings; anything but an array matches
	 *             the first ask on the path.
	 * @return Its outbox position, or -1.
	 */
	_indexOf( path: string | null, args: unknown ): number {
		return this.outbox.findIndex(
			( ask ) =>
				ask.path === ( path || null ) &&
				( ! Array.isArray( args ) ||
					( ask.args?.length === args.length &&
						ask.args.every(
							( token, i ) =>
								asString( token ) === asString( args[ i ] )
						) ) )
		);
	}

	/**
	 * Send what a write still holds queued before the node goes, as `_http`
	 * posts what it still holds: a write made in the task that tears the graph
	 * down — an undo window flushed by a tab switch — otherwise dies with the
	 * outbox. Only a node declaring `sends_on_removal` sends.
	 */
	removeNode(): void {
		this.sendQueued();
		super.removeNode();
	}

	/**
	 * Put every queued ask on the wire now, through the configured target,
	 * minting nothing new, when the node declares `sends_on_removal`. With no
	 * signing session nothing can go, and the line it logs says how much was
	 * lost, as `_http` audits what its removal drops.
	 */
	sendQueued(): void {
		if ( ! this.sends_on_removal ) {
			return;
		}
		const queued = this.outbox.filter( ( ask ) => 0 === ask.askedAt );
		if ( 0 === queued.length ) {
			return;
		}
		if ( ! readyToMint() ) {
			Core.printLessOften(
				`WARNING: ${ this.name }: queued ${ this.verb } commands not sent, no command session`,
				` - ${ queued.length } unsent`
			);
			return;
		}
		const now = Core.now();
		for ( const ask of queued ) {
			this._ask( ask, now );
		}
	}

	/**
	 * Put one ask on the wire, addressed so its reply comes back naming it, and
	 * stamp when it went — the stamp is part of the send, so every ask a
	 * caller puts on the wire starts its window. `markLocal()` taints the
	 * message LOCAL and signs it here, because the node that MINTS a command is
	 * what signs it (ADR-15).
	 *
	 * @param ask The outbox entry to send.
	 * @param now Seconds, read once for the whole trigger.
	 */
	_ask( ask: Ask, now: number ): void {
		ask.askedAt = now;
		// @longform The reply routes back along FROM, and the Router peels it
		// one segment at a time — so a subject appended here arrives at the
		// receiver AS the remaining TO. That is how ONE node answers about
		// many subjects with no table: `vault:test:in/tw0` lands on
		// `vault:test:in` reading TO `tw0`, and the Tee onward to the view
		// carries the rest of the path with it.
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = replyAddress( this.receiver, ask.path );
		m[ VALUE ] = { name: this.verb, arguments: ask.args };
		markLocal( m );
		super.fill( m );
	}

	/**
	 * Withdraw every standing ask and send nothing: how a view stops wanting an
	 * answer without asking anew, as `send( …, true )` drops what it replaces.
	 * A request already on the wire still completes, but its answer finds no
	 * ask standing, so it settles nothing and the slice's gate drops it. Each
	 * ask leaving notifies `settled`, as an answered one does.
	 */
	withdraw(): void {
		const withdrawn = this.outbox;
		this.outbox = [];
		for ( const ask of withdrawn ) {
			this.notify( 'settled', ask );
		}
	}

	/**
	 * Console-palette entry. The trailing `command_args` are variadic, read by
	 * the `arguments` setter, and may instead be assigned programmatically as
	 * a fire-time getter.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Control',
			description:
				'Turns any trigger into one configured command send (FROM=receiver, TO from target).',
			arguments: [
				{ name: 'receiver', type: 'string', required: true },
				{ name: 'command', type: 'string', required: true },
				{ name: 'command_args', type: 'string', variadic: true },
			],
			commands: [],
		};
	}
}

/**
 * Whether a node is a Fetcher, by the method: each bundle inlines its own
 * FetcherNode class, so `instanceof` misses another bundle's.
 *
 * @param node A node looked up by name, or null.
 * @return True when it answers `answers()`.
 */
export function isFetcherNode( node: Node | null ): node is FetcherNode {
	return null !== node && 'answers' in node;
}

/**
 * Send every write's queued asks and post them in this task, for a page being
 * left: no node is removed then, a hidden tab's Timer may be stopped, and
 * neither the tick a send asks for nor `_http`'s next-task flush may come. Each
 * Fetcher declaring `sends_on_removal` sends through `sendQueued()`, then
 * `_http` posts the batch at once. Call it after the sends that queue them.
 */
export function sendQueuedWrites(): void {
	for ( const node of Core.nodes.values() ) {
		// By the declared field: each bundle inlines its own FetcherNode class.
		if ( true === node.sends_on_removal ) {
			node.sendQueued();
		}
	}
	Core.node( names.HTTP )?.flush();
}
