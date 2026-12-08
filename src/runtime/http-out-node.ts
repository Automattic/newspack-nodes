/**
 * HttpOut — the outbound `/command` POST boundary on the browser side.
 * `mountExospine` mounts one per graph as `_http`, and every sender — a
 * RemoteLink or RemoteIpc, the Router's own tick, the console spine — fills it
 * with a single positional Message whose TO is already routed. `fill()` holds
 * the Message, and one `flush()` POSTs everything held as ONE request: the
 * Router's at the end of a tick, or this node's own on the next task, so a
 * tick's emissions and whatever the same task sent outside one, such as a
 * view's `askNow()` on mount, leave together.
 *
 * On the way out it inspects nothing: every message goes as handed. The
 * worker-attach `connect_worker_input` bundling lives in RemoteIpc, which
 * decides what to send and asks `onceInBatch()` whether the open batch
 * already carries it.
 *
 * Intake: a synchronous reply to a request-scope-interpreted command comes back
 * as a packed Message in the POST body. It goes into `this.sink`, which routes
 * it by the TO the server echoed off our FROM — the addressing IS the
 * correlation, so nothing here keys replies to asks (ADR-7). A command routed
 * onward earns a bare 202 (null response) with nothing to intake; its reply
 * arrives over the SSE stream.
 */

import { Node } from './node';
import type { NodeSchemaRecord } from './node';
import {
	newMessage,
	pack,
	payloadOf,
	TYPE,
	FROM,
	TO,
	VALUE,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
} from './message';
import type { Message } from './message';
import { byteLength, IoTelemetry } from './io-telemetry';
import { defaultTransport } from './command-transport';
import type { CommandTransport } from './command-transport';
import { attemptEach, messageOf, raise } from './failures';
import names from './reserved-node-names.json';
import { isRecord } from './guards';

/**
 * The TM_ERROR an undelivered command earns, addressed back to its minter.
 *
 * `undelivered` marks the refusal as ours rather than the server's answer, so a
 * retried read asks again instead of treating it as the answer.
 *
 * @param sent   The command Message that failed to POST.
 * @param reason Human-readable failure text.
 * @return A positional reply Message.
 */
function failureReply( sent: Message, reason: string ): Message {
	const reply = newMessage();
	reply[ TYPE ] = TM_COMMAND | TM_ERROR;
	reply[ TO ] = sent[ FROM ];
	const value = sent[ VALUE ];
	const asked = isRecord( value ) ? value : null;
	reply[ VALUE ] = {
		name: asked?.name,
		// A refusal is a reply, and a reply says which ask it answers.
		arguments: asked?.arguments ?? [],
		payload: `Command not delivered: ${ reason }`,
		undelivered: true,
	};
	return reply;
}

/**
 * The channel `postTask()` posts on, opened on its first call.
 */
let channel: MessageChannel | null = null;

/**
 * What `postTask()` has posted and not yet run, in posting order.
 */
const posted: Array< () => void > = [];

/**
 * Run `callback` on a task of its own, after every microtask of this one.
 *
 * A channel message rather than a 0ms timeout, because a hidden tab runs
 * timeouts at most once a second, and Chrome, once the tab has been hidden
 * five minutes, runs one set from a chain of timers at most once a minute; a
 * held send must not wait that out. React's scheduler posts its work the same
 * way.
 *
 * @param callback Runs once, on the next task.
 */
function postTask( callback: () => void ): void {
	if ( null === channel ) {
		channel = new MessageChannel();
		channel.port1.onmessage = () => {
			const next = posted.shift();
			if ( undefined === next ) {
				throw new Error( 'http-out-node: posted task missing' );
			}
			next();
		};
	}
	posted.push( callback );
	channel.port2.postMessage( null );
}

/**
 * One log line for a TM_ERROR reply: `<who failed>: <what was asked>: <why>`.
 *
 * The node named is the FROM, stamped — the TO is whoever ASKED, which is our
 * own `_output` on every one of these. The command rides along because these
 * land in a shared list where a bare diagnosis has no question above it, and
 * the diagnosis is quoted as the remote wrote it: an `ERROR:` of ours in front
 * would announce someone else's error as our own, and the row carries a level.
 *
 * A reply is remote wire data, so both reads of the envelope are defensive. A
 * VALUE that only LOOKS enveloped falls back to the whole object rather than
 * losing the diagnosis, and a non-list `arguments` is skipped rather than
 * spread — a throw in this loop would reject the POST promise, and the catch
 * answers a SUCCESSFUL batch with "not delivered" while dropping real replies.
 *
 * @param message Positional Message of the failing reply.
 * @return A single line, no trailing newline.
 */
function errorEntry( message: Message ): string {
	const value = message[ VALUE ];
	const cause = payloadOf( value, value );
	const asked =
		Array.isArray( value ) || ! isRecord( value )
			? ''
			: [
					value.name,
					...( Array.isArray( value.arguments )
						? value.arguments
						: [] ),
			  ]
					.filter( ( part ) => part )
					.join( ' ' );
	return [
		message[ FROM ] || '/command',
		asked,
		'string' === typeof cause ? cause : JSON.stringify( cause ),
	]
		.filter( ( part ) => part )
		.join( ': ' )
		.replace( /\s+$/, '' );
}

/**
 * The `_http` node — POSTs what it is filled with, one batch per task, and
 * routes what comes back.
 * See the module docblock above for the lock/flush batching and the intake
 * rules.
 */
export class HttpOutNode extends Node {
	/** One path: unaddressed replies all go to the same node. */
	declare target: string;

	declare client: CommandTransport | null;

	declare locked: boolean;

	declare buffer: Message[];

	declare flushQueued: boolean;

	declare claimed: Set< string >;

	/**
	 * Tachikoma-parity: no-arg ctor. The `client` — a `CommandTransport`, which
	 * is anything carrying `postBatch` — is a programmatic dependency callers
	 * assign as a public property after construction:
	 * `const h = new HttpOutNode(); h.client = client;`
	 */
	constructor() {
		super();
		// Unset is fine: _post() defaults to the localized transport.
		this.client = null;
		// fill() buffers; flush() drains it as ONE postBatch.
		this.locked = false;
		this.buffer = [];
		// A flush of what fill() held unlocked is posted for the next task.
		this.flushQueued = false;
		// Keys claimed in the open batch. Owned here: it dies with the batch.
		this.claimed = new Set();
	}

	/**
	 * Hold the routed Message for the batch: the open one while locked, else
	 * a flush on the next task, which a tick in this task makes sooner, so
	 * every send of one task leaves in one POST. Any synchronous reply is fed
	 * back into the sink.
	 *
	 * An error crosses the wire like anything else, a Router bounce included:
	 * a remote sender learns its message never routed only by receiving one.
	 * The loop this once guarded against is closed where the bounce is born —
	 * `RouterNode.fill()` returns on a message that is already an error rather
	 * than minting a second one, so the far side answers a bounce with nothing.
	 *
	 * @param message Positional Message; TO already routed.
	 */
	fill( message: Message ): void {
		this.counter++;
		this.buffer.push( message );
		if ( ! this.locked && ! this.flushQueued ) {
			this.flushQueued = true;
			postTask( () => this.flushQueued && this.flush() );
		}
	}

	/**
	 * POST anything still held before the node goes, so a send made in the
	 * task that tears it down is not lost. A send that flush provokes, such
	 * as a minter re-asking on its refusal, has no graph left to answer it,
	 * so it is dropped rather than posted from a detached node.
	 */
	removeNode(): void {
		this.flush();
		super.removeNode();
		this.stopTimer();
		this.buffer.forEach( ( m ) => this.dropMessage( m, 'node removed' ) );
		this.buffer = [];
	}

	/**
	 * Release the lock and POST everything buffered as ONE batch. A tick that
	 * buffered nothing costs no request.
	 */
	flush(): void {
		this.locked = false;
		this.flushQueued = false;
		// The batch is over, so what it carried is over with it.
		this.claimed.clear();
		if ( 0 === this.buffer.length ) {
			return;
		}
		const batch = this.buffer;
		this.buffer = [];
		this._post( batch );
	}

	/**
	 * POST the entries as one batch and route what comes back.
	 *
	 * A synchronous reply is fed into the sink, which routes it by TO. A POST
	 * that never landed answers each entry with a TM_ERROR to its minter,
	 * since silence is indistinguishable from a 202 routed onward, and so does
	 * one that will not pack, which leaves the rest to go. A receiver that
	 * throws does not fail the POST: every reply is still delivered, and what
	 * the packing and the receivers threw rejects the returned promise after
	 * the last.
	 *
	 * @param entries Positional command Messages, TO routed.
	 * @return Settles once every reply is delivered.
	 */
	_post( entries: Message[] ): Promise< void > {
		// Palette drop with no client: default to the localized transport.
		if ( ! this.client ) {
			this.client = defaultTransport();
		}
		const client = this.client;
		// Pack ONCE: byte tally AND the POST body; postBatch reuses them.
		const sendable: Message[] = [];
		const packed: string[] = [];
		const unpacked = attemptEach( entries, ( m ) => {
			try {
				packed.push( pack( m ) );
				sendable.push( m );
			} catch ( e ) {
				raise( [ e, ...this.answerUndelivered( [ m ], e ) ] );
			}
		} );
		// Write boundary: tally the packed wire size of what we POST.
		for ( const line of packed ) {
			const size = byteLength( line );
			this.bytesWritten += size;
			this.largestMsgSent = Math.max( this.largestMsgSent, size );
		}
		if ( 0 === sendable.length ) {
			return Promise.resolve().then( () => raise( unpacked ) );
		}
		return new Promise< Message[] | null >( ( resolve ) =>
			resolve( client.postBatch( sendable, packed ) )
		).then(
			( messages: Message[] | null ) => {
				// Torn down mid-flight: nothing left to route to.
				if ( '' === this.name ) {
					raise( unpacked );
					return;
				}
				// A bare 202 resolves null: routed onward, nothing to route.
				raise( [
					...unpacked,
					...attemptEach( messages ?? [], ( message ) => {
						// Read boundary: tally the wire size of each reply.
						this.bytesRead += byteLength( pack( message ) );
						this.counter++;
						if ( ! this.acceptInbound( message ) ) {
							return;
						}
						this.tallyError( message );
						this.sink?.fill( message );
					} ),
				] );
			},
			( err ) => {
				// Surface /command failures, rate-limited to avoid flood.
				this.printLessOften(
					`ERROR: HttpOut POST failed: ${ err?.message ?? err }`
				);
				raise( [
					...unpacked,
					...this.answerUndelivered( sendable, err ),
				] );
			}
		);
	}

	/**
	 * Answer each command that never reached the server with a TM_ERROR to
	 * its minter. A command that never landed answers nothing, which reads
	 * exactly like a 202 routed onward, so a node awaiting its reply would
	 * sit out its whole deadline for a failure already known here.
	 *
	 * @param sent The commands, those with no FROM skipped.
	 * @param err  Why they never landed.
	 * @return What the receivers threw.
	 */
	answerUndelivered( sent: Message[], err: unknown ): unknown[] {
		return attemptEach(
			sent.filter( ( m ) => m[ FROM ] ),
			( m ) => this.sink?.fill( failureReply( m, messageOf( err ) ) )
		);
	}

	/**
	 * Cancel the flush posted for the next task. `Core.reset()` calls this on
	 * every node, so a send held in one test cannot post in the next.
	 */
	stopTimer(): void {
		this.flushQueued = false;
	}

	/**
	 * Put one failing reply on the ERRORS tile, with a line to read beside it.
	 *
	 * Here rather than in the transport for two reasons the transport cannot
	 * supply: the FROM has been stamped by the time this runs, and a refusal
	 * the transport FABRICATED is marked `undelivered` — that one is the POST
	 * failing, which the transport's own `post()` already reports once,
	 * rate-limited, instead of once per command in the batch.
	 *
	 * The heartbeat judges its own replies and logs the ones that matter, so
	 * those reach the tile through stderr like any other logged line. Counting
	 * them here as well would put the expected `slot_released` race — one per
	 * reconnect, forever — on the tile, and textlessly.
	 *
	 * @param message An accepted, stamped reply.
	 */
	tallyError( message: Message ): void {
		const value = message[ VALUE ];
		if (
			! ( message[ TYPE ] & TM_ERROR ) ||
			names.HEARTBEAT === message[ TO ] ||
			( isRecord( value ) && true === value.undelivered )
		) {
			return;
		}
		IoTelemetry.recordError( 1, errorEntry( message ) );
	}

	/**
	 * Wire-inbound discipline, following Tachikoma Socket.pm:852-862.
	 *
	 * A reply — TM_RESPONSE or TM_ERROR — self-routes by the TO the remote echoed
	 * off our own FROM breadcrumb. Anything else on the reply leg is the remote
	 * addressing OUR graph, and `target` decides what that means: unaddressed
	 * output (a `log` broadcast, say) belongs to the target, while an addressed
	 * non-reply arriving while a target is set is the remote picking its own
	 * destination inside us — refused, unless it names the target itself, as a
	 * bare reply to a REPL's asker does: `read_block`'s TM_INFO and TM_BATCH,
	 * or a Table's values. Socket.pm drops even that one, and
	 * docs/tachikoma-lineage.md argues the difference. With no target neither
	 * arm engages.
	 *
	 * Everything arriving takes our name on its FROM first, so what comes in
	 * carries a path back out through us. Inbound only — a command going out
	 * has not been anywhere yet, and stamping it would tell the server our name
	 * is part of its own address. Through `stampMessage`, like every transport
	 * that stamps: RemoteLink is the sibling, and its two guards are the point.
	 *
	 * PHP's `HTTP_Out_Node` additionally bounds every addressed message by a
	 * declared `allow_replies_to` list, and this side deliberately has no
	 * counterpart. There the remote is a SPOKE, which names nodes in a graph it
	 * does not own; here the remote is the server this session is logged into,
	 * and the addresses coming back are the breadcrumbs this backbone minted —
	 * `_output/<id>`, `_completion`, `_metadata`, `_dmesg`. A fail-closed list
	 * over names the browser chose itself would gate the console against its own
	 * replies, so the gate belongs on the side that did not mint them.
	 *
	 * @param message A positional Message, mutated in place.
	 * @return True if the message may be forwarded to the sink.
	 */
	acceptInbound( message: Message ): boolean {
		// Socket.pm:853, through the guarded method; see the docblock.
		if ( ! this.stampMessage( message, this.name ) ) {
			return false;
		}
		// An error is a reply too — but only when directed (see the docblock).
		if ( message[ TO ] && message[ TYPE ] & ( TM_RESPONSE | TM_ERROR ) ) {
			return true;
		}
		if ( ! this.target ) {
			return true;
		}
		if ( message[ TO ] && message[ TO ] !== this.target ) {
			this.dropMessage(
				message,
				`message addressed while target is set to ${ this.target }`
			);
			return false;
		}
		message[ TO ] = this.target;
		return true;
	}

	/**
	 * Hold every subsequent `fill()` for `flush()` alone, so one drain tick's
	 * emissions ride out in a single request without the next task's flush
	 * cutting the batch in two.
	 */
	lock(): void {
		this.locked = true;
	}

	/**
	 * Whether `key` still needs sending in the batch being built.
	 *
	 * A sender with a message that serves the WHOLE POST rather than its own
	 * send — a worker mount, say — asks this instead of sending it every time.
	 * The claim lives here because the batch does: `flush()` clears it, so it
	 * cannot outlive, or disagree with, the POST it describes.
	 *
	 * Test and claim are separate on purpose. Minting can fail between them,
	 * and a claim taken for a message that never reached the buffer would let
	 * the next sender skip a mount that never went out.
	 *
	 * @param key Sender's name for the thing being claimed.
	 * @return True when nobody has sent it in this batch yet.
	 */
	onceInBatch( key: string ): boolean {
		return ! this.claimed.has( key );
	}

	/**
	 * Record that `key` is now IN the batch — call it after the `fill()`.
	 *
	 * @param key The key `onceInBatch()` was asked about.
	 */
	claimInBatch( key: string ): void {
		this.claimed.add( key );
	}

	/**
	 * Console-palette entry. Programmatic-deps node: the client is assigned
	 * after construction, so there is no positional config to round-trip.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'I/O',
			description: 'Browser → /command HTTP boundary (the `_http` node).',
			// The wire-inbound clause re-homes unaddressed output onto it.
			has_target: true,
			arguments: [],
			commands: [],
		};
	}
}
