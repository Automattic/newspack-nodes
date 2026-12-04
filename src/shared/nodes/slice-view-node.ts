import {
	CommandInterpreterNode,
	Node,
	ReactBridge,
	TYPE,
	VALUE,
	TM_ERROR,
	isRecord,
	kindGuard,
	payloadOf,
} from '@newspack-nodes/runtime';
import { errorMessage } from '../errorMessage';
import { isControl } from '../helpers/controlMsg';
import type { Message } from '../../runtime/message';
import type { NodeSchemaRecord } from '../../runtime/node';

/** A control a slice view applies: `action` picks it, `error` says why. */
interface SliceControl {
	action?: string;
	error?: string;
}

/**
 * Whether a value is a control `SliceViewNode._control()` applies.
 *
 * @param value A control message's VALUE.
 * @return True when it is a record whose `action` and `error`, where present, are strings.
 */
export function isSliceControl( value: unknown ): value is SliceControl {
	return (
		isRecord( value ) &&
		( undefined === value.action || 'string' === typeof value.action ) &&
		( undefined === value.error || 'string' === typeof value.error )
	);
}

/** A slice view's declaration: its empty model, and how a reply maps onto it. */
interface SliceViewDeclaration {
	empty: object;
	parse?: ( payload: unknown ) => object | null;
	description?: string;
}

/**
 * SliceViewNode — the thin per-widget view-node base a dashboard's slice views
 * extend. Each subclass owns ONE slice of a model and nothing else: its
 * `fill()` parses its own command reply into that slice and publishes it on
 * the `view` field with `setField()` for a small React widget
 * (`useNodeField`). The field IS the current slice, so a widget mounting
 * after the reply landed reads it instead of waiting out a poll interval.
 *
 * A slice reply lands on its own view and never touches a sibling slice — that
 * decomposition is the whole point. Neither failure mode blanks the widget: a
 * TM_ERROR keeps the slice already on screen and adds `error` (clearing
 * `loading`, so nothing spins forever on a transient failure), and an
 * unparseable payload keeps the prior slice untouched.
 *
 * Subclasses supply only `emptySlice()` — the shaped-but-empty model so a render
 * before the first reply is valid.
 *
 * A dashboard that drives its own slice — a modal opening, closing, or refusing
 * a bad id — sets `controlFrom` and fills `loading` / `clear` / `error`
 * controls straight in. A control is recognised by WHO SENT IT, never by what
 * its payload looks like: a reply carrying an `action` field is still a reply.
 *
 * A slice, and only a slice. A command somebody awaits is minted from its own node
 * and its reply is addressed there (ADR-7), so nothing that lands here needs
 * telling apart from anything else that lands here.
 *
 * Most views need nothing but an empty model and a guard-then-map parse, which
 * is a DECLARATION: see `sliceView()` below. Subclass only for a view that owns
 * more than its slice — its own `fill()`, a timer, a teardown.
 */
export class SliceViewNode extends ReactBridge( Node ) {
	/** The slice on screen: a command's whole reply, bulk that buries the state. */
	static dumpOmits = [ 'view' ];

	/** The slice on screen; each change assigns a new object. */
	declare view: object;

	/**
	 * The status fields THIS shape declares, at their settled values. A
	 * parsed reply rebuilds the model from these plus the slice, so the
	 * spinner and the error of the tick before it cannot outlive it.
	 * Which fields exist is fixed per class, so read them once.
	 */
	declare settled: { loading?: false; error?: null };

	/**
	 * FROM of whoever drives this view's controls; unset means nobody
	 * does, and then nothing arriving can pass for a control. A dashboard
	 * that drives its own slice assigns it after `makeNode`.
	 */
	declare controlFrom: string;

	/**
	 * Holds `emptySlice()` from the start, so a widget rendering before the
	 * first reply arrives reads a shaped model rather than nothing.
	 */
	constructor() {
		super();
		this.view = this.emptySlice();
		this.settled = {};
		if ( 'loading' in this.view ) {
			this.settled.loading = false;
		}
		if ( 'error' in this.view ) {
			this.settled.error = null;
		}
		this.controlFrom = '';
	}

	/**
	 * Route one arriving message: a control from `controlFrom` runs through
	 * `_control()`, a TM_ERROR becomes a slice error, and anything else is
	 * this slice's own command reply, parsed into `view` and announced.
	 *
	 * The origin decides the first branch, the TYPE flag the second. A control
	 * is recognised by WHO SENT IT — ADR-7 addressing, applied to controls —
	 * and the TM_ERROR test precedes the parse because a transport refusal
	 * arrives as a bare STRING VALUE rather than the object a command answers
	 * with.
	 *
	 * A TM_ERROR reply keeps the slice already on screen and adds `error`,
	 * clearing `loading` — a transient failure must neither blank a working
	 * widget nor leave it spinning. A non-error reply whose payload will not
	 * parse leaves the prior slice in place for the same reason. One that
	 * parses replaces the model with `settled` plus the new slice, which is
	 * what retires the previous tick's spinner and error.
	 *
	 * @param message The 7-field positional message.
	 */
	fill( message: Message ): void {
		// Terminal node (no sink): count here for the overlay's throughput.
		this.counter += 1;
		const value = message[ VALUE ];
		// ORIGIN first: only the declared driver can send a control.
		if ( isControl( this, message ) ) {
			this._control( isSliceControl( value ) ? value : null );
			return;
		}
		// TM_ERROR FIRST: may arrive as a bare STRING VALUE, not an object.
		if ( 0 !== ( ( message[ TYPE ] || 0 ) & TM_ERROR ) ) {
			const payload = payloadOf( value );
			this.setField( 'view', {
				...this.view,
				error: errorMessage( payload ),
				loading: false,
			} );
			return;
		}
		// Non-error: only an object VALUE carries a parseable slice.
		if ( ! isRecord( value ) ) {
			return;
		}
		const slice = this._parse( value.payload );
		if ( null !== slice ) {
			this.setField( 'view', { ...this.settled, ...slice } );
		}
	}

	/**
	 * Apply one control action: `loading` flips the spinner and clears the error
	 * while keeping the data on screen, `clear` resets to the empty slice, and
	 * `error` surfaces a caller-side failure without blanking the data. Each
	 * publishes the new model; an unrecognised action publishes nothing.
	 *
	 * Subclasses handle their own actions first and defer the rest here with
	 * `super._control( value )`.
	 *
	 * @param value The control payload: `action` picks the control, `error` carries the caller's message. An unrecognised or absent action is a no-op.
	 */
	_control( value: SliceControl | null ): void {
		if ( ! value ) {
			return;
		}
		const { action } = value;
		if ( 'loading' === action ) {
			this.setField( 'view', {
				...this.view,
				loading: true,
				error: null,
			} );
		} else if ( 'clear' === action ) {
			this.setField( 'view', this.emptySlice() );
		} else if ( 'error' === action ) {
			this.setField( 'view', {
				...this.view,
				loading: false,
				error: value.error || errorMessage( null ),
			} );
		}
	}

	/**
	 * The shaped-but-empty slice — what a widget renders before the first reply
	 * lands. Subclasses override it with their own fields; the base returns
	 * nothing to render.
	 *
	 * @return Empty render model.
	 */
	emptySlice(): object {
		return {};
	}

	/**
	 * Parse a slice command's reply payload into the slice this view publishes.
	 * The command answers a struct, so the base takes an object payload as the
	 * slice itself. Subclasses override it to reshape that struct.
	 *
	 * Report a payload you cannot use by returning null, never by throwing:
	 * `fill()` runs synchronously in the drain and the Router dispatches it
	 * with no per-message try/catch, so a throw aborts the whole turn that
	 * delivered the reply.
	 *
	 * @param payload The reply VALUE's `payload` field.
	 * @return The slice, or null to keep the prior one.
	 */
	_parse( payload: unknown ): object | null {
		return payload && 'object' === typeof payload ? payload : null;
	}

	/**
	 * Console-palette entry. Hidden because a dashboard wires its slice views
	 * itself, and terminal — a view settles its reply, so it has no target.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description: 'Owns one dashboard slice for its React widget.',
			registrations: [ 'view' ],
			arguments: [],
			commands: [],
			has_target: false,
		};
	}
}

/**
 * The guard telling a slice view from any other node. Every slice view holds
 * the same members, so it tells the family, never one declaration.
 */
export const isSliceViewNode = kindGuard< SliceViewNode >( 'settled' );

/**
 * Whether a slice view's model carries `key`, a field its declaration's empty
 * model declares. The node name a caller reads decides whose model this is;
 * the key confirms a view stands and its model has that field, and narrows
 * the model to `M`.
 *
 * @param view The view's model, undefined until a view stands.
 * @param key  A field the declaration's empty model holds.
 * @return Whether the model holds it.
 */
export function holdsSlice< M extends object >(
	view: object | undefined,
	key: keyof M & string
): view is M {
	return undefined !== view && key in view;
}

/**
 * Declare a slice view: its empty model, and how a reply maps onto it.
 *
 * A view whose whole content is an empty-model literal and a guard-then-map
 * parse is a declaration rather than a class, so this returns the class those
 * two values imply and a dashboard keeps its views together in one file.
 *
 * @param o             The declaration.
 * @param o.empty       The shaped-but-empty model, copied per node.
 * @param o.parse       Maps a reply onto the model; null keeps the model already on screen. Omit it for a view whose object reply IS its slice.
 * @param o.description Overrides the palette description.
 * @return The view class.
 */
export function sliceView( {
	empty,
	parse,
	description,
}: SliceViewDeclaration ): typeof SliceViewNode {
	const View = class extends SliceViewNode {
		/**
		 * A fresh copy per node, because every view this declaration builds
		 * closes over the one `empty` literal: handing that literal out would
		 * surface one view's mutation in the next.
		 *
		 * @return The declared empty model.
		 */
		emptySlice(): object {
			return { ...empty };
		}
		/**
		 * The base schema, carrying the declared description when there is
		 * one — the palette entry is all a declaration can restate.
		 *
		 * @return The node schema.
		 */
		static nodeSchema(): NodeSchemaRecord {
			const schema = super.nodeSchema();
			return description ? { ...schema, description } : schema;
		}
	};
	// With no declared `parse`, the base takes an object payload whole.
	if ( parse ) {
		View.prototype._parse = parse;
	}
	return View;
}

/**
 * Declare a dashboard's slice views and register them under their make_node
 * names, which is what a `viewClass` given as a NAME resolves against.
 *
 * The returned map is the other half: `includeNodes` is a per-bundle static,
 * so a tab mounted against another bundle's interpreter hands `makeNode` the
 * class from here rather than a name that bundle never registered (ADR-16).
 *
 * @param views Name to `sliceView()` declaration.
 * @return The classes, by name.
 */
export function registerSliceViews(
	views: Record< string, SliceViewDeclaration >
): Record< string, typeof SliceViewNode > {
	const classes = Object.fromEntries(
		Object.entries( views ).map( ( [ name, spec ] ) => [
			name,
			sliceView( spec ),
		] )
	);
	CommandInterpreterNode.registerNodeClasses( classes );
	return classes;
}
