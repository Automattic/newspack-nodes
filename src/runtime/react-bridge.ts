/**
 * `ReactBridge` — what a node takes on when React reads its structured
 * output: a view model, the transcript, the metadata tree.
 *
 * `Node` is the Tachikoma port, and neither PHP's `Node` nor Tachikoma's holds
 * structured output for a UI, so the two pieces that serve one live here
 * instead. `setField()` publishes a field and announces it for
 * `useNodeField()`; `dumpOmits` names the bulk fields `dump_node` leaves out,
 * which would otherwise bury the node's state under its payload.
 *
 * Mix it in once, at the highest class that publishes a field: a subclass of a
 * bridged class inherits both.
 */

import type { Node } from './node';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TS2545: a mixin's base takes any[]
type NodeBase = new ( ...args: any[] ) => Node;

/** One level of a node class's prototype chain. */
interface DumpOmitsLevel extends Function {
	/** The bulk fields this level adds to what `dump_node` leaves out. */
	dumpOmits?: string[];
}

/**
 * Every field `dump_node` leaves out for a class: each level's own
 * `dumpOmits`, merged down the prototype chain, so a class lists only the bulk
 * it adds.
 *
 * @param ctor The node's class; each level may declare `dumpOmits`.
 * @return The fields to leave out.
 */
function dumpOmitsOf( ctor: DumpOmitsLevel ): Set< string > {
	const omits = new Set< string >();
	for (
		let level = ctor;
		level && level !== Function.prototype;
		level = Object.getPrototypeOf( level )
	) {
		if ( Object.hasOwn( level, 'dumpOmits' ) ) {
			level.dumpOmits?.forEach( ( field ) => omits.add( field ) );
		}
	}
	return omits;
}

/**
 * Mix the React bridge into a node class.
 *
 * @param Base The node class to extend; the result adds `setField()` and
 *             `dumpOmits` support.
 */
export const ReactBridge = < T extends NodeBase >( Base: T ) =>
	class extends Base {
		/**
		 * Replace a structured field and announce it. The announcement carries
		 * no payload — TM_INFO carries strings, so the object never reaches a
		 * node-name listener — and a listener reads the field off the node.
		 *
		 * @param field Field name, and the pre-declared event it notifies.
		 * @param value The field's new value.
		 */
		setField( field: string, value: unknown ): void {
			Reflect.set( this, field, value );
			this.notify( field );
		}

		/**
		 * `Node.dumpNode()`, leaving out every field the class chain names in
		 * `dumpOmits` — unread, so a ring or a transcript is never copied —
		 * except one `keys` asks for, which `dump_node <name> <key>` returns
		 * whole.
		 *
		 * @param options Snapshot options.
		 * @return Field names to their displayable values.
		 */
		dumpNode( {
			keys = [],
			skip = new Set(),
		}: {
			/** Fields asked for by name. */
			keys?: string[];
			/** Further fields to leave out. */
			skip?: Set< string >;
		} = {} ) {
			const omits = dumpOmitsOf( this.constructor );
			keys.forEach( ( key ) => omits.delete( key ) );
			skip.forEach( ( key ) => omits.add( key ) );
			return super.dumpNode( { skip: omits } );
		}
	};
