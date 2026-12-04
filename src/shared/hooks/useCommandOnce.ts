/**
 * useCommandOnce — one command on the batched tick, sent exactly once each time.
 *
 * `run( args )` parks the arguments in the Fetcher's outbox; the next fan-out
 * sends them, and the reply lands on this hook's own result node because the
 * server echoes TO=FROM. Nothing here mints a POST of its own.
 *
 * The outbox is the FETCHER's outbox, the same one a polled slice throttles itself
 * with — one mechanism for "what have I asked and not been answered", not two.
 * This hook adds only what a caller waiting on an answer needs: what each send
 * is ABOUT, and whether a write queues behind the last one or replaces it.
 *
 * Several sends may be outstanding together and nothing pairs them up: both
 * interpreters echo the verb and its arguments into the response VALUE, so a
 * reply says which command it answers. That is the whole of the correlation —
 * no queue, no slot, no id (ADR-7).
 *
 * `onDone` runs once per reply because it REGISTERS on the result node rather
 * than reading rendered state: two replies arriving in one batch are two
 * notifications, but one re-render carrying only the last.
 *
 * `retry` marks an idempotent READ. It re-asks a request that went MISSING —
 * never a refusal, which is an answer — and a second `run()` supersedes rather
 * than adding, because the first topology's body is unwanted once a second is
 * opened. A write neither retries nor supersedes: an unanswered write may
 * already have applied, and two rows deleted in the same second are two
 * commands that both have to go.
 *
 * `sendsOnRemoval` declares a WRITE whose queued sends must still go when the
 * hook unmounts or the page is left: the Fetcher sends them as it is removed,
 * and `sendQueuedWrites()` on `pagehide`. It is never inferred from `retry`,
 * because a read may decline retries too, and a read sent then answers nobody.
 *
 * `abandon()` withdraws what is outstanding without asking anything new — a
 * search box emptied under its search has no newer question to supersede the
 * old one. The request still completes; its answer reaches neither `onDone`
 * nor `result`, and `pending` clears at once.
 */

import { useCallback, useRef, useState } from '@wordpress/element';
import {
	CommandInterpreterNode,
	Core,
	useNodeEvent,
} from '@newspack-nodes/runtime';
import { useBatchedPoll } from './useBatchedPoll';
import { addSliceFetcher } from '../helpers/addSliceFetcher';
import { egressPath } from '../helpers/egressPath';
import { CommandResultNode, isReply } from '../nodes/command-result-node';
import type { Reply } from '../nodes/command-result-node';
import { replyAddress } from '../../runtime/reply-subject';
import { isFetcherNode } from '../../runtime/node-kinds';

CommandInterpreterNode.registerNodeClasses( {
	CommandResult: CommandResultNode,
} );

/** Every router tick; batched, this costs no request of its own. */
const TICK_MS = 1000;

/**
 * A WRITE is poked by `run()` and by nothing else — it has no cadence to keep,
 * so it arms slowly and rides `pollNow()` instead of fanning out every second
 * to find an empty outbox. A retried READ genuinely needs the tick.
 */
const IDLE_MS = 60000;

/** Seconds a retried READ waits before asking again; a write never does. */
const RETRY_AFTER_S = 5;

/** A Fetcher that mints nothing on the tick: `run()` is the only source of asks. */
const NOTHING_TO_MINT = () => null;

/** An escaped subject longer than this is a body, not an identity. */
const SUBJECT_MAX = 128;

/** One reply, unpacked, as `onDone` receives it. */
export interface CommandAnswer {
	/** The payload, or null when the reply refused. */
	result: unknown;
	/** The refusal, or null when the command succeeded. */
	error: string | null;
	/** Structured refusal detail, where there is any. */
	errorData: unknown;
	/** The argument tokens the reply echoed back. */
	args: string[];
	/** What the send was ABOUT, read off the reply. */
	subject: string | null;
}

/** What a caller waiting on an answer runs, once per reply. */
export type OnDone = ( answer: CommandAnswer ) => void;

/** The options `useCommandOnce` takes; any other refuses. */
interface CommandOnceOptions {
	/** The verb to send. */
	command: string;
	/** The surface sending it, whose `<group>:shell` Tap it passes. */
	group: string;
	/**
	 * The server CI mount the command lives on; omit for an interpreter
	 * command, which has none.
	 */
	ci?: string;
	/**
	 * Names this command's own nodes; defaults to `<ci>:<command>`, and only
	 * needs giving when two hooks would otherwise collide on it.
	 */
	scope?: string;
	/**
	 * Runs once per reply. `args` are the ones it answered and `subject` is
	 * what it was ABOUT, both read off the reply itself.
	 */
	onDone?: OnDone;
	/** True for an idempotent READ; see above. */
	retry?: boolean;
	/** True for a WRITE whose queued sends must still go on unmount or pagehide. */
	sendsOnRemoval?: boolean;
	/**
	 * Names what this send is ABOUT, reading the tokens it is about to send.
	 * It rides in the reply's ADDRESS (FROM becomes `<receiver>/<subject>`, so
	 * the answer arrives with the subject as its remaining TO), which is how
	 * ONE node answers about many rows with no table. Defaults to the first
	 * token; override it for a command whose first token is not a subject,
	 * such as a whole document (a rule as JSON).
	 */
	subjectOf?: ( args: string[] ) => string | null;
}

/**
 * Mounts one command's Fetcher, receiver and result node onto the batched tick,
 * and hands back the `run()` that sends it. See the module overview above.
 *
 * @param  o Options.
 * @return A screen serving many rows reads each answer through `onDone`, which
 *   names the subject it was about; what is returned here is the last one.
 * @throws {TypeError} On an option this hook does not take, no group, or a
 *   group, ci, command or scope other than the one its first render built.
 */
export function useCommandOnce( {
	command,
	group,
	ci = '',
	scope = ci ? `${ ci }:${ command }` : command,
	onDone,
	retry = false,
	sendsOnRemoval = false,
	subjectOf = ( args ) => args[ 0 ] ?? null,
	...rest
}: CommandOnceOptions ) {
	// Refuse an option this hook would ignore: the caller counts on it.
	const unknown = Object.keys( rest );
	if ( unknown.length ) {
		throw new TypeError(
			`useCommandOnce( { command: '${ command }' } ): no such option ${ unknown.join(
				', '
			) }`
		);
	}
	// The Fetcher is built once, so a new identity needs a new mount.
	const identity = { group, ci, command, scope };
	const built: Record< string, string > = useRef( identity ).current;
	for ( const [ name, value ] of Object.entries( identity ) ) {
		if ( built[ name ] !== value ) {
			throw new TypeError(
				`useCommandOnce( { command: '${ built.command }' } ): ${ name } changed from '${ built[ name ] }' to '${ value }' after it was built; remount it under a React key`
			);
		}
	}
	const target = egressPath( group, ci );
	const fetcher = `${ scope }:fetch`;
	const view = `${ scope }:result`;

	// @longform No ref for `onDone` or `retry`: `useNodeEvent` keeps its own
	// live callback ref, so the closure registered below is already the latest
	// one on every notification. A ref over `retry` is worse than redundant:
	// it tracks per render, while the node's `retry_after_s` is written once
	// at build, so the two disagree about whether this is a read.
	const subjectOfRef = useRef( subjectOf );
	subjectOfRef.current = subjectOf;
	// A bump, not a copy: the outbox IS what is outstanding.
	const [ , bumpOutbox ] = useState( 0 );
	/** Re-render, so `outstanding` is read fresh out of the outbox. */
	const publishOutstanding = useCallback(
		() => bumpOutbox( ( n ) => n + 1 ),
		[]
	);
	// The outstanding SUBJECTS, not a boolean: a table asks which row waits.
	const outstanding = (
		Core.nodeOf( fetcher, isFetcherNode )?.outbox ?? []
	).map( ( ask ) => ask.path );

	const { pollNow } = useBatchedPoll( {
		build: ( { interpreter, tee } ) => {
			addSliceFetcher( interpreter, {
				fetcher,
				receiver: `${ scope }:in`,
				command,
				argsFn: NOTHING_TO_MINT,
				view,
				viewClass: CommandResultNode,
				tee,
				target,
			} );
			// A read re-asks a request that went missing; a write never does.
			const node = Core.nodeOf( fetcher, isFetcherNode );
			if ( null === node ) {
				throw new Error( `useCommandOnce: ${ fetcher } missing` );
			}
			node.retry_after_s = retry ? RETRY_AFTER_S : 0;
			node.sends_on_removal = sendsOnRemoval;
		},
		timerName: `${ scope }:timer`,
		teeName: `${ scope }:tee`,
		intervalMs: retry ? TICK_MS : IDLE_MS,
		// Part of a page, never its graph; the owner keeps Reset Graph.
		passenger: true,
	} );

	const [ model, setModel ] = useState< Reply | null >( null );

	useNodeEvent( view, 'result', ( reply ) => {
		if ( ! isReply( reply ) ) {
			throw new TypeError(
				`useCommandOnce: ${ view } published no reply`
			);
		}
		// A transport refusal is not an answer: a read keeps asking.
		if ( retry && reply.undelivered ) {
			return;
		}
		setModel( reply );
		onDone?.( {
			result: reply.ok ? reply.payload : null,
			error: reply.error ?? null,
			errorData: reply.errorData ?? null,
			args: reply.args ?? [],
			subject: reply.subject,
		} );
	} );

	// The outbox emptying is what ends a row's spinner, not the reply landing.
	useNodeEvent( fetcher, 'settled', publishOutstanding );

	/**
	 * Send this command once, with `args` as its tokens; a non-array sends none.
	 * A read already asking the same question sends nothing.
	 */
	const run = useCallback(
		( args: string[] ) => {
			const node = Core.nodeOf( fetcher, isFetcherNode );
			if ( ! node ) {
				return;
			}
			const tokens = Array.isArray( args ) ? args : [];
			// @longform A body is not an address. Left to the default, a command
			// whose first token is a document or a pasted URL would address
			// its reply with the whole thing, past the substrate's FROM cap,
			// and the reply would be dropped. Send it with NO subject and say
			// which command needs `subjectOf` — a save the operator clicked
			// must not become an exception out of the click handler because a
			// caller forgot an option.
			const named = subjectOfRef.current?.( tokens ) ?? null;
			// The escaped segment FROM would carry, past its leading slash.
			const segment = replyAddress( '', named ).slice( 1 );
			const tooLong = SUBJECT_MAX < segment.length;
			if ( tooLong ) {
				Core.printLessOften(
					`ERROR: useCommandOnce(${ command }): subject of ${ segment.length } chars is a body, not an address — pass subjectOf`
				);
			}
			const path = tooLong ? null : named;
			// @longform Re-asking the question ALREADY OUTSTANDING says
			// nothing new — the retry window owns "ask again for this". Taking
			// it as a fresh ask resets that window and pokes a tick, so a
			// caller whose dep identity churns (an object literal rebuilt each
			// render) would put a command and a whole router tick on the wire
			// per render.
			if ( retry && node.asks( path, tokens ) ) {
				return;
			}
			// A read supersedes: nobody wants the answer to the older ask.
			node.send( tokens, path, retry );
			publishOutstanding();
			// A click waits for a tick, not for the heartbeat to come round.
			pollNow();
		},
		[ command, fetcher, pollNow, publishOutstanding, retry ]
	);

	/**
	 * Stop wanting every answer still outstanding, asking nothing new: the
	 * request completes, and its answer stops at the gate. The last answer
	 * stays published; what an abandoned control shows is its owner's call.
	 */
	const abandon = useCallback( () => {
		Core.nodeOf( fetcher, isFetcherNode )?.withdraw();
	}, [ fetcher ] );

	// One source for "what was answered": the reply the node published.
	const answeredArgs = model ? model.args ?? [] : null;

	return {
		run,
		abandon,
		answeredArgs,
		result: model?.ok ? model.payload : null,
		error: model?.error ?? null,
		errorData: model?.errorData ?? null,
		pending: 0 < outstanding.length,
		isPending: ( subject: string | null ) =>
			outstanding.includes( subject ),
	};
}
