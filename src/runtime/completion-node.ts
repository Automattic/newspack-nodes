/**
 * The `_completion` node: turns a tab-completion reply into the candidate list
 * the REPL input completes against.
 *
 * `useCompletion` mints the `help` / `ls` query on this node, so FROM is
 * `_completion`, the interpreter answers TO=FROM, and `_router` peels that name
 * and delivers here — the addressing is the correlation (ADR-7), and nothing
 * keys off KEY. `KEY='completion'` belongs to the REQUEST instead: it is what
 * makes `help` and `ls` answer with a bare newline-separated candidate list
 * rather than their tabulated human output. `fill()` splits that payload and
 * publishes `{ candidates, seq }` on the `candidates` field, which the input
 * reads through `useNodeField( '_completion', isCompletionNode, 'candidates' )`.
 */

import { Node } from './node';
import type { NodeSchemaRecord } from './node';
import { ReactBridge } from './react-bridge';
import { VALUE, payloadOf } from './message';
import type { Message } from './message';

/**
 * Longest common prefix of a list of strings — what the first Tab extends the
 * input to, so completion stops where the candidates stop agreeing.
 *
 * @param strings Candidate strings.
 * @return The longest prefix shared by every string ('' when they share none).
 */
export function longestCommonPrefix( strings: string[] ): string {
	if ( ! strings || 0 === strings.length ) {
		return '';
	}
	let prefix = strings[ 0 ];
	for ( let i = 1; i < strings.length; i++ ) {
		const s = strings[ i ];
		let j = 0;
		while ( j < prefix.length && j < s.length && prefix[ j ] === s[ j ] ) {
			j++;
		}
		prefix = prefix.slice( 0, j );
		if ( '' === prefix ) {
			break;
		}
	}
	return prefix;
}

/**
 * Lay candidates out as a single space-padded line whose columns align when the
 * transcript reflows: each candidate is padded to the longest candidate's width
 * and joined with a 2-space gap, so wrapping at whitespace (see the
 * `.topology-repl__entry` CSS — `overflow-wrap`, not `break-all`) lands every
 * column on a fixed character grid. The in-browser, panel-width-responsive
 * equivalent of the interpreter's tabulate() (the PHP / Tachikoma `help` grid).
 *
 * @param candidates The candidates to lay out; an empty or absent list yields
 *                   ''.
 * @return The aligned, gap-joined row (no trailing padding).
 */
export function tabulateCandidates( candidates: string[] ): string {
	const list = candidates || [];
	if ( 0 === list.length ) {
		return '';
	}
	const width = Math.max( ...list.map( ( c ) => c.length ) );
	return list
		.map( ( c ) => c.padEnd( width ) )
		.join( '  ' )
		.replace( /\s+$/, '' );
}

/**
 * Owns the `candidates` field the REPL input subscribes to, and the `seq`
 * stamped on every publication.
 *
 * `ReplFooter` records the `seq` it applied and acts only on a newer one, so a
 * second Tab on the same token completes again even though the candidate list
 * is identical, while a re-render over the reply it already applied does not.
 */
export class CompletionNode extends ReactBridge( Node ) {
	/** The last reply's candidates: every verb or node name that matched. */
	static dumpOmits = [ 'candidates' ];

	/**
	 * The last reply's candidates and its sequence number, null before the
	 * first.
	 */
	declare candidates: { candidates: string[]; seq: number } | null;

	/**
	 * Opens the `candidates` registration slot.
	 * `nodeSchema()` declares no `registrations`, so `seedRegistrations()` opens
	 * nothing, and `register()` refuses an unseeded event: seeding here is
	 * what lets a `register` command subscribe to the channel. The React hook needs
	 * no help — `useNodeEvent()` declares the event it subscribes to.
	 */
	constructor() {
		super();
		this.registrations.candidates = {};
		this.candidates = null;
	}

	/**
	 * Publish the candidates carried by a completion reply. The reply VALUE is
	 * either the bare newline-separated candidate text or a `{ name, payload }`
	 * envelope whose payload holds it; blank lines are dropped, and a shape that
	 * is neither publishes an empty list rather than throwing on the delivery
	 * path.
	 *
	 * @param message The 7-field positional message.
	 */
	fill( message: Message ): void {
		this.counter++;
		const payload = payloadOf( message[ VALUE ] );
		const text = typeof payload === 'string' ? payload : '';
		const candidates = text
			.split( '\n' )
			.map( ( line ) => line.trim() )
			.filter( ( line ) => '' !== line );
		this.setField( 'candidates', {
			candidates,
			seq: ( this.candidates?.seq ?? 0 ) + 1,
		} );
	}

	/**
	 * Console-palette entry. Hidden because the REPL graph wires this node
	 * itself; it takes no arguments and exposes no commands.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description: 'Receives tab-completion reply; publishes candidates.',
			// A terminal: candidates leave through a field, not a sink.
			has_target: false,
			arguments: [],
			commands: [],
		};
	}
}
