import {
	Node,
	TYPE,
	VALUE,
	TM_ERROR,
	payloadOf,
} from '@newspack-nodes/runtime';
import { isRecord, isString, nullable } from '../../runtime/guards';
import { replySubject } from '../../runtime/reply-subject';
import { errorMessage } from '../errorMessage';
import type { Message } from '../../runtime/message';
import type { NodeSchemaRecord } from '../../runtime/node';

/** One reply as `CommandResultNode` publishes it on `result`. */
export interface Reply {
	/** Whether the command succeeded. */
	ok: boolean;
	/** The payload either way. */
	payload: unknown;
	/** The refusal, or null when the command succeeded. */
	error: string | null;
	/** Structured refusal detail, where there is any. */
	errorData: unknown;
	/** The argument tokens the reply echoed back. */
	args: string[];
	/** What the send was ABOUT, read off the reply. */
	subject: string | null;
	/** Whether the transport, not the server, refused it. */
	undelivered: boolean;
}

/**
 * Whether a value is a reply this node publishes on `result`.
 *
 * @param value What a `result` listener heard.
 * @return True for a reply.
 */
export function isReply( value: unknown ): value is Reply {
	return (
		isRecord( value ) &&
		'boolean' === typeof value.ok &&
		'boolean' === typeof value.undelivered &&
		Array.isArray( value.args ) &&
		nullable( isString )( value.error ) &&
		nullable( isString )( value.subject ) &&
		'payload' in value &&
		'errorData' in value
	);
}

/**
 * CommandResultNode — where a ONE-SHOT command's reply lands.
 *
 * The mirror of `SliceViewNode`, and deliberately its opposite on both counts.
 * A slice keeps the model already on screen when a tick fails, because a widget
 * that blanks on one refused poll is worse than a slightly stale one. A
 * one-shot has a caller waiting on the answer to a save it just sent: every
 * reply publishes, refusals included, or the caller waits forever for news that
 * already arrived.
 *
 * Every reply NOTIFIES `result` with the reply model, so a listener
 * registered on this node runs once per reply. `result` is an event, not
 * state: nothing holds the reply, and a listener registering later hears only
 * the replies after it.
 */
export class CommandResultNode extends Node {
	/**
	 * Publish this reply on `result`, whatever it says.
	 *
	 * Both branches publish the same seven fields — `ok`, `args`, `subject`,
	 * `payload`, `error`, `errorData` and `undelivered` — so a consumer reads
	 * `ok` to branch and never has to test which fields arrived.
	 *
	 * @param message The 7-field positional message.
	 */
	fill( message: Message ): void {
		// Terminal node (no sink): count here for the overlay's throughput.
		this.counter += 1;
		const value = message[ VALUE ];
		const payload = payloadOf( value );
		// Both interpreters echo the verb and arguments they answered.
		const args =
			isRecord( value ) && Array.isArray( value.arguments )
				? value.arguments.filter(
						( arg ): arg is string => 'string' === typeof arg
				  )
				: [];
		// @longform What is LEFT of the reply's address after the Router
		// peeled this node off it: the subject the command was about. The
		// sender appended it to FROM, the server echoed TO = FROM, and the
		// path routed the answer here — so one node answers about many
		// subjects and none of them is filed under anything (ADR-7).
		const subject = replySubject( message );
		if ( 0 !== ( ( message[ TYPE ] || 0 ) & TM_ERROR ) ) {
			const refused: Reply = {
				ok: false,
				args,
				subject,
				payload: null,
				error: errorMessage( payload ),
				// More than prose: a save reports the line it stopped on.
				errorData:
					payload && 'object' === typeof payload ? payload : null,
				// The transport's word, not the server's; see `refusalReply`.
				undelivered: isRecord( value ) && true === value.undelivered,
			};
			this.notify( 'result', refused );
			return;
		}
		const answered: Reply = {
			ok: true,
			args,
			subject,
			payload: payload ?? null,
			error: null,
			errorData: null,
			undelivered: false,
		};
		this.notify( 'result', answered );
	}

	/**
	 * Console-palette entry. Hidden because `useCommandOnce` builds this node
	 * itself rather than an operator wiring one, and terminal — the reply
	 * settles here, so there is nothing to target.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description: "Receives a one-shot command's reply; publishes it.",
			arguments: [],
			commands: [],
			has_target: false,
		};
	}
}
