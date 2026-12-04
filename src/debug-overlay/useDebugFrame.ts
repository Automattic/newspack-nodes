/**
 * Geometry for the debug overlay's floating panel: where it sits, how big it
 * is, and what a drag or a resize does to it.
 *
 * The panel is `position: fixed` and every box property it has arrives as an
 * inline style, so this hook is the only thing deciding where the panel is.
 * Every frame it produces is clamped inside the usable viewport, because the
 * WordPress admin bar and menu are fixed elements the panel would slide
 * under, taking the header — its only drag surface — with it. The frame is
 * saved per key, so a moved panel comes back where it was left.
 *
 * A gesture does not run through React. Each pointermove writes the panel
 * element's style directly and only pointerup commits a frame to state,
 * because re-rendering the panel's subtree per move stutters. The panel also
 * drops its shadow for the length of the gesture (`is-dragging`): the shadow
 * reaches well past the panel, so every frame it moves repaints the blurred
 * page behind it, and that cost grows with how busy the page underneath is.
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import type {
	CSSProperties,
	PointerEvent,
	PointerEventHandler,
	RefObject,
} from 'react';
import { holdPageScroll, releasePageScroll } from './pageScrollLock';
import { adminChromeRects, clientBox } from '../shared/utils/viewportChrome';
import { isTypingTarget } from '../shared/utils/isTypingTarget';
import type { Box } from '../shared/utils/keyboardNav';

/**
 * Narrowest a resize may leave the panel, in px. The floor keeps the header
 * and the eight handles big enough to grab, so a panel shrunk to the minimum
 * can still be dragged and resized back out.
 */
const MIN_W = 200;

/** Shortest a resize may leave the panel, in px. */
const MIN_H = 120;

/** A panel frame: its origin and size, in viewport px. */
export type Frame = Box;

/** A box the panel may occupy, in viewport px. */
type Bounds = ReturnType< typeof clientBox >;

/** Options for measuring the usable bounds. */
interface BoundsOptions {
	ignoreScrollbar?: boolean;
}

/**
 * Reason key for the page-scroll hold a maximized panel takes.
 *
 * A maximized panel covers the scrollbar gutter, so it hides the page
 * scrollbar instead of leaving one drawn across its right edge. The pointer
 * hold uses its own key, and `pageScrollLock` restores the page only when the
 * last reason lets go, so neither hold can strand the other.
 */
const MAXIMIZE = 'maximize';

/**
 * Which edges each resize handle moves, keyed by its compass name.
 *
 * A corner carries both of its edges, so the resize math reads `l`, `r`, `t`
 * and `b` off one entry with no branch per handle, and `getResizeHandlers`
 * walks this map to build all eight handlers.
 */
const HANDLE_DIRS: Record<
	string,
	{ l?: number; r?: number; t?: number; b?: number }
> = {
	n: { t: 1 },
	s: { b: 1 },
	w: { l: 1 },
	e: { r: 1 },
	nw: { t: 1, l: 1 },
	ne: { t: 1, r: 1 },
	sw: { b: 1, l: 1 },
	se: { b: 1, r: 1 },
};

/**
 * The props for the eight resize handles, keyed as `HANDLE_DIRS` is.
 *
 * Each entry is spread onto its handle element, so the handler takes the
 * element's own pointerdown and starts the gesture that moves those edges.
 */
type ResizeHandlers = Record< string, { onPointerDown: PointerEventHandler } >;

/**
 * Build the frame a panel opens with when nothing is stored for its key.
 *
 * The panel takes 70% of the viewport, capped at 1100px wide so a wide screen
 * gets a window rather than a takeover, and sits in the bottom-right corner
 * clear of the button that opens it: 24px in from the right, matching that
 * button's own offset, and 84px up from the bottom, which clears its 48px
 * height and leaves a gap.
 *
 * @return Frame in viewport px.
 */
function defaultFrame(): Frame {
	const w = Math.min( 1100, Math.round( window.innerWidth * 0.7 ) );
	const h = Math.round( window.innerHeight * 0.7 );
	return {
		x: Math.max( 0, window.innerWidth - w - 24 ),
		y: Math.max( 0, window.innerHeight - h - 84 ),
		w,
		h,
	};
}

/**
 * Measure where the panel may sit: the client box, less the WordPress admin
 * chrome.
 *
 * The client box is the viewport less its scrollbar gutters, on whichever side
 * the browser draws them, which keeps the handles clear of the scrollbar. The
 * admin bar and the admin menu are elements the panel would slide under, so
 * the bar's height comes off the top and the menu's width off the side it
 * sits on, the left or, as RTL draws it, the right, wherever they sit. Chrome
 * that is absent — a front-end page — measures zero and gives that edge back.
 *
 * @param root0                 Options.
 * @param root0.ignoreScrollbar Count the gutter as usable. A maximized panel does, because the page-scroll lock it holds has hidden the scrollbar. Absent, the gutter is left out.
 * @return Usable box in viewport px.
 */
function getAvailableBounds( {
	ignoreScrollbar = false,
}: BoundsOptions = {} ): Bounds {
	const box = ignoreScrollbar
		? { left: 0, right: window.innerWidth, bottom: window.innerHeight }
		: clientBox();
	const { bar, menu, menuSide } = adminChromeRects();
	return {
		left:
			menu && 'left' === menuSide
				? Math.max( box.left, menu.right )
				: box.left,
		top: bar?.height ?? 0,
		right:
			menu && 'right' === menuSide
				? Math.min( box.right, menu.left )
				: box.right,
		bottom: box.bottom,
	};
}

/**
 * Fit a frame inside the usable bounds — size first, then position.
 *
 * Clamping the size first lets each axis pin the frame between the near edge
 * and the far edge minus the size that will be applied. The outer
 * `Math.max` on each far edge keeps the near edge winning when the bounds are
 * narrower than the minimum size: the panel then overhangs the far edge,
 * where the alternative puts its origin off-screen and the header out of
 * reach.
 *
 * @param root0   Frame to fit.
 * @param root0.x Its left edge.
 * @param root0.y Its top edge.
 * @param root0.w Its width.
 * @param root0.h Its height.
 * @param opts    Forwarded to `getAvailableBounds` when it has to measure.
 * @param bounds  Bounds read once at gesture start. `getAvailableBounds` reads the chrome's and the client box's rectangles, which force a synchronous reflow, and paying that per pointermove stutters on a dashboard that keeps dirtying its own layout.
 * @return The fitted frame.
 */
function clampFrame(
	{ x, y, w, h }: Frame,
	opts: BoundsOptions = {},
	bounds: Bounds | null = null
): Frame {
	const b = bounds || getAvailableBounds( opts );
	const availW = b.right - b.left;
	const availH = b.bottom - b.top;
	const cw = Math.max( MIN_W, Math.min( w, availW ) );
	const ch = Math.max( MIN_H, Math.min( h, availH ) );
	const cx = Math.min(
		Math.max( b.left, x ),
		Math.max( b.left, b.right - cw )
	);
	const cy = Math.min(
		Math.max( b.top, y ),
		Math.max( b.top, b.bottom - ch )
	);
	return { x: cx, y: cy, w: cw, h: ch };
}

/**
 * Own one floating panel's frame: its position and size, dragged by the
 * header, resized from its edges and corners, and persisted to localStorage
 * so a moved panel comes back where it was left.
 *
 * The hook wires the pointer itself. A gesture puts `pointermove` and
 * `pointerup` on `window` rather than on the handle, so a pointer that
 * outruns the panel keeps dragging it, and the consumer only spreads the
 * returned handlers onto the header and the eight handle elements.
 *
 * @param storageKey localStorage key. Panel layout is keyed per dashboard.
 * @param visible    Whether the panel is on screen. Going false while maximized hands the page its scrollbar back.
 * @param panelRef   Ref to the panel DOM node. Given one, a gesture mutates its style per pointermove and commits to React state only on pointerup; without one, nothing moves until the gesture ends.
 * @return The frame, the inline style carrying it, the header drag handler, a factory returning the eight edge and corner handlers, a toggle between the saved frame and a full-bleed one, and whether the panel is maximized now.
 */
export function useDebugFrame(
	storageKey: string,
	visible = true,
	panelRef: RefObject< HTMLElement > | null = null
): {
	frame: Frame;
	style: CSSProperties;
	onHeaderPointerDown: PointerEventHandler;
	getResizeHandlers: () => ResizeHandlers;
	toggleMaximize: () => void;
	maximized: boolean;
} {
	const [ frame, setFrame ] = useState( () => {
		try {
			const raw = window.localStorage.getItem( storageKey );
			if ( raw ) {
				// Clamp in case the viewport shrank between sessions.
				return clampFrame( JSON.parse( raw ) );
			}
		} catch ( _e ) {
			// A disabled store or malformed JSON means the default frame.
		}
		return defaultFrame();
	} );

	// The frame to restore on un-maximize; null while not maximized.
	const preMaximizeRef = useRef< Frame | null >( null );
	const [ maximized, setMaximized ] = useState( false );

	/**
	 * Flip between the saved frame and one filling the usable bounds.
	 *
	 * The restore runs back through `clampFrame`, because the viewport can
	 * shrink while the panel is maximized and the saved frame would then put
	 * the header out of reach.
	 */
	const toggleMaximize = useCallback( () => {
		if ( preMaximizeRef.current ) {
			setFrame( clampFrame( preMaximizeRef.current ) );
			preMaximizeRef.current = null;
			setMaximized( false );
			return;
		}
		preMaximizeRef.current = frame;
		// The panel takes the gutter; the effect below hides the scrollbar.
		const b = getAvailableBounds( { ignoreScrollbar: true } );
		setFrame( {
			x: b.left,
			y: b.top,
			w: Math.max( MIN_W, b.right - b.left ),
			h: Math.max( MIN_H, b.bottom - b.top ),
		} );
		setMaximized( true );
	}, [ frame ] );

	// Hide the page scrollbar while a shown panel covers its gutter.
	useEffect( () => {
		if ( ! maximized || ! visible ) {
			return undefined;
		}
		holdPageScroll( MAXIMIZE );
		return () => releasePageScroll( MAXIMIZE );
	}, [ maximized, visible ] );

	// A resized viewport re-clamps; maximized ignores the hidden gutter.
	useEffect( () => {
		const onResize = () =>
			setFrame( ( prev ) =>
				clampFrame( prev, { ignoreScrollbar: maximized } )
			);
		window.addEventListener( 'resize', onResize );
		return () => window.removeEventListener( 'resize', onResize );
	}, [ maximized ] );

	// A window resize commits a frame per event, so debounce the write.
	const saveTimer = useRef< ReturnType< typeof setTimeout > | null >( null );
	useEffect( () => {
		if ( saveTimer.current ) {
			clearTimeout( saveTimer.current );
		}
		saveTimer.current = setTimeout( () => {
			try {
				window.localStorage.setItem(
					storageKey,
					JSON.stringify( frame )
				);
			} catch ( _e ) {
				// A disabled or full store keeps the frame in-session.
			}
		}, 200 );
		return () => {
			if ( saveTimer.current ) {
				clearTimeout( saveTimer.current );
			}
		};
	}, [ frame, storageKey ] );

	// The frame each move writes to the DOM and pointerup commits to state.
	const liveFrameRef = useRef< Frame | null >( null );

	/**
	 * Run one pointer gesture, from pointerdown to pointerup.
	 *
	 * Only the primary button starts one, so a right-click on the header
	 * opens its menu instead of dragging the panel. Both handlers go on
	 * `window`, which is what keeps a gesture alive once the pointer has left
	 * the small element it started on.
	 *
	 * @param e      The pointerdown.
	 * @param apply  Called per move with the offset from the pointerdown, never with absolute coordinates.
	 * @param commit Called once on pointerup.
	 */
	const beginDrag = useCallback(
		(
			e: PointerEvent,
			apply: ( dx: number, dy: number ) => void,
			commit: ( () => void ) | null
		): void => {
			if ( e.button !== undefined && e.button !== 0 ) {
				return;
			}
			const startX = e.clientX;
			const startY = e.clientY;
			const onMove = ( ev: MouseEvent ) => {
				ev.preventDefault();
				apply( ev.clientX - startX, ev.clientY - startY );
			};
			const onUp = ( ev: MouseEvent ) => {
				ev.preventDefault?.();
				window.removeEventListener( 'pointermove', onMove );
				window.removeEventListener( 'pointerup', onUp );
				commit?.();
			};
			window.addEventListener( 'pointermove', onMove );
			window.addEventListener( 'pointerup', onUp );
			e.preventDefault?.();
		},
		[]
	);

	/**
	 * Start a move from the header, dragging the panel by its whole box.
	 *
	 * The header carries the panel's controls, so a pointerdown on a field or
	 * a button — or on anything inside one — starts no drag: a drag would
	 * preventDefault its way through the click that control exists for.
	 * `isTypingTarget()` and the `closest` guard catch an icon inside one.
	 *
	 * @param e The pointerdown.
	 */
	const onHeaderPointerDown = useCallback(
		( e: PointerEvent ): void => {
			if (
				isTypingTarget( e.target ) ||
				( e.target instanceof Element && e.target.closest( 'button' ) )
			) {
				return;
			}
			const start = frame;
			// Read the clamp bounds once; the read reflows. See clampFrame.
			const bounds = getAvailableBounds();
			beginDrag(
				e,
				( dx, dy ) => {
					const f = clampFrame(
						{
							x: start.x + dx,
							y: start.y + dy,
							w: start.w,
							h: start.h,
						},
						{},
						bounds
					);
					liveFrameRef.current = f;
					// A move needs no layout, so translate rather than left.
					const el = panelRef && panelRef.current;
					if ( el ) {
						el.classList.add( 'is-dragging' );
						el.style.transform = `translate(${ f.x - start.x }px, ${
							f.y - start.y
						}px)`;
					}
				},
				() => {
					// The frame commits the offset; drop the transform.
					const el = panelRef && panelRef.current;
					if ( el ) {
						el.classList.remove( 'is-dragging' );
						el.style.transform = '';
					}
					if ( liveFrameRef.current ) {
						setFrame( liveFrameRef.current );
					}
					liveFrameRef.current = null;
				}
			);
		},
		[ beginDrag, frame, panelRef ]
	);

	/**
	 * Build the eight edge and corner handlers, keyed as `HANDLE_DIRS` is.
	 *
	 * Each handler moves the edges its key names. A west or north drag changes
	 * the origin and the size together, so the opposite edge stays put, and it
	 * stops moving once the size has reached its minimum.
	 *
	 * @return Props to spread onto each handle element.
	 */
	const getResizeHandlers = useCallback( () => {
		const out: ResizeHandlers = {};
		for ( const [ key, dirs ] of Object.entries( HANDLE_DIRS ) ) {
			out[ key ] = {
				onPointerDown: ( e ) => {
					const start = frame;
					// Read the bounds once; the read reflows. See clampFrame.
					const bounds = getAvailableBounds();
					beginDrag(
						e,
						( dx, dy ) => {
							let { x, y, w, h } = start;
							if ( dirs.l ) {
								const newW = Math.max( MIN_W, w - dx );
								x = x + ( w - newW );
								w = newW;
							}
							if ( dirs.r ) {
								w = Math.max( MIN_W, w + dx );
							}
							if ( dirs.t ) {
								const newH = Math.max( MIN_H, h - dy );
								y = y + ( h - newH );
								h = newH;
							}
							if ( dirs.b ) {
								h = Math.max( MIN_H, h + dy );
							}
							const f = clampFrame( { x, y, w, h }, {}, bounds );
							liveFrameRef.current = f;
							// A resize needs the real box, not a transform.
							const el = panelRef && panelRef.current;
							if ( el ) {
								el.classList.add( 'is-dragging' );
								el.style.left = `${ f.x }px`;
								el.style.top = `${ f.y }px`;
								el.style.width = `${ f.w }px`;
								el.style.height = `${ f.h }px`;
							}
						},
						() => {
							const el = panelRef && panelRef.current;
							if ( el ) {
								el.classList.remove( 'is-dragging' );
							}
							if ( liveFrameRef.current ) {
								setFrame( liveFrameRef.current );
							}
							liveFrameRef.current = null;
						}
					);
				},
			};
		}
		return out;
	}, [ beginDrag, frame, panelRef ] );

	// The panel is position:fixed with no CSS box; this is the whole box.
	const style = {
		left: `${ frame.x }px`,
		top: `${ frame.y }px`,
		width: `${ frame.w }px`,
		height: `${ frame.h }px`,
	};

	return {
		frame,
		style,
		onHeaderPointerDown,
		getResizeHandlers,
		toggleMaximize,
		maximized,
	};
}
