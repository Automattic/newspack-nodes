/**
 * The force graph's gestures: what a press, a drag, a wheel and a pinch do to
 * its view, its layout and its host. `keys.ts` holds the keys.
 *
 * One listener of each kind on the svg reads what it landed on from the
 * element's datum, and finds that in the engine's model, which may be ahead
 * of the drawing. d3's drag moves a body by mouse or touch. d3's zoom holds
 * the view: it answers a mouse or a touch on the canvas itself, and a wheel, a
 * key and a gesture event move it by steps here.
 *
 * A drag, a zoom by pointer and a run of steps, which ends after a pause, may
 * overlap. While any of them lasts the layout and the fit are held.
 */

import { useCallback, useEffect, useRef } from '@wordpress/element';
import { drag, pointer, select, zoom, zoomTransform } from 'd3';
import {
	ZOOM_STEP,
	createWheelStream,
	wheelNotches,
} from '../utils/wheelGesture';
import { BLOCK } from './drawing';
import { NEAR_ZOOM, TEXT_ZOOM, ZOOM_RANGE, fitOf } from './fit';
import { bindKeys, hasSelection } from './keys';
import type { ZoomTransform } from 'd3';
import type { MutableRefObject, RefObject } from 'react';
import type { ForceGraphProps, Stage } from './ForceGraph';
import type { Body, Link } from './model';

/** Pixels of travel a press may make before it is a drag. */
const PRESS_SLACK = 2;

/** Pixels of travel that take the view out of its fit. */
const FIT_SLACK = 5;

/** Milliseconds without a step that end a run of them. */
const STEP_GAP_MS = 150;

/** The part a line that takes no press is. */
const MUTE_LINK = 'link:not(.is-pressable)';

/** What the gestures of a force graph's svg answer to. */
interface Gestures {
	/** Fit the view, unless the reader left the fit or a gesture is under way. */
	follow: () => void;
	/** Fit the view, and keep it fitted, at the end of any drag or zoom under way. */
	refit: () => void;
	/** Take back the pause of the reader. */
	resume: () => void;
	/** Let go of what the model or the document no longer holds. */
	prune: () => void;
	/** Stop listening, for good. */
	unbind: () => void;
}

/** What may hold the layout and the fit. */
type Holder = 'drag' | 'zoom' | 'steps';

/** What a drag takes hold of, as d3 hands it each event. */
interface Subject {
	/** The body pressed. */
	body: Body;
	/** Where the press began. */
	x: number;
	/** Where the press began. */
	y: number;
}

/** A body a press has hold of. */
interface Grab {
	/** The body. */
	body: Body;
	/** Where the press began, on the canvas. */
	start: [ number, number ];
	/** Where it is now, in the graph's own units. */
	at: [ number, number ];
	/** Whether it has gone past the slack a press allows. */
	moved: boolean;
	/** The element a touch goes to while it lasts; null for a mouse. */
	touched: Element | null;
}

/**
 * The part of the graph an event landed on.
 *
 * @param target What the event landed on, within the svg.
 * @param parts  The parts to look for.
 * @return The part's element, or null.
 */
const partAt = (
	target: EventTarget | null,
	...parts: string[]
): Element | null =>
	target instanceof Element
		? target.closest(
				parts.map( ( part ) => `.${ BLOCK }__${ part }` ).join()
		  )
		: null;

/**
 * The element a touch event goes to for as long as the touch lasts. The
 * events of a mouse go to the window.
 *
 * @param e The event a gesture starts with.
 * @return The element, or null for a mouse.
 */
const touchedBy = ( { type, target }: Event ): Element | null =>
	type.startsWith( 'touch' ) && target instanceof Element ? target : null;

/**
 * The id of the node a body is.
 *
 * @param body A body, or null.
 * @return The id, or null for a hull and for none.
 */
const nodeOf = ( body: Body | null ): string | null =>
	'leaf' === body?.type ? body.id : null;

/**
 * The id of the group a body is the hull of.
 *
 * @param body A body, or null.
 * @return The id, or null for a node and for none.
 */
const groupOf = ( body: Body | null ): string | null =>
	'branch' === body?.type ? body.group.id : null;

/**
 * Listen on an svg. Nothing here reads the stage before an event does.
 *
 * @param svg     The svg.
 * @param stage   The stage the svg shows.
 * @param hostRef The host's latest props.
 * @return The gestures.
 */
const bindGestures = (
	svg: SVGSVGElement,
	stage: () => Stage,
	hostRef: MutableRefObject< ForceGraphProps >
): Gestures => {
	const root = select( svg );
	const verdict = createWheelStream();

	let fitting = true;
	let paused = false;
	// What holds the layout and the fit.
	const holders = new Set< Holder >();
	// The element under each finger the zoom has had, until it lifts.
	const fingers = new Map< number, Element >();
	// The view the first of them began at.
	let from: ZoomTransform | null = null;
	// The pause that ends a run of steps.
	let gap: ReturnType< typeof setTimeout > | undefined;
	// What the pointer is over, and what it has hold of.
	let over = false;
	let hovered: Body | null = null;
	let grab: Grab | null = null;
	// The scale of a pinch by gesture event, at its last step.
	let pinched = 1;

	const modelOf = () => stage().engine.model();

	/**
	 * The model's body for one painted or pressed.
	 *
	 * @param body A body of any model the stage has had.
	 * @return The body, or undefined when the model has none.
	 */
	const bodyOf = ( { type, id }: Body ): Body | undefined => {
		const { leaves, branches } = modelOf();
		const bodies: Body[] = 'leaf' === type ? leaves : branches;
		return bodies.find( ( body ) => id === body.id );
	};

	/**
	 * The body an event landed on.
	 *
	 * @param target What the event landed on.
	 * @return The body, or null off any in the model.
	 */
	const bodyAt = ( target: EventTarget | null ): Body | null => {
		const el = partAt( target, 'node', 'hull' );
		return (
			( el && bodyOf( select< Element, Body >( el ).datum() ) ) ?? null
		);
	};

	const follow = () => {
		const { size, inset, unpainted } = stage();
		const { leaves } = modelOf();
		if ( fitting && ! from && leaves.length && ! unpainted() ) {
			root.call( zooming.transform, fitOf( leaves, size, inset ) );
		}
	};

	/**
	 * Hold the layout and the fit.
	 *
	 * @param who What holds them.
	 */
	const hold = ( who: Holder ): void => {
		if ( ! holders.size ) {
			from = zoomTransform( svg );
			stage().engine.setHeld( true );
		}
		holders.add( who );
	};

	/**
	 * Let the layout and the fit go on, when the last to hold them lets go.
	 *
	 * @param who What held them.
	 */
	const letGo = ( who: Holder ): void => {
		holders.delete( who );
		if ( ! holders.size ) {
			from = null;
			stage().engine.setHeld( false );
			follow();
		}
	};

	const endSteps = () => {
		clearTimeout( gap );
		letGo( 'steps' );
	};

	const step = ( move: () => void ) => {
		clearTimeout( gap );
		hold( 'steps' );
		move();
		gap = setTimeout( endSteps, STEP_GAP_MS );
	};

	const zooming = zoom< SVGSVGElement, unknown >()
		.scaleExtent( ZOOM_RANGE )
		.extent( () => {
			const { width, height } = stage().size;
			return [
				[ 0, 0 ],
				[ width, height ],
			];
		} )
		.filter( ( e ) => ! grab && ! e.ctrlKey && ! e.button )
		.clickDistance( PRESS_SLACK )
		.on( 'start', ( { sourceEvent } ) => sourceEvent && hold( 'zoom' ) )
		.on( 'zoom', ( { transform: to } ) => {
			stage()
				.drawing.view.attr( 'transform', to )
				.classed( 'is-far', to.k < TEXT_ZOOM )
				.classed( 'is-near', to.k >= NEAR_ZOOM );
			stage().drawing.setZoom( to.k );
			if (
				from &&
				! stage().drawing.isEmpty() &&
				( to.k !== from.k ||
					Math.hypot( to.x - from.x, to.y - from.y ) >= FIT_SLACK )
			) {
				fitting = false;
			}
		} )
		.on( 'end', ( { sourceEvent } ) => sourceEvent && letGo( 'zoom' ) );

	const pan = ( dx: number, dy: number ) =>
		step( () => {
			const { k } = zoomTransform( svg );
			zooming.translateBy( root, dx / k, dy / k );
		} );

	/**
	 * Zoom about a point of the canvas.
	 *
	 * @param factor What to multiply the scale by.
	 * @param at     The point; the middle without one.
	 */
	const zoomBy = ( factor: number, at?: [ number, number ] ) =>
		step( () => zooming.scaleBy( root, factor, at ) );

	const refit = () => {
		fitting = true;
		endSteps();
	};

	/** @param body What the pointer is over, or null. */
	const hover = ( body: Body | null ): void => {
		const was = hovered;
		hovered = body;
		const { onHover, onHoverGroup } = hostRef.current;
		if ( nodeOf( body ) !== nodeOf( was ) ) {
			onHover?.( nodeOf( body ) );
		}
		if ( groupOf( body ) !== groupOf( was ) ) {
			onHoverGroup?.( groupOf( body ) );
		}
	};

	const press = ( body: Body ) =>
		'leaf' === body.type
			? hostRef.current.onSelect?.( body.id )
			: hostRef.current.onSelectGroup?.( body.group.id );

	/**
	 * Where the painted nodes stand, while the model is ahead of them.
	 *
	 * @return Places by node id; empty when it is not.
	 */
	const painted = (): Map< string, number[] > => {
		const { drawing, unpainted } = stage();
		return new Map(
			( unpainted() ? drawing.boxes() : [] ).map(
				( { id, x, y, w, h } ) => [ id, [ x + w / 2, y + h / 2 ] ]
			)
		);
	};

	/**
	 * Move a body from where it is painted, and hold the layout.
	 *
	 * @param body A body the model has.
	 * @param dx   How far, in the graph's own units.
	 * @param dy   How far.
	 */
	const shift = ( body: Body, dx: number, dy: number ): void => {
		const places = painted();
		const held = bodyOf( body );
		if ( ! held ) {
			throw new Error( `shift: ${ body.id } is not in the model` );
		}
		for ( const leaf of held.leafNodes ) {
			const [ x, y ] = places.get( leaf.id ) ?? [ leaf.x, leaf.y ];
			stage().engine.drag( leaf.id, x + dx, y + dy );
		}
	};

	/** Let go of the body, so the layout parts what its move crowded. */
	const release = () => {
		grab = null;
		stage().engine.drop();
		letGo( 'drag' );
	};

	const dragging = drag< SVGSVGElement, unknown, Subject | null >()
		.container( svg )
		.subject( ( { sourceEvent, x, y } ) => {
			const body = grab ? null : bodyAt( sourceEvent.target );
			return body && { body, x, y };
		} )
		.on( 'start', ( { subject, x, y, sourceEvent } ) => {
			grab = {
				body: subject.body,
				start: [ x, y ],
				at: zoomTransform( svg ).invert( [ x, y ] ),
				moved: false,
				touched: touchedBy( sourceEvent ),
			};
			hold( 'drag' );
		} )
		.on( 'drag', ( { x, y } ) => {
			if ( ! grab ) {
				return;
			}
			const [ x0, y0 ] = grab.start;
			grab.moved ||= Math.hypot( x - x0, y - y0 ) > PRESS_SLACK;
			if ( grab.moved ) {
				const { body, at } = grab;
				grab.at = zoomTransform( svg ).invert( [ x, y ] );
				shift( body, grab.at[ 0 ] - at[ 0 ], grab.at[ 1 ] - at[ 1 ] );
				stage().paint();
			}
		} )
		.on( 'end', ( { sourceEvent } ) => {
			if ( ! grab ) {
				return;
			}
			const { body, moved } = grab;
			release();
			if ( ! moved && 'touchcancel' !== sourceEvent.type ) {
				press( body );
			}
		} );

	/**
	 * End a zoom whose every finger went down on an element the document no
	 * longer holds, where the end of a touch goes unheard.
	 */
	const endLostZoom = () => {
		const elements = [ ...fingers.values() ];
		if (
			elements.length &&
			! elements.some( ( { isConnected } ) => isConnected )
		) {
			fingers.clear();
			letGo( 'zoom' );
		}
	};

	const onTouchStart = ( { changedTouches }: TouchEvent ) => {
		for ( const { identifier, target } of changedTouches ) {
			if ( target instanceof Element ) {
				fingers.set( identifier, target );
			}
		}
	};

	const onTouchEnd = ( { changedTouches }: TouchEvent ) => {
		for ( const { identifier } of changedTouches ) {
			fingers.delete( identifier );
		}
		endLostZoom();
	};

	const prune = () => {
		if (
			grab &&
			( false === grab.touched?.isConnected || ! bodyOf( grab.body ) )
		) {
			release();
		}
		endLostZoom();
		if ( hovered && ! bodyOf( hovered ) ) {
			hover( null );
		}
	};

	const onWheel = ( e: WheelEvent ) => {
		e.preventDefault();
		if ( 'pan' === verdict( e ) ) {
			pan( -e.deltaX, -e.deltaY );
		} else {
			zoomBy( ZOOM_STEP ** -wheelNotches( e ), pointer( e, svg ) );
		}
	};

	/**
	 * The hull painted beneath a line that takes no press.
	 *
	 * @param e What landed there.
	 * @return The hull, or null over the canvas and off any such line.
	 */
	const hullBeneath = ( e: MouseEvent ): Body | null => {
		if ( ! partAt( e.target, MUTE_LINK ) ) {
			return null;
		}
		const at = zoomTransform( svg ).invert( pointer( e, svg ) );
		const hull = stage().drawing.hullAt( at );
		return ( hull && bodyOf( hull ) ) ?? null;
	};

	const onClick = ( e: MouseEvent ) => {
		const { target } = e;
		if ( partAt( target, 'node', 'hull' ) ) {
			return;
		}
		const { onSelectLink, onDeselect } = hostRef.current;
		const el = onSelectLink && partAt( target, 'link.is-pressable', 'hit' );
		if ( ! el ) {
			const hull = hullBeneath( e );
			if ( hull ) {
				press( hull );
			} else {
				const clears = !! onDeselect && hasSelection( hostRef.current );
				onDeselect?.();
				if ( ! clears ) {
					refit();
				}
			}
			return;
		}
		const { id } = select< Element, Link >( el ).datum().link;
		const link = modelOf().links.find( ( one ) => id === one.link.id )
			?.link;
		if ( link ) {
			onSelectLink( link );
		}
	};

	// Desktop Safari pinches by gesture event; d3 reads a screen's touches.
	const onPinch = ( e: Event ) => {
		if (
			window.navigator.maxTouchPoints ||
			! ( 'scale' in e ) ||
			'number' !== typeof e.scale
		) {
			return;
		}
		e.preventDefault();
		if ( 'gesturechange' === e.type ) {
			zoomBy( e.scale / pinched, pointer( e, svg ) );
		}
		pinched = e.scale;
	};

	const pause = ( next: boolean ) => {
		paused = next;
		stage().engine.setPaused( paused );
		if ( paused ) {
			stage().show();
		}
	};

	const unbindKeys = bindKeys( svg, stage, hostRef, {
		pan,
		zoomBy,
		refit,
		isOver: () => over,
		togglePause: () => pause( ! paused ),
	} );

	// In this order: the drag, then the zoom, stop what they take.
	root.call( dragging )
		.on( 'touchstart.graph', onTouchStart )
		.on( 'touchend.graph touchcancel.graph', onTouchEnd )
		.call( zooming )
		.on( 'wheel.zoom', null )
		.on( 'dblclick.zoom', null )
		.on( 'wheel.graph', onWheel, { passive: false } )
		.on( 'gesturestart.graph gesturechange.graph', onPinch, {
			passive: false,
		} )
		.on( 'click.graph', onClick )
		.on( 'pointerdown.graph', () =>
			svg.focus( { preventScroll: true, focusVisible: false } )
		)
		.on( 'pointerover.graph', ( e ) => {
			over = true;
			hover( bodyAt( e.target ) ?? hullBeneath( e ) );
		} )
		// A line is one element over every hull it crosses.
		.on( 'pointermove.graph', ( e ) => {
			if ( partAt( e.target, MUTE_LINK ) ) {
				hover( hullBeneath( e ) );
			}
		} )
		.on( 'pointerleave.graph', () => {
			over = false;
			hover( null );
		} );

	return {
		follow,
		refit,
		resume: () => pause( false ),
		prune,
		unbind: () => {
			clearTimeout( gap );
			grab = null;
			zooming.on( 'start zoom end', null );
			unbindKeys();
		},
	};
};

/**
 * Bind the gestures of a force graph's svg.
 *
 * @param svgRef  The svg.
 * @param stage   The stage the svg shows.
 * @param hostRef The host's latest props.
 * @return The gestures, bound once the svg is mounted.
 */
export function useGestures(
	svgRef: RefObject< SVGSVGElement >,
	stage: () => Stage,
	hostRef: MutableRefObject< ForceGraphProps >
): () => Gestures {
	const gesturesRef = useRef< Gestures | null >( null );
	useEffect( () => {
		const svg = svgRef.current;
		if ( ! svg ) {
			throw new Error( 'useGestures: svg missing' );
		}
		const gestures = bindGestures( svg, stage, hostRef );
		gesturesRef.current = gestures;
		return gestures.unbind;
	}, [ svgRef, stage, hostRef ] );
	return useCallback( () => {
		const gestures = gesturesRef.current;
		if ( ! gestures ) {
			throw new Error( 'useGestures: gestures not yet bound' );
		}
		return gestures;
	}, [] );
}
