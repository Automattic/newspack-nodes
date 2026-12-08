/**
 * TriageView — the dead-letter queue of the selected consumer-family node, shown
 * inside the Inspector's wide Triage modal. It dispatches the hidden `dl_list` /
 * `dl_show` / `dl_requeue` / `dl_remove` / `dl_purge` commands at that node's
 * `:config` interpreter through `onAction`, and renders the `dl_list` page as a
 * table of dead-letter records carrying per-row View, Requeue and Remove
 * buttons. A row whose requeue returned lists its STATUS as `requeued`.
 *
 * Each verb mints its command FROM its OWN receiver node, so the reply lands
 * there and the addressing IS the correlation (ADR-7). One shared receiver would
 * hold one callback, and a `dl_show` dispatched while a `dl_list` was still in
 * flight would overwrite the callback waiting for the list.
 *
 * Every reply is read defensively, because it crosses the wire from a worker: a
 * refusal arrives as a TM_ERROR, and a success body can still lack the shape
 * it promises. Both belong in the status line rather than
 * thrown out of the dispatch that delivered them.
 */

import {
	Fragment,
	useCallback,
	useEffect,
	useRef,
	useState,
} from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import { CallbackNode } from '../../runtime/callback-node';
import { TYPE, VALUE, TM_ERROR, payloadOf } from '../../runtime/message';
import { formatMessageEnvelope } from '../../runtime/dumper-node';
import { formatLocalDateTime } from '@newspack-nodes/shared/utils/formatUtils';
import type { InspectorAction } from '../hooks/useGraphHandlers';
import './triage-view.scss';
import { isRecord } from '../../runtime/guards';

/** Runs on a dead-letter command's reply. */
type ReplyHandler = ( payload: unknown, isError: boolean ) => void;

/**
 * One `dl_list` row, as `deadletter_index_row()` writes it, with the status
 * a requeue or removal later set.
 */
interface DeadLetterRow {
	/** The record's `segment:offset:length` in the sidecar. */
	locator: string;
	/** Why it was quarantined. */
	reason: string;
	/** `requeued` once a requeue returned. */
	status?: string;
	/** Attempts made on it. */
	attempts: number;
	/** Unix seconds it was quarantined. */
	ts: number;
	/** The quarantined message's ID. */
	source: string;
}

/** A `dl_list` page, as the table reads it. */
interface DeadLetterPage {
	/** The page's rows. */
	rows: DeadLetterRow[];
	/** Every record still quarantined. */
	total: number;
	/** Segments the index does not cover. */
	unindexed: number;
	/** The reply was not a page. */
	malformed: boolean;
}

/** A command reply's status line. */
interface StatusLine {
	/** The reply text. */
	text: string;
	/** The reply was a refusal. */
	isError: boolean;
}

/** The open record panel. */
interface ShownRecord {
	/** The record's locator. */
	locator: string;
	/** The decoded `dl_show` reply. */
	record: Record< string, unknown >;
	/** The text the panel shows. */
	body: string;
}

/**
 * What the panel shows for a record.
 *
 * An `unparseable` record has no envelope of its own: poison_from_line() mints
 * a fresh TM_BYTESTREAM wrapper and puts the raw line in its VALUE, so the
 * VALUE *is* the whole original message and the wrapper is noise. Every other
 * reason preserves the real envelope, rendered by the Dumper exactly as the
 * REPL prints it — dl_show's keyed reply is regrouped into the positional
 * message it came from, so there is one message rendering, not two.
 *
 * @param record Decoded `dl_show` reply: `type`, `timestamp`, `from`, `to`,
 *               `id`, `key` and `value`.
 * @param reason Quarantine reason from the dl_list row.
 * @return Body text.
 */
function recordBody( record: Record< string, unknown >, reason: string ) {
	if ( 'unparseable' === reason ) {
		return String( record.value );
	}
	// Rebuilt as the positional array it was on disk (ADR-2), in field order.
	const ts = record.timestamp;
	return formatMessageEnvelope( [
		Number( record.type ),
		'number' === typeof ts ? ts : String( ts ?? '' ),
		String( record.from ?? '' ),
		String( record.to ?? '' ),
		String( record.id ?? '' ),
		String( record.key ?? '' ),
		record.value,
	] );
}

/**
 * Read a `dl_list` reply into the model the table renders.
 *
 * A payload that is not a page carrying a `rows` array sets `malformed`
 * instead of throwing, so a worker answering something unexpected costs the
 * operator a status line rather than the modal. `total` counts every record
 * still quarantined, not the rows in this page, which is what makes it the
 * badge number.
 *
 * @param payload The reply payload, the page object when the command
 *                succeeded.
 * @return The page, empty when the reply could not be read.
 */
function readList( payload: unknown ): DeadLetterPage {
	if ( ! isRecord( payload ) || ! Array.isArray( payload.rows ) ) {
		return { rows: [], total: 0, unindexed: 0, malformed: true };
	}
	return {
		rows: payload.rows,
		total: Number( payload.total ) || 0,
		unindexed: Number( payload.unindexed_segments ) || 0,
		malformed: false,
	};
}

/**
 * The Triage modal body: the node's quarantined records, over Refresh and a
 * two-click Purge.
 *
 * The table is fetched on mount, whenever the inspected node changes, and after
 * each mutating command — never on a timer. A dead-letter queue changes when a
 * message dies or an operator acts, and a background refetch would close the
 * record panel and disarm the purge confirmation under the hands of whoever
 * opened them.
 *
 * @param props The selected node and the action dispatcher.
 * @return The triage modal body.
 */
export default function TriageView( {
	node,
	onAction,
}: {
	/**
	 * The selected node; only `id` is read, as the command destination.
	 */
	node: { id: string };
	/** Console action dispatcher; without one no command leaves the page. */
	onAction?: InspectorAction;
} ) {
	// null = loading; else the parsed dl_list page.
	const [ data, setData ] = useState< DeadLetterPage | null >( null );
	// The last ok/error line from a command reply, { text, isError } or null.
	const [ status, setStatus ] = useState< StatusLine | null >( null );
	// Whether Purge is armed, waiting on its confirming second click.
	const [ confirmPurge, setConfirmPurge ] = useState( false );
	// The open record panel, { locator, record, body }, or null when closed.
	const [ shown, setShown ] = useState< ShownRecord | null >( null );
	// dl_show in flight; every View button is disabled until it replies.
	const [ viewPending, setViewPending ] = useState( false );
	// A requeue or remove in flight; row actions wait for the next dl_list.
	const [ settlePending, setSettlePending ] = useState( false );

	// The latest onAction, read at dispatch rather than captured per render.
	const onActionRef = useRef( onAction );
	onActionRef.current = onAction;
	// Drop reply callbacks that land after the modal closes (no stray refetch).
	const mountedRef = useRef( true );
	useEffect( () => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, [] );

	// One receiver node per verb; see the file header.
	const receiversRef = useRef<
		Record< string, { node: CallbackNode; onReply: ReplyHandler | null } >
	>( {} );
	/**
	 * The reply address for one verb, mounting its receiver on first use.
	 *
	 * The receiver is a `CallbackNode` named `_triage:<verb>`, and it reads the
	 * verb's current `onReply` at delivery rather than capturing one, so the
	 * callback that ran is always the one the latest dispatch installed.
	 *
	 * @param verb The dead-letter verb this receiver answers for.
	 * @return The receiver's node name, sent as the command's `replyTo`.
	 */
	const replyNodeFor = useCallback( ( verb: string ) => {
		const name = `_triage:${ verb }`;
		if ( ! receiversRef.current[ verb ] ) {
			const receiver = new CallbackNode( ( message ) => {
				const handler = receiversRef.current[ verb ]?.onReply;
				if ( ! handler || ! mountedRef.current ) {
					return;
				}
				handler(
					payloadOf( message[ VALUE ] ),
					!! ( message[ TYPE ] & TM_ERROR )
				);
			} );
			receiver.name = name;
			receiversRef.current[ verb ] = { node: receiver, onReply: null };
		}
		return name;
	}, [] );

	// Free the names, or the next modal's receiver throws a collision.
	useEffect(
		() => () => {
			Object.values( receiversRef.current || {} ).forEach( ( entry ) => {
				entry.node?.removeNode?.();
			} );
			receiversRef.current = {};
		},
		[]
	);

	/**
	 * Dispatch one dead-letter command at the node's `:config` interpreter.
	 *
	 * Reading `onAction` through its ref is what pins this callback's identity.
	 * The console hands down a fresh dispatcher on every poll, and a `runCommand`
	 * that changed with it would refetch the list on each one.
	 *
	 * @param verb    Verb name, `dl_list`, `dl_show`, `dl_requeue`,
	 *                `dl_remove` or `dl_purge`.
	 * @param args    The command's argument tokens; empty when it takes none.
	 * @param onReply Runs on the reply, unless the modal has closed.
	 */
	const runCommand = useCallback(
		( verb: string, args: string[], onReply: ReplyHandler ) => {
			const replyTo = replyNodeFor( verb );
			receiversRef.current[ verb ].onReply = onReply;
			onActionRef.current?.( 'invoke', node.id, {
				verb,
				kind: 'command',
				args,
				replyTo,
			} );
		},
		[ node.id, replyNodeFor ]
	);

	/**
	 * Refetch the page, dropping what the previous one anchored.
	 *
	 * An open record panel and an armed purge both belong to the page they were
	 * opened on: the panel's locator may no longer resolve, and a purge
	 * confirmed against a stale count is not the purge the operator agreed to.
	 * Its reply also frees the row actions a requeue or remove held.
	 */
	const refresh = useCallback( () => {
		setConfirmPurge( false );
		setShown( null );
		runCommand( 'dl_list', [], ( payload, isError ) => {
			setSettlePending( false );
			if ( isError ) {
				setStatus( { text: String( payload ?? '' ), isError: true } );
				return;
			}
			setData( readList( payload ) );
		} );
	}, [ runCommand ] );

	// A ref, so a re-created dispatcher cannot retrigger this fetch.
	const refreshRef = useRef( refresh );
	refreshRef.current = refresh;
	useEffect( () => {
		refreshRef.current();
	}, [ node.id ] );

	/**
	 * Open the record panel for one row, or report why it stayed closed.
	 *
	 * The body is formatted once here, not per render, so re-rendering the table
	 * never re-parses an envelope. `reason` rides in from the row because it
	 * decides what the panel shows — see `recordBody`.
	 *
	 * @param locator The record's `segment:offset:length` in the sidecar.
	 * @param reason  Quarantine reason from the row.
	 */
	const view = ( locator: string, reason: string ) => {
		setConfirmPurge( false );
		setViewPending( true );
		runCommand(
			'dl_show',
			[ `--locator=${ locator }` ],
			( payload, isError ) => {
				setViewPending( false );
				if ( isError ) {
					setStatus( {
						text: String( payload ?? '' ),
						isError: true,
					} );
					return;
				}
				if ( ! isRecord( payload ) ) {
					setStatus( {
						text: __(
							'The record came back in an unexpected shape.',
							'newspack-nodes'
						),
						isError: true,
					} );
					return;
				}
				setShown( {
					locator,
					record: payload,
					body: recordBody( payload, reason ),
				} );
			}
		);
	};

	/**
	 * Requeue or remove one record, then refetch.
	 *
	 * The status line takes the `ok:` line or the refusal alike. A requeued
	 * record stays put, so the refetched page lists it as `requeued`; a removed
	 * one leaves the page. Every row's action stays disabled until the
	 * refetched page lands, so neither a double-click nor the stale row can
	 * send a second command; Refresh is the way out when a reply is lost.
	 *
	 * @param verb    `dl_requeue` or `dl_remove`.
	 * @param locator The record's `segment:offset:length` in the sidecar.
	 */
	const settle = ( verb: string, locator: string ) => {
		setConfirmPurge( false );
		setSettlePending( true );
		runCommand(
			verb,
			[ `--locator=${ locator }` ],
			( payload, isError ) => {
				setStatus( { text: String( payload ?? '' ), isError } );
				refresh();
			}
		);
	};

	/**
	 * Arm the purge on the first click and send `dl_purge` on the second.
	 *
	 * `dl_purge` unlinks every dead-letter segment, so the confirmation lives in
	 * the button itself rather than a second modal over this one.
	 */
	const purge = () => {
		if ( ! confirmPurge ) {
			setConfirmPurge( true );
			return;
		}
		setConfirmPurge( false );
		runCommand( 'dl_purge', [], ( payload, isError ) => {
			setStatus( { text: String( payload ?? '' ), isError } );
			refresh();
		} );
	};

	const rows = data?.rows ?? [];
	const total = data?.total ?? 0;
	const unindexed = data?.unindexed ?? 0;
	const malformed = !! data?.malformed;
	const loading = null === data;

	return (
		<div className="triage-view" data-testid="triage-view">
			<div className="triage-view__header">
				<span className="triage-view__node">{ node.id }</span>
				<span className="triage-view__total">
					{ loading
						? __( 'Loading…', 'newspack-nodes' )
						: sprintf(
								// translators: %d: number of quarantined records.
								__( '%d quarantined', 'newspack-nodes' ),
								total
						  ) }
				</span>
				{ unindexed > 0 && (
					<span className="triage-view__unindexed">
						{ sprintf(
							// translators: %d: count of records predating indexing.
							__(
								'%d older records predate indexing — replay via wp nodes ingest',
								'newspack-nodes'
							),
							unindexed
						) }
					</span>
				) }
			</div>

			{ malformed && (
				<div className="newspack-nodes-status triage-view__status is-error">
					{ __(
						'Could not read the dead-letter queue.',
						'newspack-nodes'
					) }
				</div>
			) }

			{ status && (
				<div
					className={ `newspack-nodes-status triage-view__status${
						status.isError ? ' is-error' : ''
					}` }
				>
					{ status.text }
				</div>
			) }

			{ ! loading && ! malformed && 0 === rows.length && (
				<div className="newspack-nodes-empty-state triage-view__empty">
					{ __( 'No quarantined records.', 'newspack-nodes' ) }
				</div>
			) }

			{ rows.length > 0 && (
				<div
					className="triage-view__records"
					data-testid="triage-records"
				>
					<table
						className="newspack-nodes-table nodes-runtime__grid triage-view__grid"
						data-testid="triage-grid"
					>
						<thead>
							<tr>
								<th className="nodes-runtime__th">
									{ __( 'TIME', 'newspack-nodes' ) }
								</th>
								<th className="nodes-runtime__th">
									{ __( 'REASON', 'newspack-nodes' ) }
								</th>
								<th className="nodes-runtime__th">
									{ __( 'STATUS', 'newspack-nodes' ) }
								</th>
								<th className="nodes-runtime__th">
									{ __( 'ATTEMPTS', 'newspack-nodes' ) }
								</th>
								<th className="nodes-runtime__th">
									{ __( 'SOURCE', 'newspack-nodes' ) }
								</th>
								<th className="nodes-runtime__th">
									{ __( 'LOCATOR', 'newspack-nodes' ) }
								</th>
								<th className="nodes-runtime__th" />
							</tr>
						</thead>
						<tbody>
							{ rows.map( ( r, i ) => (
								<Fragment key={ r.locator ?? i }>
									<tr className="nodes-runtime__row">
										<td className="nodes-runtime__td">
											{ formatLocalDateTime( r.ts ) }
										</td>
										<td className="nodes-runtime__td">
											{ r.reason }
										</td>
										<td className="nodes-runtime__td">
											{ r.status }
										</td>
										<td className="nodes-runtime__td">
											{ r.attempts }
										</td>
										<td className="nodes-runtime__td">
											{ r.source }
										</td>
										<td className="nodes-runtime__td">
											<code>{ r.locator }</code>
										</td>
										<td className="nodes-runtime__td">
											<button
												type="button"
												className="button is-compact"
												disabled={ viewPending }
												onClick={ () =>
													shown?.locator === r.locator
														? setShown( null )
														: view(
																r.locator,
																r.reason
														  )
												}
											>
												{ shown?.locator === r.locator
													? __(
															'Hide',
															'newspack-nodes'
													  )
													: __(
															'View',
															'newspack-nodes'
													  ) }
											</button>
											<button
												type="button"
												className="button is-compact"
												disabled={ settlePending }
												onClick={ () =>
													settle(
														'dl_requeue',
														r.locator
													)
												}
											>
												{ __(
													'Requeue',
													'newspack-nodes'
												) }
											</button>
											<button
												type="button"
												className="button is-compact"
												disabled={ settlePending }
												onClick={ () =>
													settle(
														'dl_remove',
														r.locator
													)
												}
											>
												{ __(
													'Remove',
													'newspack-nodes'
												) }
											</button>
										</td>
									</tr>
									{ shown?.locator === r.locator && (
										<tr className="nodes-runtime__row triage-view__record-row">
											<td
												className="nodes-runtime__td"
												colSpan={ 7 }
											>
												<pre
													className="triage-view__record"
													data-testid="triage-record"
												>
													{ shown.body }
												</pre>
											</td>
										</tr>
									) }
								</Fragment>
							) ) }
						</tbody>
					</table>
				</div>
			) }

			<div className="triage-view__footer">
				<button
					type="button"
					className="button is-compact"
					onClick={ refresh }
				>
					{ __( 'Refresh', 'newspack-nodes' ) }
				</button>
				<button
					type="button"
					className={ `button is-compact${
						confirmPurge ? ' is-danger' : ''
					}` }
					onClick={ purge }
				>
					{ confirmPurge
						? __( 'Confirm purge', 'newspack-nodes' )
						: __( 'Purge', 'newspack-nodes' ) }
				</button>
			</div>
		</div>
	);
}
