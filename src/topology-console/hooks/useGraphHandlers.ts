import { markLocal } from '../../runtime/command-auth';
import { useMemo } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import {
	newMessage,
	TYPE,
	TO,
	VALUE,
	TM_EOF,
	TM_COMMAND,
	TM_ERROR,
	TM_REQUEST,
	TM_RESPONSE,
	TM_NOREPLY,
	TM_STRUCT,
} from '../../runtime/message';
import type { Message } from '../../runtime/message';
import { messageOf } from '../../runtime/failures';
import { formatMessageEnvelope } from '../../runtime/dumper-node';
import { sseRefusal } from '../core/outgoingGate';
import { generateNodeName } from '../utils/consoleGraph';
import { quoteToken, scanTokens } from '../../runtime/shell-node';
import names from '../../runtime/reserved-node-names.json';
import { Core } from '../../runtime/core';
import { isDumperNode, isMetadataNode } from '../../runtime/node-kinds';
import { canonicalReverseCwd } from '../../runtime/metadata-node';
import type { MetadataGraphNode } from '../../runtime/metadata-node';
import { SIDECAR_POLLER } from './useSidecarRows';
import type { TranscriptEntry } from '../../runtime/dumper-node';
import type { ShellNode } from '../../runtime/shell-node';
import type { CanvasGraph } from '../utils/consoleGraph';
import type { ArgumentSpec } from '../../runtime/node';
import type { ClassEntry } from './useCatalogs';
import { isRecord } from '../../runtime/guards';

/** The catalog a caller passing none gets: one array, so the memo holds. */
const NO_CLASSES: readonly ClassEntry[] = [];

/** The default SSE predicate, admitting every TO, as the overlay needs. */
const ADMIT_ALL = () => true;

/**
 * The refusal when there is no connected gate to carry a send.
 *
 * @return The refusal, translated when called.
 */
const noSession = () =>
	__( 'No console session yet; retry once connected.', 'newspack-nodes' );

/**
 * Whether an Inspector action belongs to a UI button rather than the REPL: an
 * invoke naming its own `replyTo`. Its traffic shows only under `debug_ui`, so
 * the REPL stays as it is for it.
 *
 * @param action  The Inspector action.
 * @param payload Its payload; an invoke's carries `replyTo`.
 * @return True for a UI-bound invoke.
 */
function isUiBound( action: string, payload: unknown ) {
	return 'invoke' === action && isRecord( payload ) && !! payload.replyTo;
}

/** An `invoke` action's payload: the command, its form, and its reply node. */
interface InvokePayload {
	/** The verb. */
	verb: string;
	/** `request` sends a TM_REQUEST; anything else a TM_COMMAND. */
	kind?: string;
	/** The verb's argument tokens. */
	args?: string[];
	/** A structured request's map. */
	struct?: unknown;
	/** The caller's own reply node; absent is REPL-bound. */
	replyTo?: string;
}

/**
 * Whether an action's payload is an invoke payload: a record naming its verb.
 *
 * @param payload The action's payload.
 * @return True for an invoke payload.
 */
function isInvokePayload( payload: unknown ): payload is InvokePayload {
	return isRecord( payload ) && 'string' === typeof payload.verb;
}

/** A JSON value, as `JSON.parse` answers one. */
type Json =
	| null
	| boolean
	| number
	| string
	| Json[]
	| { [ key: string ]: Json };

/**
 * A composed message's VALUE: the command a TM_COMMAND carries, or the JSON a
 * TM_STRUCT carries, or the text every other type sends.
 */
type ComposedValue =
	| { name: string; arguments: string[]; payload?: string }
	| Json;

/**
 * Runs one Inspector command. `payload` is the command's argument — a phrase for
 * `send`, a level for `trace`, and the `{ verb, kind, args, struct, replyTo }`
 * record for `invoke`, `args` its tokens and `struct` a structured request's
 * map. `nodeId` is null for `command` alone, a raw line naming no node.
 */
export type InspectorAction = (
	action: string,
	nodeId: string | null,
	payload?: string | number | object
) => void;

/**
 * The Compose modal's form, every text field as typed. A blank FROM, ID, KEY or
 * Timestamp keeps what the mint stamps; `value` feeds every type but TM_COMMAND
 * and TM_EOF, and `name`, `arguments` and `payload` feed TM_COMMAND alone.
 */
export interface ComposeForm {
	/** The TM_* type chosen. */
	type: number;
	/** ORs TM_RESPONSE onto TYPE. */
	response: boolean;
	/** ORs TM_ERROR onto TYPE. */
	error: boolean;
	/** ORs TM_NOREPLY onto TYPE. */
	noreply: boolean;
	/** FROM; blank is this session's reply path. */
	from: string;
	/** TO, relative to the Shell's cwd. */
	to: string;
	/** ID. */
	id: string;
	/** KEY. */
	key: string;
	/** TIMESTAMP in Unix seconds. */
	timestamp: string;
	/** VALUE; JSON for TM_STRUCT. */
	value: string;
	/** The command's verb. */
	name: string;
	/** The command's arguments, split by the prompt's tokenizer (quotes group; no $interpolation or # comments). */
	arguments: string;
	/** The command's payload; blank leaves it out. */
	payload: string;
}

/** The NewNodeModal payload a palette drop stages. */
export interface DropStage {
	/** Dropped class, as the palette names it. */
	shellName: string;
	/** Name the modal offers, free of collisions. */
	defaultName: string;
	/** The class's argument schema; empty when it takes none. */
	argSchema: ArgumentSpec[];
	/** Drop site, already projected into SVG space. */
	x: number;
	/** Drop site, already projected into SVG space. */
	y: number;
}

/** The gesture handlers, each one dispatch away from the graph it mutates. */
export interface GraphHandlers {
	/** Draw an edge, then patch the FROM node's target. */
	onConnect: ( from: string, to: string ) => void;
	/** Erase an edge, then drop `to` from the FROM node's target. */
	onRemoveEdge: ( from: string, to: string ) => void;
	/** Remove a node and take it off the canvas. */
	onRemoveNode: ( id: string ) => void;
	/** Stage a palette drop for NewNodeModal. */
	onDropNode: ( drop: { shellName: string; x: number; y: number } ) => void;
	/** Run one Inspector command against a node. */
	onInspectorAction: InspectorAction;
	/** Mint and send the Compose modal's message; the refusal, or null once sent. */
	onCompose: ( form: ComposeForm ) => string | null;
}

/**
 * The reply path an invoke stamps as FROM.
 *
 * @param replyTo The caller's reply node; `_ui` alone for none.
 * @return `_output` for a REPL-bound invoke, else a path via `_ui`.
 */
function uiReplyPath( replyTo?: string ) {
	if ( ! replyTo ) {
		return names.OUTPUT;
	}
	return names.UI === replyTo ? names.UI : `${ names.UI }/${ replyTo }`;
}

/**
 * A copy of a signed message for the transcript: the signer's `auth` block
 * comes off VALUE, so a nonce, sig or handle never reaches a transcript the
 * overlay persists, while TIMESTAMP stays the one the wire carries.
 *
 * @param message A signed positional message.
 * @return The copy, without `VALUE.auth`.
 */
function unsigned( message: Message ): Message {
	const shown: Message = [ ...message ];
	const value = message[ VALUE ];
	if ( isRecord( value ) && 'auth' in value ) {
		const copy = { ...value };
		delete copy.auth;
		shown[ VALUE ] = copy;
	}
	return shown;
}

/**
 * Mint the Compose modal's message, unsigned: the chosen type with the ticked
 * bits ORed on, and the envelope stamped by `shell.envelope()`, the one stamp
 * the Shell's own builtins use. The composer is a test bench, so every field
 * goes out exactly as typed — padding, a non-numeric Timestamp, an empty Name
 * — and only an empty field is blank and keeps its default. The server's
 * refusal is the test.
 *
 * VALUE follows the type. A command is `{ name, arguments, payload }`: its
 * arguments split by the prompt's tokenizer (quotes group; no $interpolation
 * or # comments) and refused on an unclosed quote, its payload left out when
 * empty, so it matches a typed command on the wire. A struct is the parsed
 * JSON, refused when it does not parse; TM_EOF keeps the mint's empty VALUE;
 * every other type sends the text exactly as typed.
 *
 * @param form  The modal's form.
 * @param shell The session Shell, whose `envelope()` stamps it.
 * @return The unsigned message and whether `envelope()` forged its TIMESTAMP, or why it was refused.
 */
function composeMessage(
	form: ComposeForm,
	shell: ShellNode
): { message: Message; forged: boolean } | { error: string } {
	let value: ComposedValue = '';
	if ( TM_COMMAND === form.type ) {
		const scanned = scanTokens( form.arguments );
		if ( scanned.openQuote ) {
			return {
				error: __( 'Arguments: unclosed quote', 'newspack-nodes' ),
			};
		}
		value = {
			name: form.name,
			arguments: scanned.tokens.map( ( token ) => token.value ),
		};
		if ( '' !== form.payload ) {
			value.payload = form.payload;
		}
	} else if ( TM_STRUCT === form.type ) {
		try {
			value = JSON.parse( form.value );
		} catch ( e ) {
			return {
				error: sprintf(
					// translators: %s: the JSON parser's message.
					__( 'Value is not JSON: %s', 'newspack-nodes' ),
					messageOf( e )
				),
			};
		}
	} else if ( TM_EOF !== form.type ) {
		value = form.value;
	}
	const message = newMessage();
	const forged = shell.envelope( message, form.to, {
		from: form.from,
		key: form.key,
		id: form.id,
		timestamp: form.timestamp,
	} );
	message[ TYPE ] =
		form.type |
		( form.response ? TM_RESPONSE : 0 ) |
		( form.error ? TM_ERROR : 0 ) |
		( form.noreply ? TM_NOREPLY : 0 );
	message[ VALUE ] = value;
	return { message, forged };
}

/**
 * One handler set for the canvas and Inspector gestures, shared by the debug
 * overlay and the topology console: connect, disconnect, remove, palette drop,
 * the Inspector's dump / command / tail / send / trace commands, invoke, and the
 * Compose modal's send.
 *
 * Every gesture but `invoke` and a compose becomes a command line handed to
 * `dispatch`, which both consumers point at their own `sendLine`. That is the
 * path the REPL prompt uses, and it owns the transcript echo and the cwd
 * mirror; a second dispatch path would let a gesture such as `trace` skip
 * both.
 *
 * A compose mints its own message through `shell.envelope()`, asks `sseGuard`,
 * and signs it; then `sendMinted()`, the send tail it shares with `invoke`,
 * echoes it and fills `shell.sink`, the console's outgoing gate — never the
 * Shell itself, whose `fill()` parses any string TM_BYTESTREAM as a typed line.
 * The echo is the signed copy less the signer's own `auth`, a snapshot taken
 * before the send, as a typed statement's is, because the Router peels TO in
 * place and a local reply must land below its echo; a nonce, sig or handle
 * never reaches a transcript the overlay persists. A refusal — no Shell, a gate
 * with no sink, an unclosed quote, malformed JSON, no SSE session — goes back
 * to the modal with nothing echoed or sent. A send that raises was echoed and
 * may have run, so the tail writes its error to the transcript and the modal
 * reports it, staying open with focus: the REPL opens only after a send that
 * returns.
 *
 * An Inspector action decides REPL visibility before it sends, through the
 * pure `isUiBound()`, so a gesture whose send raises still opens the REPL. An
 * invoke sends through the same tail and never drops in silence: no Shell, a
 * gate with no sink, no signing session, a refused SSE send and a send that
 * raises are each reported once, in the transcript for a REPL-bound invoke and
 * as a TM_ERROR on the reply path for a UI-bound one.
 *
 * `invoke` builds its own message, because a command line expresses none of
 * what it decides: whether the command goes to the node or to its `:config`
 * sibling (the catalog's `is_interpreter` flag), whether the message is a
 * TM_COMMAND or a TM_REQUEST, how `shell.envelope()` scopes it to the attached
 * worker's cwd, and whether `sseGuard` refuses it for want of a live stream.
 * The `_output` Dumper mints and signs the command — the minter signs, never
 * the ingress (ADR-15) — and hands back null while a session is being
 * re-established, which refuses the gesture rather than send it unsigned. The
 * reply is addressed rather than correlated: the server answers TO the FROM
 * `replyFrom()` stamped (ADR-7), which is why a caller owning its own reply
 * node passes `replyTo` instead of an operation id.
 *
 * Naming a `replyTo` also marks the invoke UI-bound: a button working through
 * the REPL's commands, not a command the operator asked to watch. Its reply comes
 * back through the `_ui` relay — FROM `_ui/<replyTo>`, or bare `_ui` for a
 * button that does not read a reply — and neither the echo nor the reply
 * reaches the transcript unless `debug_ui` is on. Its refusal takes the same
 * path, filled straight into `_command_interpreter` because the gate may be
 * what refused.
 * An invoke without one is REPL-bound and always shows.
 *
 * Every mutation also patches `_metadata`'s raw map, so the canvas repaints
 * before the next poll. The patch mirrors the server rather than guessing:
 * `connect_node` APPENDS on a Tee, so the patch appends too, and replacing
 * there would erase the fan-out's other edges until the next poll put them
 * back.
 *
 * @param args The session, the graph and catalog, and the consumer's callbacks.
 * @return The gesture handlers.
 */
export function useGraphHandlers( {
	shell,
	graph,
	catalogClasses = NO_CLASSES,
	dispatch,
	append,
	onReplSend,
	onDropStage,
	sseGuard = ADMIT_ALL,
}: {
	/** Session Shell. `invoke` and a compose fill its sink, scope through its `prefix()` and `replyFrom()`, and read `shell.path` for the echo prompt; without one both do nothing. */
	shell: ShellNode | null;
	/** The live graph. `invoke` reads the target node's class from it, and a palette drop derives a name that does not collide. */
	graph: CanvasGraph;
	/** Class catalog entries, matched on `shell_name`: `is_interpreter` picks the invoke target, and `arguments` becomes the drop modal's schema. */
	catalogClasses?: readonly ClassEntry[];
	/** Routes one command line; both consumers point it at their own `sendLine`. */
	dispatch: ( line: string ) => void;
	/** Appends one transcript entry — the invoke and compose echoes, and the refusal `sseGuard` produces. */
	append: ( entry: TranscriptEntry ) => void;
	/** The one rule for when the REPL shows: told after every Inspector action but a UI-bound invoke, and after a sent compose. A canvas gesture echoes its line but never tells it. */
	onReplSend: () => void;
	/** Stages a palette drop; the consumer's commit dispatches the `make_node`. */
	onDropStage: ( drop: DropStage ) => void;
	/** Returns false to refuse an invoke or a compose, defaulting to always-allow; an invoke's refusal goes to the transcript, or for a UI-bound invoke to its `replyTo` as a TM_ERROR, and a compose's goes back to the modal. Only an attached-worker reply rides the stream, so the overlay keeps the default. */
	sseGuard?: ( to: string ) => boolean;
} ): GraphHandlers {
	return useMemo( () => {
		/**
		 * Where a node's row lives, the one lookup every handler reads: the
		 * shown sidecar's poller when it holds the name, else the canvas —
		 * `_metadata`'s raw map for the fields a patch rewrites, and the graph
		 * on screen for the class.
		 *
		 * @param name A canvas node, or a sidecar the poller holds.
		 * @return The poller holding its raw row, the row, and its class.
		 */
		const rowOf = ( name: string ) => {
			const sidecar = Core.nodeOf( SIDECAR_POLLER, isMetadataNode );
			if ( sidecar?.rawMap?.[ name ] ) {
				const row = sidecar.rawMap[ name ];
				return { map: sidecar, row, cls: row.class };
			}
			const map = Core.nodeOf( names.METADATA, isMetadataNode );
			return {
				map,
				row: map?.rawMap?.[ name ],
				cls: ( graph?.nodes || [] ).find( ( n ) => n.id === name )
					?.class,
			};
		};
		// Patch the row so the Inspector and canvas repaint before the poll.
		const patch = ( name: string, p: Record< string, unknown > | null ) =>
			name && rowOf( name ).map?.optimisticPatch( name, p );
		// The echo of one send, at the prompt it was sent from.
		const echoed = ( text: string, at: ShellNode ): TranscriptEntry => ( {
			kind: 'sent',
			text,
			prompt: `/${ at.path }`,
		} );
		/**
		 * The one send tail for a message already minted and signed: append
		 * its echo, fill the gate, and report a send that raises — it may have
		 * run, as a Tap delivers and then raises — as an error line. A gate
		 * with no sink refuses before anything is written.
		 *
		 * @param message The message to send.
		 * @param entry   Its echo.
		 * @param write   Where echo and error go.
		 * @return The refusal, and whether `write` already carries its error
		 *   line; null once sent.
		 */
		const sendMinted = (
			message: Message,
			entry: TranscriptEntry,
			write: ( entry: TranscriptEntry ) => void = append
		): { text: string; logged: boolean } | null => {
			const gate = shell?.sink;
			if ( ! gate || ! ( 'connected' in gate ) || ! gate.connected ) {
				return { text: noSession(), logged: false };
			}
			write( entry );
			try {
				gate.fill( message );
			} catch ( e ) {
				write( { kind: 'error', text: messageOf( e ) } );
				const text = sprintf(
					// translators: %s: what the send raised.
					__( 'Sent; the send raised: %s', 'newspack-nodes' ),
					messageOf( e )
				);
				return { text, logged: true };
			}
			return null;
		};
		/**
		 * Report an invoke that did not send cleanly. A REPL-bound invoke
		 * writes the refusal to the transcript unless the send tail already
		 * did; a UI-bound one answers its button where the reply would land,
		 * delivered locally because the gate may be what refused.
		 *
		 * @param payload The invoke's payload: `verb` and `replyTo`.
		 * @param text    The refusal.
		 * @param logged  Whether the transcript already carries it.
		 */
		const refuseInvoke = (
			payload: InvokePayload,
			text: string,
			logged = false
		) => {
			if ( ! isUiBound( 'invoke', payload ) ) {
				if ( ! logged ) {
					append( { kind: 'error', text } );
				}
				return;
			}
			const err = newMessage();
			err[ TYPE ] = TM_COMMAND | TM_ERROR;
			err[ TO ] = uiReplyPath( payload.replyTo );
			err[ VALUE ] = { name: payload.verb, payload: `${ text }\n` };
			Core.node( names.COMMAND_INTERPRETER )?.fill( err );
		};
		// Invoke a command on a node, minting its own message.
		const invoke = ( nodeId: string, payload: InvokePayload ) => {
			if ( ! shell ) {
				refuseInvoke( payload, noSession() );
				return;
			}
			const { verb, kind, args = [], struct, replyTo } = payload;
			// The catalog flag decides, not a search for `:config`.
			const shellName = rowOf( nodeId ).cls;
			const cls = shellName
				? catalogClasses.find( ( c ) => c.shell_name === shellName )
				: null;
			const isInterpreter = !! ( cls && cls.is_interpreter );
			const commandTarget =
				'request' === kind || isInterpreter
					? nodeId
					: `${ nodeId }:config`;
			const to = shell.prefix( commandTarget );
			// Only an attached worker's reply needs the SSE session.
			if ( ! sseGuard( to ) ) {
				refuseInvoke( payload, sseRefusal() );
				return;
			}
			let m: Message;
			let echo: string;
			if ( 'request' === kind && undefined !== struct ) {
				// Mirror `request_struct`, keying the map by verb.
				m = newMessage();
				m[ TYPE ] = TM_REQUEST | TM_STRUCT;
				m[ VALUE ] = { [ verb ]: struct };
				markLocal( m );
				echo = `request_struct ${ nodeId } ${ quoteToken(
					JSON.stringify( m[ VALUE ] )
				) }`;
			} else if ( 'request' === kind ) {
				// Mirror the Shell: mark LOCAL; a request is unsigned.
				m = newMessage();
				m[ TYPE ] = TM_REQUEST;
				m[ VALUE ] = [ verb, ...args ].join( ' ' );
				markLocal( m );
				echo = `request_node ${ nodeId } ${ m[ VALUE ] }`;
			} else {
				// `_output` mints it; the args are already tokens.
				const minted = Core.node( names.OUTPUT )?.command( verb, args );
				if ( ! minted ) {
					// Unsigned: the re-auth this asked for is under way.
					refuseInvoke( payload, noSession() );
					return;
				}
				m = minted;
				echo = [
					'command_node',
					commandTarget,
					verb,
					...args.map( quoteToken ),
				].join( ' ' );
			}
			// A caller owning a reply node names it (ADR-7).
			shell.envelope( m, commandTarget, {
				from: shell.replyFrom( uiReplyPath( replyTo ) ),
			} );
			const refused = sendMinted(
				m,
				echoed( echo, shell ),
				isUiBound( 'invoke', payload )
					? ( entry ) =>
							Core.nodeOf( names.OUTPUT, isDumperNode )?.appendUi(
								entry
							)
					: append
			);
			if ( refused ) {
				refuseInvoke( payload, refused.text, refused.logged );
			}
		};
		// One Inspector command: a command line, or invoke's own mint.
		const act: InspectorAction = ( action, nodeId, payload ) => {
			if ( 'command' === action ) {
				// A raw command line, sent as typed.
				dispatch( String( payload ).trim() );
				return;
			}
			if ( null === nodeId ) {
				throw new Error( 'useGraphHandlers: node id missing' );
			}
			if ( 'dump' === action ) {
				dispatch( `dump_node ${ nodeId }` );
			} else if ( 'dump_config' === action ) {
				dispatch( `dump_config ${ nodeId }` );
			} else if ( 'tail' === action ) {
				// A bare connect_node appends the reply path as a target.
				dispatch( `connect_node ${ nodeId }` );
				const pwd = canonicalReverseCwd(
					Core.nodeOf( names.METADATA, isMetadataNode )?.rawMap
						?._header?.pwd
				);
				if ( pwd ) {
					const current = rowOf( nodeId ).row?.target;
					let next = [ pwd ];
					if ( Array.isArray( current ) ) {
						next = current.includes( pwd )
							? current
							: [ ...current, pwd ];
					}
					patch( nodeId, { target: next } );
				}
			} else if ( 'disconnect' === action ) {
				// A bare disconnect drops only this reply path from a Tee.
				dispatch( `disconnect_node ${ nodeId }` );
				const pwd = canonicalReverseCwd(
					Core.nodeOf( names.METADATA, isMetadataNode )?.rawMap
						?._header?.pwd
				);
				const current = rowOf( nodeId ).row?.target;
				if ( pwd && Array.isArray( current ) ) {
					patch( nodeId, {
						target: current.filter( ( t ) => t !== pwd ),
					} );
				}
			} else if ( 'cmd' === action ) {
				dispatch( `command_node ${ nodeId } ${ payload }` );
			} else if ( 'send' === action ) {
				dispatch( `send_node ${ nodeId } ${ payload }` );
			} else if ( 'request' === action ) {
				dispatch( `request_node ${ nodeId } ${ payload }` );
			} else if ( 'tell' === action ) {
				dispatch( `tell_node ${ nodeId } ${ payload }` );
			} else if ( 'send_struct' === action ) {
				// Quote the JSON so the tokenizer keeps it one token.
				const json = quoteToken( String( payload ) );
				dispatch( `send_struct ${ nodeId } ${ json }` );
			} else if ( 'send_eof' === action ) {
				dispatch( `send_eof ${ nodeId }` );
			} else if ( 'register' === action || 'unregister' === action ) {
				// Payload is `<target> <event>`; nodeId is the source.
				dispatch( `${ action } ${ nodeId } ${ payload }` );
			} else if ( 'trace' === action ) {
				const level = 'number' === typeof payload ? payload : 1;
				dispatch( `trace ${ nodeId } ${ level }` );
				// Reflect the level now; `*` fans out in ONE publish.
				if ( '*' === nodeId ) {
					Core.nodeOf(
						names.METADATA,
						isMetadataNode
					)?.optimisticPatchAll( {
						debug_state: level,
					} );
				} else {
					patch( nodeId, { debug_state: level } );
				}
			} else if ( 'invoke' === action ) {
				if ( ! isInvokePayload( payload ) ) {
					throw new Error( 'useGraphHandlers: invoke verb missing' );
				}
				invoke( nodeId, payload );
			}
		};
		return {
			onConnect: ( from, to ) => {
				dispatch( `connect_node ${ from } ${ to }` );
				// Tee's connect_node appends; replacing drops its edges.
				const current = rowOf( from ).row?.target;
				let next: MetadataGraphNode[ 'target' ] = to;
				if ( Array.isArray( current ) ) {
					next = current.includes( to )
						? current
						: [ ...current, to ];
				}
				patch( from, { target: next } );
			},
			onRemoveEdge: ( from, to ) => {
				dispatch( `disconnect_node ${ from } ${ to }` );
				// Mirror the server: drop `to` from a Tee array, else clear.
				const current = rowOf( from ).row?.target;
				if ( Array.isArray( current ) ) {
					patch( from, {
						target: current.filter( ( t ) => t !== to ),
					} );
				} else if ( current === to ) {
					patch( from, { target: '' } );
				}
			},
			onRemoveNode: ( id ) => {
				dispatch( `remove_node ${ id }` );
				patch( id, null );
			},
			onDropNode: ( { shellName, x, y } ) => {
				// A live drop opens NewNodeModal to edit its name and args.
				const defaultName = generateNodeName( graph, shellName );
				const cls = catalogClasses.find(
					( c ) => c.shell_name === shellName
				);
				const argSchema = cls?.arguments || [];
				onDropStage( { shellName, defaultName, argSchema, x, y } );
			},
			onInspectorAction: ( action, nodeId, payload ) => {
				// Decided first, so a send that raises still shows the REPL.
				if ( ! isUiBound( action, payload ) ) {
					onReplSend();
				}
				act( action, nodeId, payload );
			},
			onCompose: ( form ) => {
				if ( ! shell ) {
					return noSession();
				}
				const composed = composeMessage( form, shell );
				if ( 'error' in composed ) {
					return composed.error;
				}
				const { message, forged } = composed;
				if ( ! sseGuard( message[ TO ] ) ) {
					return sseRefusal();
				}
				const authOf = ( value: unknown ) =>
					isRecord( value ) ? value.auth : undefined;
				const typedAuth = authOf( message[ VALUE ] );
				markLocal( message, forged );
				// Strip only an auth the signer added; a typed one is the test.
				const signed = authOf( message[ VALUE ] ) !== typedAuth;
				// Echo before the send, as a statement is: the Router peels TO.
				const refused = sendMinted(
					message,
					echoed(
						formatMessageEnvelope(
							signed ? unsigned( message ) : message
						),
						shell
					)
				);
				if ( refused ) {
					return refused.text;
				}
				// The REPL opens only for a send that returned.
				onReplSend();
				return null;
			},
		};
	}, [
		shell,
		graph,
		catalogClasses,
		dispatch,
		append,
		onReplSend,
		onDropStage,
		sseGuard,
	] );
}
