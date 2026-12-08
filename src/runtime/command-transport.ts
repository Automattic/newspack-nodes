/**
 * The `/command` egress: POST a batch of packed Messages, hand back the replies
 * for HttpOut to route. It is HttpOut's wire, kept in its own file so that node
 * stays readable, and a plain object carrying one method, so a substitute is an
 * object literal rather than a subclass.
 *
 * It signs nothing. The node that MINTS a command signs it (ADR-15); a
 * transport signing on the way out would confer authority on whatever reached
 * the egress. Replies need no correlation either: the server answers TO = FROM,
 * so each one is already addressed to the node that asked (ADR-7).
 *
 * A refusal answers each command the way the server would (`TM_ERROR`,
 * `TO = FROM`) rather than resolving empty, which a caller cannot tell from the
 * 202 that means "routed onward, reply rides the stream".
 */

import {
	newMessage,
	pack,
	unpack,
	TYPE,
	FROM,
	TO,
	VALUE,
	TM_COMMAND,
	TM_ERROR,
	TM_UNTYPED,
} from './message';
import type { Message } from './message';
import { invalidateAuth, renewSession } from './command-auth';
import { redactSecretText } from './node';
import { Core } from './core';
import { IoTelemetry, byteLength } from './io-telemetry';
import { nodesData, refreshNodesNonce } from './nodes-data';
import { isRecord } from './guards';

/**
 * Content type of the batch POST.
 *
 * JSONL is not one JSON document, so the body must never be declared
 * `application/json`: WordPress parses that content type itself and answers
 * `rest_invalid_json` before `Http_In` is ever reached.
 */
const COMMAND_CONTENT_TYPE = 'text/plain; charset=UTF-8';

/** Characters of a dropped line its warning quotes. */
const DROPPED_HEAD_CHARS = 120;

/** A response line that was not a message, with its 1-based place. */
interface DroppedLine {
	at: number;
	line: string;
}

/**
 * Bytes the Fetch standard lets a `keepalive` request body carry: its 64 KiB
 * in-flight budget. The browser refuses a larger keepalive body outright.
 */
const KEEPALIVE_BUDGET_BYTES = 65536;

/**
 * Whether the page is being left: set by `pagehide`, cleared by `pageshow`.
 * `pagehide` fires before the page turns hidden, so visibility alone misses a
 * POST its handlers make. Each bundle's copy of this module keeps its own.
 */
let leaving = false;
if ( 'undefined' !== typeof window ) {
	// Capture, so the flag is set before any page listener on window sends.
	window.addEventListener( 'pagehide', () => ( leaving = true ), true );
	window.addEventListener( 'pageshow', () => ( leaving = false ) );
}

/**
 * What a boundary node's `client` must provide: POST a batch as JSONL and
 * resolve the replies it earns.
 */
export interface CommandTransport {
	/** The batch POST. */
	postBatch: (
		messages: Message[],
		packed?: string[]
	) => Promise< Message[] >;
}

/**
 * The `code` a WP REST error body carries, such as `rest_no_route`.
 *
 * @param text The raw response body.
 * @return The code, or '' when the body is not a readable REST error.
 */
function restErrorCode( text: string ): string {
	try {
		return JSON.parse( text )?.code ?? '';
	} catch ( e ) {
		return '';
	}
}

/**
 * Split a response body into the routable replies it carries.
 *
 * `unpack()` mints a TM_UNTYPED message for anything that is not a 7-field
 * array, which is what tells JSONL from a REST error object — so this runs on
 * EVERY body, whatever the status.
 *
 * @param text The raw response body.
 * @return Replies, each line that was not a message with its 1-based place,
 *   and the body's non-blank line count.
 */
function unpackLines( text: string ): {
	messages: Message[];
	dropped: DroppedLine[];
	lines: number;
} {
	const messages: Message[] = [];
	const dropped: DroppedLine[] = [];
	let lines = 0;
	for ( const line of String( text ).split( '\n' ) ) {
		if ( '' === line.trim() ) {
			continue;
		}
		++lines;
		const message = unpack( line );
		if ( message[ TYPE ] & TM_UNTYPED ) {
			dropped.push( { at: lines, line } );
			continue;
		}
		messages.push( message );
	}
	return { messages, dropped, lines };
}

/**
 * The evidence a dropped-line warning carries: the status, which line, whether
 * the body was cut short, the batch that earned it and the line's head, its
 * credentials masked. A body `Http_In` wrote whole ends in a newline, so one
 * that does not was truncated.
 *
 * @param status  HTTP status.
 * @param text    The raw response body.
 * @param dropped The lines dropped.
 * @param lines   Non-blank lines in the body.
 * @param body    The JSONL batch posted.
 * @return The tail `printLessOften` prints after its key.
 */
function droppedEvidence(
	status: number,
	text: string,
	dropped: DroppedLine[],
	lines: number,
	body: string
): string {
	const [ { at, line } ] = dropped;
	const cut = text.endsWith( '\n' ) ? '' : ', body ends without a newline';
	const verbs = body
		.split( '\n' )
		.map( ( sent ) => {
			const value = unpack( sent )[ VALUE ];
			return isRecord( value ) ? value.name : undefined;
		} )
		.filter( Boolean )
		.join( ', ' );
	const head = JSON.stringify(
		redactSecretText( line.slice( 0, DROPPED_HEAD_CHARS ) )
	);
	const count = `${ dropped.length } of ${ lines } lines dropped`;
	const bytes = byteLength( line );
	const where = `first at line ${ at }${ cut }, ${ bytes } bytes`;
	return ` - HTTP ${ status }, ${ count }, ${ where }, batch ${ verbs }: ${ head }`;
}

/**
 * The TM_ERROR a refused command earns, addressed back to whoever minted it.
 *
 * `undelivered` is what tells a retried read this is not the server's answer:
 * the batch never reached the command, so asking again is the recovery rather
 * than a second ask for a question already answered.
 *
 * @param sent   The posted command Message.
 * @param status HTTP status the substrate answered with.
 * @param code   REST error code, if the body carried one.
 * @return A positional reply Message.
 */
function refusalReply( sent: Message, status: number, code: string ): Message {
	const value = sent[ VALUE ];
	const command: Record< string, unknown > = isRecord( value ) ? value : {};
	const reply = newMessage();
	reply[ TYPE ] = TM_COMMAND | TM_ERROR;
	reply[ TO ] = sent[ FROM ];
	reply[ VALUE ] = {
		name: command.name,
		// A refusal is a reply, and a reply says which ask it answers.
		arguments: command.arguments ?? [],
		payload: `Command refused (HTTP ${ status }${
			code ? ` ${ code }` : ''
		})`,
		undelivered: true,
	};
	return reply;
}

/**
 * Whether a POST must outlive the page: one sent while it is hidden or being
 * left, which the unload would otherwise cancel. A body past the keepalive
 * budget goes without, and says it may not survive.
 *
 * @param size The body's length in bytes.
 * @return The `keepalive` the POST is sent with.
 */
function keepaliveFor( size: number ): boolean {
	if ( ! leaving && 'hidden' !== document.visibilityState ) {
		return false;
	}
	if ( size <= KEEPALIVE_BUDGET_BYTES ) {
		return true;
	}
	Core.printLessOften(
		`WARNING: /command POST of a page hidden or left exceeds the ${ KEEPALIVE_BUDGET_BYTES }-byte keepalive budget and may not survive the unload`,
		` - ${ size } bytes`
	);
	return false;
}

/**
 * A transport bound to one REST base and nonce.
 *
 * @param o            The binding.
 * @param o.baseUrl    REST root, e.g. `/wp-json/`.
 * @param o.nonce      WP REST nonce.
 * @param o.renewNonce Async nonce refresh, for a stale-nonce retry. Absent
 *                     means one attempt only.
 * @return The transport HttpOut drives.
 */
export function commandTransport( {
	baseUrl,
	nonce,
	renewNonce = null,
}: {
	baseUrl: string;
	nonce: string;
	renewNonce?: ( () => Promise< string > ) | null;
} ): CommandTransport {
	let currentNonce = nonce;

	/**
	 * POST one body, returning the replies AND why it was refused, if it was.
	 *
	 * The refusal travels with the result of the attempt that earned it. Held
	 * in a closure it would outlive a nonce-renewal retry, so a recovered 403
	 * would answer the retry's 202 — whose body is empty, exactly like a
	 * refusal — with a fabricated TM_ERROR per command.
	 *
	 * @param body          JSONL, one packed Message per line.
	 * @param outCount      Message count, for boundary accounting.
	 * @param mayRenewNonce False on the retry, so it renews once.
	 * @return Replies, and the refusal when the substrate turned the batch away.
	 */
	const post = async (
		body: string,
		outCount: number,
		mayRenewNonce = true
	): Promise< {
		messages: Message[];
		refusal: { status: number; code: string } | null;
	} > => {
		const size = byteLength( body );
		// Outbound boundary accounting: request bytes + message count.
		IoTelemetry.recordOut( size, outCount );

		const r = await fetch( `${ baseUrl }newspack-nodes/v1/command`, {
			method: 'POST',
			headers: {
				'Content-Type': COMMAND_CONTENT_TYPE,
				'X-WP-Nonce': currentNonce,
			},
			body,
			keepalive: keepaliveFor( size ),
		} );
		const text = await r.text();
		// @longform
		// Unpack FIRST, whatever the status: Http_In sets the response status
		// from the refusal latch on the FIRST reply it writes, so a batch with
		// one refused command answers non-2xx with a JSONL body carrying the
		// server's real replies — the refusal's diagnosis, and every reply that
		// succeeded beside it. Only a body that unpacks to nothing is the REST
		// error object the fabricated refusal below stands in for.
		const { messages, dropped, lines } = unpackLines( text );
		const restErrorBody = false === r.ok && 0 === messages.length;
		// That error object is ONE unreadable line by design; say nothing.
		if ( 0 < dropped.length && ! restErrorBody ) {
			Core.printLessOften(
				'ERROR: dropped an unparseable /command response line',
				droppedEvidence( r.status, text, dropped, lines, body )
			);
		}
		// Inbound bytes and counts; HttpOut keeps the error TALLY.
		IoTelemetry.recordIn( byteLength( text ), messages.length );
		if ( false === r.ok ) {
			// A 401 refused our session.
			if ( 401 === r.status ) {
				renewSession();
			}
			const code = restErrorCode( text );
			if (
				mayRenewNonce &&
				renewNonce &&
				'rest_cookie_invalid_nonce' === code
			) {
				currentNonce = await renewNonce();
				// A renewed nonce invalidates what the old one derived.
				invalidateAuth();
				return post( body, outCount, false );
			}
			Core.printLessOften(
				`ERROR: /command failed - HTTP ${ r.status } ${ code }`
			);
			return { messages, refusal: { status: r.status, code } };
		}
		return { messages, refusal: null };
	};

	return {
		/**
		 * POST a batch as JSONL (one packed Message per line, routed in order).
		 *
		 * @param messages Positional Messages, in dispatch order.
		 * @param packed   Pre-packed lines (same order) — HttpOut packs each to
		 *                 size its write, so it passes them rather than
		 *                 serializing twice.
		 * @return Every reply the JSONL body carries, one fabricated refusal per
		 *   command when the batch was turned away, and empty when the server
		 *   routed the batch onward (202).
		 */
		async postBatch(
			messages: Message[],
			packed?: string[]
		): Promise< Message[] > {
			const lines = packed ?? messages.map( ( m ) => pack( m ) );
			const { messages: replies, refusal } = await post(
				lines.join( '\n' ),
				messages.length
			);
			if ( replies.length || ! refusal ) {
				return replies;
			}
			// @longform
			// Refused, not routed onward. An empty batch reads the same as a
			// 202, so a node waiting on its reply would wait out its whole
			// deadline for a failure the transport already knows about. Answer
			// each command the way the server would have.
			return messages.map( ( sent ) =>
				refusalReply( sent, refusal.status, refusal.code )
			);
		},
	};
}

/**
 * The transport bound to the PHP-localized `window.NewspackNodesData`. HttpOut
 * defaults to this, so a palette-drop never needs the nonce threaded in.
 *
 * @return A transport on the localized base and nonce.
 */
export function defaultTransport(): CommandTransport {
	const { restUrl, nonce } = nodesData();
	return commandTransport( {
		baseUrl: restUrl,
		nonce,
		renewNonce: refreshNodesNonce,
	} );
}
