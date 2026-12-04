/**
 * RemoteIpcNode — the per-worker interactive command channel (Remote_IPC), as
 * distinct from Remote_Source (durable aggregation, e.g. pulling `firehose.p0`).
 * The console mounts one per active worker under `{topology}.p{N}`; a palette
 * node may use a different local name, while its required `reader` argument
 * remains the remote worker address. `cd /{local-name}` routes commands to it.
 *
 * It EXTENDS RemoteLink — composing the same `<name>:sse-in` child over the
 * shared `_http` + `_heartbeat` backbone, and the same connected→slot bridge —
 * and adds the two halves of the worker-attach send path:
 *  - The outgoing reply-FROM wrap: a message sent by a reply node
 *    (`_output`/`_metadata`/…) gets FROM rewritten to the reply address
 *    `_sse:{session}/{node}`, naming this page's command session, so the
 *    server's HTTP_Filter passes its ASYNC reply to this session's stream —
 *    whichever connection that stream is on when the reply lands. The `_sse`
 *    head is the server's wire contract, spelled the same in PHP, not this
 *    node's name.
 *  - The `connect_worker_input` bundling: each send rides a leading
 *    `connect_worker_input {reader}` so the stateless request-scope graph mounts
 *    the worker's input Partition before the command routes to it.
 *
 * It declares no sources, so every record keeps the TO the worker addressed
 * it to.
 *
 * Single live connection: a send boots this link's SseIn, closing whichever
 * RemoteIpc held it (the same swap the console does when the cwd changes worker).
 * SSE slots are a finite host-wide pool, and only the attached worker's stream is
 * read. PHP has no Remote_Ipc and steals nothing: each Remote_Source patrons its
 * own HTTP_Out, so several links connect at once.
 *
 * Both messages route through the process-wide `_http` singleton, which holds
 * every send of one task for ONE POST, so the per-request mount and the command
 * land in the same server process. The mount serves that whole POST rather than this send, so `_http` —
 * which owns the POST — is asked whether it has already been sent.
 */

import { Core } from './core';
import { Node } from './node';
import type { NodeSchemaRecord } from './node';
import { RemoteLinkNode } from './remote-link-node';
import { isHttpOutNode } from './node-kinds';
import { sessionHandle } from './command-auth';
import { FROM, TO, TYPE, TM_RESPONSE, TM_ERROR } from './message';
import type { Message } from './message';
import names from './reserved-node-names.json';

/**
 * One worker's attached command channel. The console mounts it under the
 * worker's address, `cd /{local-name}` routes commands through it, and the
 * required `reader` argument names the remote worker each command rides to. See
 * the file header for the send path and the single-live-connection rule.
 */
export class RemoteIpcNode extends RemoteLinkNode {
	/**
	 * The RemoteIpc holding the live SseIn — one per session, and a send on any
	 * other RemoteIpc takes it. Null while there is no open stream.
	 */
	static active: RemoteIpcNode | null = null;

	declare reader: string;

	/**
	 * Start unconfigured — `reader` arrives with `arguments`.
	 */
	constructor() {
		super();
		this.reader = '';
	}

	/**
	 * The node's argument tokens — `[ reader ]`, the remote worker address.
	 *
	 * @return Last-set argument tokens.
	 */
	get arguments(): string[] {
		return super.arguments;
	}

	/**
	 * Clear the resolved reader before RemoteLink re-parses the tokens, so a
	 * re-assignment that omits the address leaves this node unconfigured — and
	 * loudly unusable — rather than still pointed at the previous worker.
	 *
	 * @param value Positional argument tokens: `[ reader ]`.
	 */
	set arguments( value: string[] ) {
		this.reader = '';
		super.arguments = value;
	}

	/**
	 * Send path: a command routed in via TO={local-name} (the Router peeled this
	 * node's name). Boot/steal the live connection, then route the bundled
	 * `[connect_worker_input, command]` pair through the shared `_http` as one
	 * POST. The mount rides once per batch, not once per send — `_http` owns
	 * that claim, so it cannot outlive the batch it describes.
	 *
	 * A reply with no remainder answers the mount this node minted — the
	 * server refusing it, or the worker's wake — and `_http` has already put
	 * an error on the ERRORS tile, so it ends here rather than riding back out.
	 *
	 * @param message Positional Message; TO is the remainder past this node's name.
	 */
	fill( message: Message ): void {
		this.counter++;
		if (
			'' === message[ TO ] &&
			message[ TYPE ] & ( TM_RESPONSE | TM_ERROR )
		) {
			return;
		}
		const reader = this.reader;
		this.connect();

		const remainder = message[ TO ];
		const command: Message = [ ...message ];
		if ( '' !== command[ FROM ] ) {
			const session = sessionHandle();
			if ( null === session ) {
				this.dropMessage(
					message,
					'no command session to address its reply'
				);
				return;
			}
			command[
				FROM
			] = `${ names.SSE }:${ session }/${ command[ FROM ] }`;
		}
		command[ TO ] =
			'' === remainder ? reader : `${ reader }/${ remainder }`;

		// _http holds both in the one POST every send of this task joins.
		const h = Core.nodeOf( names.HTTP, isHttpOutNode );
		if ( ! h ) {
			// Mid-rebuild a reply is undeliverable, but silence reads as a 202.
			this.dropMessage( message, 'no sink' );
			return;
		}

		// Idempotent and serves the whole POST, so it rides once per batch.
		const mount = `mount:${ reader }`;
		if ( h.onceInBatch( mount ) ) {
			// Our own mint beside the Shell's; TO after — it isn't signed.
			const connect = this.command( 'connect_worker_input', [ reader ] );
			if ( null === connect ) {
				return; // unauthenticated; re-auth is under way
			}
			connect[ TO ] = 'topologies';
			h.fill( connect );
			h.claimInBatch( mount );
		}

		h.fill( command );
	}

	/**
	 * Make this link's SseIn the live stream, closing whichever RemoteIpc held
	 * it. One stream per session — the console performs this same swap when the
	 * cwd moves to another worker.
	 *
	 * A fresh attach tail-seeks, forgetting what an earlier attach read: an
	 * attached command channel carries replies to commands this session is
	 * about to send, so there is no earlier position worth starting from.
	 * Every reopen after that resumes where the stream read — the SseIn's own
	 * reconnects, and the session change below.
	 *
	 * A live stream presenting some other session than the one that now signs
	 * is reopened under it, resuming where it read: the server passes a stream
	 * only its own session's replies, and the replies to what is sent next
	 * will name the new one.
	 */
	connect(): void {
		this._assertConfigured();
		const current = RemoteIpcNode.active;
		if ( current === this && this.sseIn?.isOpenOrReopening() ) {
			const session = sessionHandle();
			if ( session && session !== this.sseIn.presentedSession ) {
				this.sseIn.start();
			}
			return;
		}
		if ( current && current !== this ) {
			current.close();
		}
		this.sseIn?.reseek( this.sseIn.subscribe, null );
		super.connect();
		RemoteIpcNode.active = this;
	}

	/**
	 * Refuse to touch the wire without a remote worker address. RemoteLink calls
	 * this before building children or opening the stream, so an unconfigured
	 * RemoteIpc throws on its first connect or send rather than posting commands
	 * into an empty address.
	 *
	 * @throws {Error} When the `reader` is not configured.
	 */
	_assertConfigured(): void {
		if ( '' === this.reader ) {
			throw new Error( 'RemoteIpc requires a remote worker reader' );
		}
	}

	/**
	 * Close the composed stream and release this session's live-connection
	 * claim, so the slot stays free until another link connects.
	 */
	close(): void {
		super.close();
		if ( RemoteIpcNode.active === this ) {
			RemoteIpcNode.active = null;
		}
	}

	/**
	 * Console teardown: tear down THIS link's own `:sse-in` and unregister the
	 * RemoteIpc, but leave the SHARED `_http`/`_heartbeat` for the graph to tear
	 * down. Clear the shared slot only when this link held the live stream, so
	 * removing a cd'd-away link cannot drop the live worker's keepalive.
	 */
	removeNode(): void {
		// removeNode, not close: the named child must leave the table too.
		this.sseIn?.removeNode();
		if ( RemoteIpcNode.active === this ) {
			this.heartbeat?.clearSlot( this );
			RemoteIpcNode.active = null;
		}
		this.onClose?.();
		this.sseIn = null;
		this.heartbeat = null;
		// Skip RemoteLink.removeNode (tears down children); just unregister.
		Node.prototype.removeNode.call( this );
	}

	/**
	 * Console-palette entry. Its one required argument is the remote worker
	 * address; commands arrive by TO routing rather than through a wired
	 * upstream edge, so the palette offers no fill input.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'I/O',
			description:
				'Per-worker interactive command channel (Remote_IPC): cd onto it and commands ride to the remote worker.',
			accepts_fill: false,
			has_target: true,
			arguments: [
				{
					name: 'reader',
					type: 'string',
					required: true,
					description: 'Remote worker reader, e.g. combined.p7.',
				},
			],
			commands: [],
		};
	}
}
