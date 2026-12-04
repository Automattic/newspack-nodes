import {
	CommandInterpreterNode,
	FetcherNode,
	TeeNode,
} from '@newspack-nodes/runtime';
import { CurrentNode } from '../nodes/current-node';

import type { Node, NodeClassOrName } from '../../runtime/node';

CommandInterpreterNode.registerNodeClasses( { Current: CurrentNode } );

/** The transform node a slice inserts between its receiver Tee and its view. */
interface SliceTransform {
	/** Node name to register it under. */
	name: string;
	/** Its class, or its registered name (ADR-16). */
	nodeClass: NodeClassOrName;
	/** Constructor argument tokens. */
	args?: string[];
	/** Its own control origin, for a transform its dashboard drives directly. */
	controlFrom?: string;
}

/**
 * addSliceFetcher — wire ONE dashboard slice in one call.
 *
 *   tee ─> <fetcher> (Fetcher) ─> <target>            the tick fans out to it
 *   <receiver> (Tee) ─> <receiver>:current
 *                       ─> [<transform> ─>] <view>    the reply routes back here
 *                    ─> <fetcher>                     …and settles the ask
 *
 * A Fetcher emits its ONE configured command (`<receiver> <command>`) toward
 * `target` (`<group>:shell/_http/<ci>`); the server CI replies
 * `TO = FROM = receiver`, so the reply lands on the receiver `Tee`, which fans
 * it to the view node — an independent reply path per slice, nothing crossing
 * and nothing to correlate (ADR-7). The optional `transform` slot drops a
 * Hook/Callback/Counter node onto the receiver-Tee → view edge so a per-slice
 * merge/dedup lands on a graph edge, not inside the view.
 *
 * The receiver fans the reply back to the Fetcher too, which is what settles the
 * ask so the next tick may make a new one — the view cannot do it, because a
 * transform that drops an unchanged reply means the view never hears about it.
 * The Fetcher goes LAST, after the view: a consumer that acts once per ANSWER
 * asks `answers()` as the reply renders, and a settled ask is gone by then. A
 * Tee fans out in CONNECT order, and that order is contractual — which is what
 * makes LAST mean last.
 *
 * Every reply first meets the slice's gate, a `CurrentNode` named
 * `<receiver>:current`, which passes only the answer to a standing ask and
 * sends a refusal to the view itself.
 *
 * Pair it with `useBatchedPoll`, whose `build` calls this once per slice and
 * which owns the group Tap, `_http`, Timer and lock-flush boilerplate.
 *
 * @param interpreter       The mounted CommandInterpreter node.
 * @param slice
 * @param slice.fetcher     Fetcher node name (`<subject>:fetch`).
 * @param slice.receiver    Receiver Tee name (`<subject>:in`); the reply routes back here (Fetcher FROM).
 * @param slice.command     The verb the Fetcher sends.
 * @param slice.view        View node name (`<subject>:view`).
 * @param slice.viewClass   The view node's class, or its registered name. Hand the CLASS when you have it: the name map is a per-bundle static, so a station tab building its graph through another bundle's interpreter cannot resolve a name its own bundle registered (ADR-16).
 * @param slice.tee         The node the tick fans out from. A Tee for a slice hanging off a shared poll; a Timer for one that owns its own cadence, as the URL-detail modal does. All this needs is `connectNode`, which both carry — declaring the Tee alone refuses the second shape the toolkit was built for.
 * @param slice.target      Egress path the Fetcher targets, `egressPath( group, ci )`; the mount building this slice claims the group's Tap from it.
 * @param slice.controlFrom Control origin for a view that takes local controls: the FROM its dashboard mints under. Omitted for the majority, whose view class owns no control path — stamping every view plants an inert field on them, and the wrong name on any view whose controls come from its transform rather than itself.
 * @param slice.transform   Node inserted on the gate → view edge.
 * @param slice.argsFn      Fire-time getter assigned to the Fetcher's `command_args`, so each tick emits live, UI-state-driven args (filter / sort / page) without re-wiring the graph. A null return sends nothing that tick.
 * @return The receiver Tee name.
 */
export function addSliceFetcher(
	interpreter: CommandInterpreterNode,
	{
		fetcher,
		receiver,
		command,
		view,
		viewClass,
		controlFrom,
		tee,
		target,
		transform,
		argsFn,
	}: {
		fetcher: string;
		receiver: string;
		command: string;
		view: string;
		viewClass: NodeClassOrName;
		tee: Pick< Node, 'connectNode' >;
		target: string;
		controlFrom?: string;
		transform?: SliceTransform;
		argsFn?: Extract< FetcherNode[ 'command_args' ], () => unknown >;
	}
): string {
	// Fetcher: turns the tick into ONE command (FROM=receiver) at the egress.
	const f = interpreter.makeNode( FetcherNode, fetcher, [
		receiver,
		command,
	] );
	// A getter makes the Fetcher emit live args each tick, else static (empty).
	if ( argsFn ) {
		f.command_args = argsFn;
	}
	f.connectNode( target );
	tee.connectNode( fetcher );

	// Receiver Tee: reply routes back here, then fans to view (or transform).
	const recv = interpreter.makeNode( TeeNode, receiver );
	const gate = `${ receiver }:current`;
	interpreter
		.makeNode( CurrentNode, gate, [ fetcher, view ] )
		.connectNode( transform?.name ?? view );
	if ( transform ) {
		const t: Node & { controlFrom?: string } = interpreter.makeNode(
			transform.nodeClass,
			transform.name,
			transform.args || []
		);
		t.connectNode( view );
		if ( undefined !== transform.controlFrom ) {
			t.controlFrom = transform.controlFrom;
		}
	}
	// The Fetcher goes LAST: the ask must still stand while the reply renders.
	for ( const next of [ gate, fetcher ] ) {
		recv.connectNode( next );
	}
	const v: Node & { controlFrom?: string } = interpreter.makeNode(
		viewClass,
		view
	);
	if ( undefined !== controlFrom ) {
		v.controlFrom = controlFrom;
	}

	return receiver;
}
