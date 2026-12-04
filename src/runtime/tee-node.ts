import { Node } from './node';
import type { NodeSchemaRecord } from './node';
import { TO } from './message';
import type { Message } from './message';
import { attemptEach, raise } from './failures';

/**
 * TeeNode — fan-out: every connected target gets its own copy of each message.
 * Browser counterpart of PHP `Newspack_Nodes\Tee_Node`.
 *
 * `target` holds a LIST here rather than the base class's single path, which is
 * what makes `connectNode` append instead of replace. Each copy is addressed
 * to `<target>/<TO>` — bare `<target>` when TO is empty — so a fan-out can sit
 * mid-path and each branch still routes down whatever path remains.
 *
 * Tee forwards no original and consumes nothing: every TYPE fans out, and a
 * message that finds no live target stops here. A graph that needs the original
 * to carry on past the fan-out uses `TapNode`.
 *
 * Fan-out follows CONNECT order, and that is contractual: a consumer may
 * depend on an earlier target having been fully delivered — synchronously,
 * through Router — before a later one is. `addSliceFetcher` does exactly that,
 * fanning a reply to the view before the Fetcher that settles the ask.
 *
 * Targets are pruned on every fill against THIS node's registry, by their FIRST
 * path segment: a draft graph's nodes are invisible to any other registry, so
 * resolving elsewhere would read every edge as dead and drop it, and a
 * path-shaped target lives as long as its head node does. Every live target is
 * attempted whatever an earlier one threw, so one broken branch cannot silence
 * the others, and everything caught is raised after the last, as the PHP twin
 * raises it (ADR-14): a failed branch is for the caller to see, never a log line.
 */
export class TeeNode extends Node {
	/** The fan-out list. */
	declare target: string[];

	/**
	 * Start from an empty target list — the fan-out shape `connectNode` appends
	 * to, in place of the base class's single target path.
	 */
	constructor() {
		super();
		this.target = [];
	}

	/**
	 * Copy the message to every live target, addressing each copy so Router
	 * carries it down the rest of the path.
	 *
	 * The incoming message is left alone and each target gets an array of its
	 * own, so one branch's TO cannot reach the next; the copy is shallow, so a
	 * struct VALUE is still shared between branches. The counter records
	 * messages filled, not copies emitted — what `dump_metadata` reports.
	 *
	 * @param  message The 7-field positional message, read but not rewritten.
	 * @throws {Error} When a live target exists and the node has no sink, or
	 *                 what the targets threw.
	 */
	fill( message: Message ): void {
		this.counter++;
		const to = message[ TO ];
		const alive = this.liveTargets();
		if ( 0 === alive.length ) {
			return;
		}
		const sink = this.sink;
		if ( ! sink ) {
			throw new Error( 'fill requires a wired sink' );
		}
		raise(
			attemptEach( alive, ( t ) => {
				const copy: Message = [ ...message ];
				copy[ TO ] = '' === to ? t : `${ t }/${ to }`;
				sink.fill( copy );
			} )
		);
	}

	/**
	 * The fan-out list, pruned in place of every target whose HEAD node has left
	 * THIS registry — a draft graph's nodes are invisible to any other, so
	 * resolving elsewhere would drop every edge.
	 *
	 * @return The targets still alive, in connect order.
	 */
	liveTargets(): string[] {
		this.target = this.target.filter(
			( t ) => null !== this.registry.node( t.split( '/' )[ 0 ] )
		);
		return this.target;
	}

	/**
	 * Append a fan-out target. A repeat connect is ignored, so re-wiring an
	 * existing edge cannot deliver to that target twice.
	 *
	 * @param owner Node name or path each message is copied to.
	 */
	connectNode( owner: string ): void {
		if ( ! this.target.includes( owner ) ) {
			this.target.push( owner );
		}
	}

	/**
	 * Drop one fan-out target and leave the rest connected, or clear every
	 * target for an empty `target`, as PHP `Fanout_Targets::disconnect_node`
	 * does.
	 *
	 * @param target Target path to remove; empty clears the list.
	 */
	disconnectNode( target = '' ): void {
		this.target =
			'' === target ? [] : this.target.filter( ( t ) => t !== target );
	}

	/** Tear down as the base does, leaving the fan-out list empty. */
	removeNode(): void {
		super.removeNode();
		this.target = [];
	}

	/**
	 * Console-palette entry: a routing primitive with no positional arguments —
	 * targets arrive through `connectNode`, so an operator types none of them,
	 * and Tee declares no commands. The two port flags are what the canvas draws.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Routing',
			description:
				'Fan-out: copies each message to multiple targets via Router.',
			arguments: [],
			commands: [],
			accepts_fill: true,
			has_target: true,
		};
	}
}
