/**
 * The console's drawing surface: the canvas component, and the pure geometry it
 * draws with — port anchors, edge curves, the fit-all viewBox and the
 * level-of-detail thresholds. Each node is a `NodeCard`.
 *
 * A card is where a node's two connection contracts become visible. Its IN port
 * stands for `fill()`, the one entry point every node answers (ADR-1), so a
 * card draws one unless the node opts out; its OUT port stands for `target`,
 * the logical TO path a node stamps into what it sends (ADR-7), and dragging a
 * wire between the two is what the console turns into `connect_node`.
 */

import {
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';

import {
	X_PAD,
	X_STEP,
	Y_PAD,
	Y_STEP,
	snapPosition,
	snapClusterDelta,
	wireCurve,
} from '../utils/autoLayout';
import {
	viewportCull,
	isEdgeVisible,
	clipSegmentExit,
} from '../utils/viewportCull';
import { useContainerRefit } from '../../shared/hooks/useContainerRefit';
import { isTypingTarget } from '../../shared/utils/isTypingTarget';
import {
	effectiveInset,
	maxInsetBeforeLOD,
} from '../../shared/utils/viewportResize';
import { useLayoutContext } from '../LayoutContext';
import { useChrome } from '../ChromeContext';
import { deltaFromAutofit, viewportFromDelta } from '../utils/autofitDelta';
import {
	hullAt,
	hullContains,
	hullGeometry,
	hullsUnder,
} from '../utils/hullPath';
import { hullColorIndex } from '../utils/hullColor';
import { edgeHasConnectRole } from '../utils/consoleGraph';
import {
	ARROWS,
	nearestInDirection,
	nearestTo,
	viewToShow,
} from '../../shared/utils/keyboardNav';
import {
	KEY_ZOOM,
	ZOOM_STEP,
	createWheelStream,
	wheelNotches,
} from '../../shared/utils/wheelGesture';
import { useCatalog } from '../CatalogContext';
import {
	FocusRing,
	NODE_H,
	NODE_W,
	NodeCard,
	NodeCardDefs,
	NodeReadout,
	bloomVars,
	cardDomId,
	formatNodeRate,
	sparklinePath,
	useCardSurface,
} from './NodeCard';
import type {
	ReactElement,
	ReactNode,
	MutableRefObject,
	MouseEvent as ReactMouseEvent,
	PointerEvent as ReactPointerEvent,
} from 'react';
import type { Box } from '../../shared/utils/keyboardNav';
import type { Hull } from '../utils/forceGraphModel';
import type { MetadataGraphEdge } from '../../runtime/metadata-node';
import type { RateEntry } from '../hooks/useGraphRates';
import type { Position, ViewportDelta } from '../LayoutContext';
import type { CanvasGraph, CanvasNode } from '../utils/consoleGraph';
import type { ClassEntry } from '../hooks/useCatalogs';
import type { CardEvent, CardEvents } from './NodeCard';

declare global {
	/** Safari's pinch, which lib.dom does not declare. */
	interface GestureEvent extends UIEvent {
		/** The pinch's running scale, 1 at its start. */
		readonly scale: number;
		/** Pointer X in client coordinates. */
		readonly clientX: number;
		/** Pointer Y in client coordinates. */
		readonly clientY: number;
	}

	/** The pinch's events, on every element Safari fires them at. */
	interface GlobalEventHandlersEventMap {
		gesturestart: GestureEvent;
		gesturechange: GestureEvent;
	}
}

/** A graph node the layout has placed. */
interface Positioned {
	position: Position;
}

/** A canvas node with its position. */
type PlacedNode = CanvasNode & Positioned;

/** A pointer over a hull's path. */
type HullEvent = ReactMouseEvent< SVGPathElement >;

/** The class catalog, keyed by shell name. */
type ClassCatalog = Readonly< Record< string, ClassEntry > >;

/** A card drag in flight; snap and commit happen on release. */
interface NodeDrag {
	nodeId: string;
	startSvg: Position;
	originalPos: Position;
	currentPos: Position;
}

/** A wire drag in flight, from an OUT port toward the cursor. */
interface WireDrag {
	fromId: string;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	/** The IN port it would land on, or null. */
	hoveredId: string | null;
}

/** A background pan in flight. */
interface Pan {
	startClient: Position;
	startVb: Box;
	rect: DOMRect;
	dragged: boolean;
}

/** A hull drag in flight; every member moves by one delta. */
interface HullDrag {
	include: string | null;
	pick: string;
	start: Position;
	origin: Record< string, Position >;
	dx?: number;
	dy?: number;
}

/** What the keys and `reveal` read when they fire. */
interface KeyState {
	vb: Box;
	canvasPx: CanvasPx;
	bottomObstructionPx: number;
	selectedId: string | null;
	onSelect: ( id: string ) => void;
	onDeselect: () => void;
	onEnterSidecars?: ( id: string ) => void;
	fitAll: () => void;
	setViewport: ( vp: Box | null ) => void;
	nodeRenderW: number;
	nodeRenderH: number;
	overlaid: ReactNode;
}

/**
 * The state the keys and `reveal` read, which every render records.
 *
 * @param ref The canvas's key-state ref.
 * @return What it holds.
 */
function keyStateOf( ref: MutableRefObject< KeyState | null > ): KeyState {
	if ( null === ref.current ) {
		throw new Error( 'SchematicCanvas: key state missing' );
	}
	return ref.current;
}

/** A canvas's measured size in px. */
type CanvasPx = Pick< Box, 'w' | 'h' >;

/** An edge by its two ends. */
export type EdgeEnds = Pick< MetadataGraphEdge, 'from' | 'to' >;

/**
 * Movement before a pointer-down counts as a drag rather than a click, in
 * screen px for a background pan and SVG units for a card or hull drag. Under
 * it a card press selects, a background press deselects or autofits, and a
 * hull press commits no reposition.
 */
const DRAG_THRESHOLD = 3;

/**
 * Project a pointer's client coordinates into the canvas's world units, through
 * the inverse of its screen CTM.
 *
 * @param svg     The canvas element.
 * @param clientX Pointer X in client coordinates.
 * @param clientY Pointer Y in client coordinates.
 * @return The point in world units.
 */
function screenToSvg(
	svg: SVGSVGElement | null,
	clientX: number,
	clientY: number
): Position {
	// jsdom has no SVG geometry; fall back to raw coords (deltas still hold).
	if ( ! svg || ! svg.createSVGPoint ) {
		return { x: clientX, y: clientY };
	}
	const pt = svg.createSVGPoint();
	pt.x = clientX;
	pt.y = clientY;
	const ctm = svg.getScreenCTM();
	return ctm
		? pt.matrixTransform( ctm.inverse() )
		: { x: clientX, y: clientY };
}

/**
 * Where a wire leaves a card: the OUT port anchor, in world units.
 *
 * @param n Positioned graph node.
 * @return The anchor.
 */
const outPort = ( n: Positioned ): Position => ( {
	x: n.position.x + NODE_W,
	y: n.position.y + NODE_H / 2,
} );

/**
 * Where a wire lands: the IN port anchor, in world units.
 *
 * @param n Positioned graph node.
 * @return The anchor.
 */
const inPort = ( n: Positioned ): Position => ( {
	x: n.position.x,
	y: n.position.y + NODE_H / 2,
} );

/**
 * Whether a node draws an IN port, and so whether a wire may land on it.
 *
 * The per-node flag wins, then its class's, and the default is true: every node
 * answers `fill()` (ADR-1), so it is the node accepting nothing that has to say
 * so.
 *
 * @param n       Graph node.
 * @param catalog Class catalog keyed by shell name.
 * @return True when the node accepts fill.
 */
function acceptsFill( n: CanvasNode, catalog: ClassCatalog ): boolean {
	return n.accepts_fill ?? catalog?.[ n.class ]?.accepts_fill ?? true;
}

/**
 * Whether a node draws an OUT port, the wire-drag source. The port stands for
 * `target`, the logical TO path a node stamps into the messages it sends
 * (ADR-7), which is what a dropped wire writes through `connect_node`.
 *
 * @param n       Graph node.
 * @param catalog Class catalog keyed by shell name.
 * @return True when the node can carry a target.
 */
function hasTarget( n: CanvasNode, catalog: ClassCatalog ): boolean {
	return n.has_target ?? catalog?.[ n.class ]?.has_target ?? true;
}

/**
 * The wire between two cards: the `wireCurve` from the OUT port to the IN
 * port, the one curve the layout measures a card's clearance against.
 *
 * @param a Source node, positioned.
 * @param b Destination node, positioned.
 * @return An SVG path `d`.
 */
function edgePath( a: Positioned, b: Positioned ) {
	const { x: x1, y: y1 } = outPort( a );
	const { x: x2, y: y2 } = inPort( b );
	const [ start, ...rest ] = wireCurve( x1, y1, x2, y2 );
	return `M ${ start } C ${ rest.join( ' ' ) }`;
}

/**
 * Canvas width in px assumed while the element reports no layout — the first
 * render, and jsdom.
 */
const AUTOFIT_FALLBACK_W = 1280;

/**
 * Canvas height in px assumed while the element reports no layout.
 */
const AUTOFIT_FALLBACK_H = 720;

/**
 * Fraction of the binding canvas dimension a fit-all viewport fills, which
 * leaves the graph a margin instead of butting it against the frame.
 */
const AUTOFIT_FILL = 0.9;

/**
 * Cap on how far autofit zooms IN, in px per world unit, so a two-node graph
 * reads as two cards rather than two billboards.
 */
const AUTOFIT_MAX_SCALE = 2;

/**
 * The world-unit bounding box of the positioned nodes, whole cards included.
 *
 * @param nodes Positioned nodes.
 * @return The box, or null for an empty graph. A span of zero falls back to
 *         one card, so the scale arithmetic downstream never divides by it.
 */
function nodesBBox( nodes: Positioned[] ) {
	if ( ! nodes.length ) {
		return null;
	}
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for ( const n of nodes ) {
		minX = Math.min( minX, n.position.x );
		minY = Math.min( minY, n.position.y );
		maxX = Math.max( maxX, n.position.x + NODE_W );
		maxY = Math.max( maxY, n.position.y + NODE_H );
	}
	return {
		minX,
		minY,
		maxX,
		maxY,
		w: maxX - minX || NODE_W,
		h: maxY - minY || NODE_H,
	};
}

/**
 * Slack for reading a stored delta as zero. Re-deriving a delta across a resize
 * drifts by a few ULPs, while a real pan or zoom moves orders of magnitude
 * further, so nothing lands between the two.
 */
const AUTOFIT_DELTA_EPSILON = 1e-6;

/**
 * Whether a stored delta is indistinguishable from `{ 0, 0, 1 }`, meaning the
 * view was never panned or zoomed and so still IS autofit — which is what lets
 * the canvas keep re-fitting as nodes arrive instead of freezing at the fit it
 * first landed on.
 *
 * @param delta Stored offset from autofit.
 * @return True when the view is still autofit.
 */
function isAutofitView( delta: ViewportDelta ) {
	return (
		Math.abs( delta.dcx ) < AUTOFIT_DELTA_EPSILON &&
		Math.abs( delta.dcy ) < AUTOFIT_DELTA_EPSILON &&
		Math.abs( delta.zoom - 1 ) < AUTOFIT_DELTA_EPSILON
	);
}

/**
 * Whether two viewBoxes describe the same rect. Exact comparison is enough:
 * both sides come out of the same autofit arithmetic over the same inputs, so a
 * difference means the fit itself moved.
 *
 * @param a One box.
 * @param b The other box.
 * @return True when every field matches.
 */
function boxesEqual( a: Box, b: Box ) {
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * The fit-all viewBox: scale the node bounding box to AUTOFIT_FILL of the
 * canvas, capped at AUTOFIT_MAX_SCALE, then centre it in the band above the
 * bottom inset. The box keeps the FULL canvas height, so the graph sits in that
 * upper band while the transcript overlays the rest.
 *
 * @param nodes         Positioned nodes; an empty graph takes a canvas-sized
 *                      box at the origin.
 * @param canvasSize    Measured canvas in px, or null to take the fallback
 *                      size.
 * @param bottomInsetPx Bottom band the graph must clear.
 * @return A `"x y w h"` viewBox.
 */
function tightViewBoxFor(
	nodes: Positioned[],
	canvasSize: CanvasPx | null = null,
	bottomInsetPx = 0
) {
	const minW = canvasSize?.w || AUTOFIT_FALLBACK_W;
	const minH = canvasSize?.h || AUTOFIT_FALLBACK_H;
	const bbox = nodesBBox( nodes );
	if ( ! bbox ) {
		return `0 0 ${ minW } ${ minH }`;
	}
	const usableH = Math.max( 1, minH - Math.max( 0, bottomInsetPx ) );
	const scale = Math.min(
		AUTOFIT_MAX_SCALE,
		AUTOFIT_FILL * Math.min( minW / bbox.w, usableH / bbox.h )
	);
	const w = minW / scale;
	const h = minH / scale;
	const centerX = ( bbox.minX + bbox.maxX ) / 2;
	const centerY = ( bbox.minY + bbox.maxY ) / 2;
	const x = centerX - w / 2;
	// Centre the bbox in the usable band, not in the whole canvas.
	const y = centerY - usableH / ( 2 * scale );
	return `${ x } ${ y } ${ w } ${ h }`;
}

/**
 * How far past the whole-graph fit the wheel zooms OUT, as a fraction of the
 * fit scale.
 */
const ZOOM_MIN = 0.25;

/**
 * Deepest zoom-IN, as an absolute px-per-world scale rather than a multiple of
 * the fit scale: a huge graph starts fitted so far out that a relative cap
 * would stop it well short of a readable card.
 */
const SCALE_MAX = 3;

/**
 * Floor on a card's on-screen size in px. Below it the card background rounds
 * to a sub-pixel rect and disappears.
 */
const MIN_NODE_PX = 2;

/**
 * Off-screen band rendered each side, as a fraction of the viewport, so a pan
 * uncovers cards that are already in the DOM.
 */
const NODE_OVERSCAN = 0.5;

/**
 * Scale (px per world unit) below which cards drop to bare rects, handed to
 * `viewportCull` as its `showDetail` threshold. At 0.2 a card is 39px wide:
 * its label is gone but its shape, colour and wires still read, which is the
 * overview a large topology is zoomed out for. The cost is the DOM: at 0.2 a
 * 1080p canvas with its overscan spans 19,200 × 10,800 units, more than a
 * 3,000-card topology packs into, so every card renders in full there.
 */
const LOD_DETAIL_SCALE = 0.2;

/**
 * The scale autofit refuses to reserve transcript room below — a hair above the
 * LOD threshold, so rounding cannot tip a fit-all view into bare rects.
 */
const LOD_FLOOR_SCALE = LOD_DETAIL_SCALE * 1.2;

/** World units of grid painted past the graph's box on every side. */
const GRID_MARGIN = 4000;

/**
 * Window in which a pointerdown and the mousedown paired with it count as one
 * press.
 */
const DOWN_DEDUPE_MS = 50;

/** The filter that makes a pointerdown and its mousedown one press. */
interface DownGuard {
	/** Admits the first of the pair, and stops the second. */
	shouldHandle: ( e: Pick< Event, 'stopPropagation' > ) => boolean;
}

/**
 * A card and a port both listen to pointerdown AND mousedown, because Safari
 * drops the pointer stream after a drag. This makes the pair ONE press:
 * `shouldHandle` admits the first and swallows the second.
 *
 * @return The press filter.
 */
function makeDownGuard(): DownGuard {
	let armed = false;
	return {
		shouldHandle( e: Pick< Event, 'stopPropagation' > ) {
			if ( armed ) {
				// Swallow the duplicate; it must start no second gesture.
				e.stopPropagation();
				return false;
			}
			armed = true;
			setTimeout( () => {
				armed = false;
			}, DOWN_DEDUPE_MS );
			return true;
		},
	};
}

/**
 * THE autofit box. Every site that asks "what does fit-all look like?" asks
 * here, so a delta persisted against one basis is re-derived against the same
 * one — a resize, a background click and the rendered fallback agree by
 * construction rather than by three copies of the same arithmetic.
 *
 * @param nodes         Positioned nodes.
 * @param canvasPx      Measured canvas; null before measurement.
 * @param obstructionPx Raw bottom obstruction in px.
 * @return A `"x y w h"` viewBox.
 */
function autofitFor(
	nodes: Positioned[],
	canvasPx: CanvasPx | null,
	obstructionPx: number
) {
	const size = canvasPx?.w ? canvasPx : null;
	const canvasH = size?.h || AUTOFIT_FALLBACK_H;
	// Floor the band above LOD: it can't shrink past card-readable.
	const inset = Math.min(
		effectiveInset( canvasH, obstructionPx ),
		maxInsetBeforeLOD( {
			canvasH,
			bboxH: nodesBBox( nodes )?.h ?? 0,
			detailScale: LOD_FLOOR_SCALE,
			fill: AUTOFIT_FILL,
		} )
	);
	return tightViewBoxFor( nodes, size, inset );
}

/**
 * Arrow-key pan distance, as a fraction of the viewport per keypress.
 */
const PAN_STEP = 0.08;

/**
 * Arrow-key pan distance while shift is held.
 */
const PAN_STEP_FAST = 0.25;

/**
 * The keys the canvas answers beside the arrows and the zoom keys, by what
 * each does. A key absent from all three tables is left to the page.
 */
const KEY_ACTIONS: Record< string, 'enter' | 'escape' | 'fit' > = {
	Enter: 'enter',
	Escape: 'escape',
	0: 'fit',
};

/**
 * On-screen edge count above which the flow animation is dropped. Every
 * animated edge repaints, and a canvas full of them pegs the rasteriser long
 * before the motion tells a reader anything.
 */
const EDGE_FLOW_MAX = 40;

/**
 * Read a `"x y w h"` viewBox string back into a rect.
 *
 * @param str A viewBox attribute value.
 * @return The rect, or a fallback-sized box at the origin when the string is
 *         malformed.
 */
function parseViewBox( str: string ): Box {
	const parts = str.split( /\s+/ ).map( Number );
	if ( parts.length !== 4 || parts.some( Number.isNaN ) ) {
		return { x: 0, y: 0, w: AUTOFIT_FALLBACK_W, h: AUTOFIT_FALLBACK_H };
	}
	return { x: parts[ 0 ], y: parts[ 1 ], w: parts[ 2 ], h: parts[ 3 ] };
}

/**
 * How much of a view, in world units, the transcript hides at its bottom.
 *
 * @param view  The viewBox whose hidden height is measured.
 * @param px    The canvas, in pixels.
 * @param under Pixels the transcript covers.
 * @return The hidden height.
 */
function hiddenOf(
	view: Pick< Box, 'h' >,
	px: Pick< Box, 'h' >,
	under: number
) {
	return px.h ? ( effectiveInset( px.h, under ) * view.h ) / px.h : 0;
}

const EdgeWire = memo(
	/**
	 * One wire, memoized on what it draws, so a poll re-renders only the wires
	 * whose flow, highlight or path changed.
	 *
	 * @param props The wire's path and classes, its ends and its handler.
	 * @return The wire's `<g>`.
	 */
	function EdgeWire( {
		d,
		className,
		stub,
		title,
		from,
		to,
		onSelectEdge,
	}: {
		/** Path `d`. */
		d: string;
		/** The path's classes. */
		className: string;
		/** Clipped at the viewport, so no arrow. */
		stub: boolean;
		/** Registration event to title it with. */
		title: string | null;
		/** Source node id. */
		from: string;
		/** Destination node id. */
		to: string;
		/**
		 * Edit mode's hit-target handler, or null where the wire takes no
		 * click.
		 */
		onSelectEdge: ( ( edge: EdgeEnds ) => void ) | null;
	} ) {
		return (
			<g>
				{ title && <title>{ title }</title> }
				<path
					className={ className }
					d={ d }
					markerEnd={
						stub ? undefined : 'url(#topology-arrow-active)'
					}
				/>
				{ onSelectEdge && (
					<path
						className="topology-edge-hit"
						d={ d }
						onMouseDown={ ( ev ) => {
							ev.stopPropagation();
							onSelectEdge( { from, to } );
						} }
						onPointerDown={ ( ev ) => ev.stopPropagation() }
					/>
				) }
			</g>
		);
	}
);

/** What the canvas hands its overlay. */
export interface CanvasOverlayArgs {
	/**
	 * A node's card as drawn, in world units, floored on screen as the canvas
	 * floors every card. It answers a card culled just off-screen too, so an
	 * overlay hung from one keeps drawing and pans in with it; null for a
	 * node with no position.
	 */
	positionOf: ( id: string ) => Box | null;
	/**
	 * The canvas's id prefix, whose card clips and bloom an overlay may draw
	 * through.
	 */
	surface: string;
	/**
	 * The canvas draws detail rather than bare rects, so its cards bloom.
	 */
	showDetail: boolean;
	/**
	 * Pans the canvas the least distance that shows a box, in world units,
	 * clear of the transcript.
	 */
	reveal: ( box: Box ) => void;
}

/**
 * The drafting-room canvas: one raw `<svg>` holding the grid, the include
 * hulls, the edges, and a card per node. It owns every canvas gesture — pan
 * by drag or two-finger swipe, cursor-anchored pinch and wheel zoom, `=`/`-`
 * zoom about the centre, `0` to autofit, arrow-key pan,
 * node drag, hull drag, and the port-to-port wire drag — plus viewport
 * autofit, viewport culling, and the level-of-detail drop to bare rects when
 * cards zoom below readable size. Focus stays on the `<svg>`, which names the
 * active card through `aria-activedescendant`. With it focused and a card
 * selected, the arrows move the selection to the nearest card that way
 * (`nearestInDirection`), the view panning to show it; Enter on a selected
 * owner opens its sidecars, Enter with nothing selected selects the card
 * nearest the middle of the view, and Esc clears the selection.
 * Layout (positions, viewport) comes from LayoutContext, not from props.
 *
 * @param props The graph, the selection and hover, and the gesture callbacks.
 * @return The canvas `<svg>`.
 */
export default function SchematicCanvas( {
	parsed,
	selectedId,
	onSelect,
	onDeselect,
	hoveredId,
	onHover,
	rateRef,
	viewportDelta,
	onConnect,
	interactive = true,
	editMode = false,
	selectedEdge = null,
	onSelectEdge,
	driftIds = null,
	hulls = [],
	selectedHull = null,
	onSelectHull,
	onOpenSidecars,
	onEnterSidecars,
	overlay,
	overlayActive = null,
	svgRef: hostSvgRef,
}: {
	/**
	 * Graph to draw: `{ nodes, edges }`. Only nodes carrying a position
	 * override are rendered.
	 */
	parsed: CanvasGraph;
	/** Id of the selected node, or null. */
	selectedId: string | null;
	/** A card was clicked without dragging. */
	onSelect: ( id: string ) => void;
	/**
	 * The background was clicked while something was selected — a node, an
	 * edge or a hull.
	 */
	onDeselect: () => void;
	/**
	 * Id of the hovered node; lifted so the Inspector drives the same
	 * highlight.
	 */
	hoveredId: string | null;
	/** The pointer entered a card, or left one. */
	onHover: ( id: string | null ) => void;
	/**
	 * `useGraphRates` ref whose `.current` maps a node id to its rate entry.
	 * Passed in edit mode too; `editMode` is what keeps a draft's cards
	 * undimmed.
	 */
	rateRef: MutableRefObject< Map< string, RateEntry > >;
	/**
	 * Stored offset from autofit, applied once the first autofit is known.
	 */
	viewportDelta: ViewportDelta | null;
	/**
	 * A wire was dropped on an IN port. Omitting it disables wire drags.
	 */
	onConnect?: ( fromId: string, toId: string ) => void;
	/** Gate for every gesture. Default true. */
	interactive?: boolean;
	/**
	 * Draft-only affordances: the edge hit-targets and the wire-source port
	 * styling. Default false.
	 */
	editMode?: boolean;
	/** The selected edge, or null. */
	selectedEdge?: EdgeEnds | null;
	/** An edge hit-target was clicked; edit mode only. */
	onSelectEdge?: ( edge: EdgeEnds ) => void;
	/**
	 * Runtime drift, painted `is-drift`: a worker's nodes outside its .tsl,
	 * or the browser graph's console-made ones. Null means no drift
	 * information.
	 */
	driftIds?: Set< string > | null;
	/** One soft hull per include, at any depth. */
	hulls?: Hull[];
	/** Include name of the selected hull, or null. */
	selectedHull?: string | null;
	/** A hull was pressed. */
	onSelectHull?: ( include: string ) => void;
	/** A card's "…" was pressed; omitted draws none. */
	onOpenSidecars?: ( id: string, trigger: SVGElement ) => void;
	/**
	 * Enter on a selected owner: open its sidecars, never close them.
	 */
	onEnterSidecars?: ( id: string ) => void;
	/**
	 * Draws over the cards, in world units, so it pans and zooms with them.
	 * While it draws something, a background click deselects rather than
	 * autofitting, so its host can close it, and the keys that pick, Enter
	 * and Esc go to the overlay.
	 */
	overlay?: ( canvas: CanvasOverlayArgs ) => ReactNode;
	/**
	 * The overlay's card its keys act on, which the canvas names as its
	 * active card while the overlay draws.
	 */
	overlayActive?: string | null;
	/**
	 * Takes the canvas `<svg>`, for a host that asks whether an event landed
	 * on it.
	 */
	svgRef?: MutableRefObject< SVGSVGElement | null >;
} ) {
	const { positionOverrides, onPositionChange, viewport, onViewportChange } =
		useLayoutContext();
	const { bottomObstructionPx } = useChrome();
	const { classCatalog } = useCatalog();
	const surface = useCardSurface();
	const edges = useMemo( () => parsed?.edges ?? [], [ parsed ] );
	const hullPaths = useMemo(
		() =>
			hulls
				.map( ( h ) => {
					const rects = h.nodeIds
						.map( ( id ) => positionOverrides[ id ] )
						.filter( Boolean )
						.map( ( p ) => ( {
							x: p.x,
							y: p.y,
							w: NODE_W,
							h: NODE_H,
						} ) );
					const geo = hullGeometry( rects );
					return {
						include: h.include,
						depth: h.depth ?? 0,
						d: geo.d,
						area: geo.area,
						poly: geo.poly,
					};
				} )
				.filter( ( h ) => h.d )
				// Parents under children; equal depth paints biggest-first.
				.sort(
					( a, b ) =>
						a.depth - b.depth ||
						b.area - a.area ||
						a.include.localeCompare( b.include )
				),
		[ hulls, positionOverrides ]
	);
	// Complete position map; render only positioned nodes (new ones lag).
	const nodes = useMemo(
		() =>
			( parsed?.nodes ?? [] )
				.filter( ( n ) => positionOverrides[ n.id ] )
				.map(
					( n ): PlacedNode => ( {
						...n,
						position: positionOverrides[ n.id ],
					} )
				),
		[ parsed, positionOverrides ]
	);

	// Committed nodes, for the effects that read them without listing them.
	const nodesRef = useRef( nodes );
	nodesRef.current = nodes;

	// Active-drag state; snap + commit happen on pointerup.
	const [ drag, setDrag ] = useState< NodeDrag | null >( null );
	// Where the pointer rests on a hull: { point, fallback, under, paths }.
	const [ hullHover, setHullHover ] = useState< {
		point: Position;
		fallback: string;
		under: string;
		paths: typeof hullPaths;
	} | null >( null );
	const [ hullDrag, setHullDrag ] = useState< HullDrag | null >( null );
	// Set when the pointer-down crossed the threshold; suppresses selection.
	const draggedRef = useRef( false );
	// The same, for a hull drag: a plain click must not commit a reposition.
	const hullDraggedRef = useRef( false );

	const displayNodes = useMemo( () => {
		if ( ! drag ) {
			return nodes;
		}
		return nodes.map( ( n ) =>
			n.id === drag.nodeId ? { ...n, position: drag.currentPos } : n
		);
	}, [ nodes, drag ] );

	const nodeById = useMemo( () => {
		const map = new Map< string, PlacedNode >();
		displayNodes.forEach( ( n ) => map.set( n.id, n ) );
		return map;
	}, [ displayNodes ] );
	// The autofit box a persisted viewport delta is measured against.
	const autofitBoxRef = useRef< Box | null >( null );
	// Commit a viewport, and with it its delta from the current autofit.
	const setViewport = useCallback(
		( vp: Box | null ) => {
			if ( ! onViewportChange ) {
				return;
			}
			const autofit = autofitBoxRef.current;
			onViewportChange(
				vp,
				vp && autofit ? deltaFromAutofit( vp, autofit ) : null
			);
		},
		[ onViewportChange ]
	);
	// A drop keeps the camera: the live view, measured against the moved fit.
	const keepView = ( moved: Record< string, Position > ) => {
		if ( ! onViewportChange ) {
			return;
		}
		const vp = liveViewportRef.current ?? autofitBoxRef.current;
		const after = nodesRef.current.map( ( n ) =>
			moved[ n.id ] ? { ...n, position: moved[ n.id ] } : n
		);
		const fit = parseViewBox(
			autofitFor( after, canvasPx, bottomObstructionPx )
		);
		onViewportChange( vp, vp ? deltaFromAutofit( vp, fit ) : null );
	};
	// The box the last gesture committed, so a burst between renders chains.
	const liveViewportRef = useRef( viewport );
	liveViewportRef.current = viewport;
	// Active pan drag on the empty canvas (stable start origin per move).
	const panRef = useRef< Pan | null >( null );
	// Hover gate: with focus, what lets the keys act without stealing them.
	const canvasHoverRef = useRef( false );

	// One press per pointerdown/mousedown pair, for cards and for ports.
	const dragDownGuard = useRef< DownGuard | null >( null );
	const dragGuard = ( dragDownGuard.current ||= makeDownGuard() );
	const portDownGuard = useRef< DownGuard | null >( null );
	const portGuard = ( portDownGuard.current ||= makeDownGuard() );

	// The <svg>: canvas measurement, the wheel listener, and projection.
	const svgRef = useRef< SVGSVGElement | null >( null );
	// The canvas's own ref, mirrored into the host's when it passes one.
	const attachSvg = useCallback(
		( el: SVGSVGElement | null ) => {
			svgRef.current = el;
			if ( hostSvgRef ) {
				hostSvgRef.current = el;
			}
		},
		[ hostSvgRef ]
	);

	// Wire-drag state; port hits stopPropagation so this and pan don't fight.
	const [ wireDrag, setWireDrag ] = useState< WireDrag | null >( null );
	// Mirror for window-level listeners that would otherwise read stale state.
	const wireDragRef = useRef< WireDrag | null >( null );
	const updateWireDrag = useCallback( ( next: WireDrag | null ) => {
		wireDragRef.current = next;
		setWireDrag( next );
	}, [] );

	// Port hit radius (SVG units); well under node spacing.
	const PORT_HIT_R = 24;

	// Window-level wire-drag listeners; useCallback keeps closures fresh.
	const handleWindowWireMove = useCallback(
		( e: MouseEvent ) => {
			const current = wireDragRef.current;
			if ( ! current ) {
				return;
			}
			const svg = svgRef.current;
			if ( ! svg ) {
				return;
			}
			const local = screenToSvg( svg, e.clientX, e.clientY );
			// Nearest DRAWN IN port within PORT_HIT_R, never the source.
			let snapTargetId: string | null = null;
			let bestDist = PORT_HIT_R;
			for ( const n of nodes ) {
				if (
					n.id === current.fromId ||
					! acceptsFill( n, classCatalog )
				) {
					continue;
				}
				const port = inPort( n );
				const dx = local.x - port.x;
				const dy = local.y - port.y;
				const d = Math.sqrt( dx * dx + dy * dy );
				if ( d <= bestDist ) {
					bestDist = d;
					snapTargetId = n.id;
				}
			}
			updateWireDrag( {
				...current,
				x2: local.x,
				y2: local.y,
				hoveredId: snapTargetId,
			} );
		},
		[ nodes, classCatalog, updateWireDrag ]
	);

	const handleWindowWireUp = useCallback( () => {
		const current = wireDragRef.current;
		if ( ! current ) {
			return;
		}
		const { fromId, hoveredId: snapId } = current;
		updateWireDrag( null );
		if ( snapId && onConnect ) {
			onConnect( fromId, snapId );
		}
	}, [ onConnect, updateWireDrag ] );

	const handlePortPointerDown = useCallback(
		( nodeId: string, e: CardEvent< SVGCircleElement > ) => {
			if ( ! interactive || ! onConnect || e.button !== 0 ) {
				return;
			}
			if ( ! portGuard.shouldHandle( e ) ) {
				return;
			}
			e.stopPropagation();
			const svg = svgRef.current;
			if ( ! svg ) {
				return;
			}
			// Window listeners (not SVG capture): survive Safari post-drop.
			const onMove = ( me: MouseEvent ) => handleWindowWireMove( me );
			// The drop target rides wireDragRef; mouseup carries nothing new.
			const onUp = () => {
				handleWindowWireUp();
				window.removeEventListener( 'mousemove', onMove );
				window.removeEventListener( 'mouseup', onUp );
			};
			window.addEventListener( 'mousemove', onMove );
			window.addEventListener( 'mouseup', onUp );
			const node = nodes.find( ( n ) => n.id === nodeId );
			if ( ! node ) {
				return;
			}
			const { x: x1, y: y1 } = outPort( node );
			updateWireDrag( {
				fromId: nodeId,
				x1,
				y1,
				x2: x1,
				y2: y1,
				hoveredId: null,
			} );
		},
		[
			interactive,
			onConnect,
			portGuard,
			nodes,
			updateWireDrag,
			handleWindowWireMove,
			handleWindowWireUp,
		]
	);

	// Track canvas px reactively so autofit + cull recompute on panel resize.
	const [ canvasPx, setCanvasPx ] = useState< CanvasPx >( { w: 0, h: 0 } );
	const measureCanvas = useCallback( () => {
		const el = svgRef.current;
		if ( el ) {
			setCanvasPx( { w: el.clientWidth, h: el.clientHeight } );
		}
	}, [] );
	useEffect( measureCanvas, [ measureCanvas ] );
	useContainerRefit( svgRef, measureCanvas, [ measureCanvas ], 0 );

	const defaultViewBox = useMemo(
		() => autofitFor( displayNodes, canvasPx, bottomObstructionPx ),
		[ displayNodes, canvasPx, bottomObstructionPx ]
	);
	const viewBox = viewport
		? `${ viewport.x } ${ viewport.y } ${ viewport.w } ${ viewport.h }`
		: defaultViewBox;
	const vb = viewport || parseViewBox( defaultViewBox );
	// The fit-all a background click and the `0` key both return to.
	const fitAll = () => setViewport( parseViewBox( defaultViewBox ) );
	// What the keys and `reveal` read when they fire.
	const keyStateRef = useRef< KeyState | null >( null );
	// One identity for the canvas's life, so a pan redraws no overlay.
	const reveal = useCallback( ( box: Box ) => {
		const {
			vb: view,
			canvasPx: px,
			bottomObstructionPx: under,
			setViewport: commit,
		} = keyStateOf( keyStateRef );
		const next = viewToShow( view, box, hiddenOf( view, px, under ) );
		if ( next !== view ) {
			commit( next );
		}
	}, [] );

	// The grid under everything: the graph's box with a margin each side.
	const gridBox = useMemo( () => {
		const box = nodesBBox( displayNodes );
		const margin = GRID_MARGIN;
		return box
			? {
					x: box.minX - margin,
					y: box.minY - margin,
					w: box.w + 2 * margin,
					h: box.h + 2 * margin,
			  }
			: { x: -margin, y: -margin, w: 2 * margin, h: 2 * margin };
	}, [ displayNodes ] );

	// Cull to the viewport so a huge graph doesn't put every card in the DOM.
	const { visibleIds, showDetail, scale, region, visibleRegion } = useMemo(
		() =>
			viewportCull( displayNodes, vb, canvasPx, {
				overscan: NODE_OVERSCAN,
				detailScale: LOD_DETAIL_SCALE,
			} ),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[ viewport, defaultViewBox, displayNodes, canvasPx ]
	);
	// Min node size in WORLD units to keep cards ≥ MIN_NODE_PX on screen.
	const minNodeWorld =
		Number.isFinite( scale ) && scale > 0 ? MIN_NODE_PX / scale : 0;
	const nodeRenderW = Math.max( NODE_W, minNodeWorld );
	const nodeRenderH = Math.max( NODE_H, minNodeWorld );
	// Built only when the overlay or a node moves, so a pan redraws none of it.
	const overlaid = useMemo(
		() =>
			overlay?.( {
				positionOf: ( id ) => {
					const at = nodeById.get( id )?.position;
					return at
						? { x: at.x, y: at.y, w: nodeRenderW, h: nodeRenderH }
						: null;
				},
				surface,
				showDetail,
				reveal,
			} ),
		[
			overlay,
			nodeById,
			surface,
			showDetail,
			nodeRenderW,
			nodeRenderH,
			reveal,
		]
	);
	keyStateRef.current = {
		vb,
		canvasPx,
		bottomObstructionPx,
		selectedId,
		onSelect,
		onDeselect,
		onEnterSidecars,
		fitAll,
		setViewport,
		nodeRenderW,
		nodeRenderH,
		overlaid,
	};
	// Re-derive that basis whenever the nodes or the canvas move.
	useEffect( () => {
		autofitBoxRef.current = parseViewBox(
			autofitFor( nodesRef.current, canvasPx, bottomObstructionPx )
		);
	}, [ nodes, canvasPx, bottomObstructionPx ] );
	// Membership and extent: a layout re-laying the same nodes moves the fit.
	const fitKey = useMemo( () => {
		const box = nodesBBox( nodes );
		const ids = nodes.map( ( n ) => n.id ).sort();
		return box
			? [ ...ids, box.minX, box.minY, box.maxX, box.maxY ].join( '\n' )
			: '';
	}, [ nodes ] );
	// Fit once, then TRACK autofit until a pan: the node set arrives late.
	useEffect( () => {
		const autofit = autofitBoxRef.current;
		if ( '' === fitKey || ! autofit ) {
			return;
		}
		if ( ! viewport ) {
			setViewport(
				viewportDelta
					? viewportFromDelta( viewportDelta, autofit )
					: autofit
			);
			return;
		}
		// No delta alongside a live viewport = the parent drives it directly.
		if ( ! viewportDelta || ! isAutofitView( viewportDelta ) ) {
			return;
		}
		if ( ! boxesEqual( autofit, viewport ) ) {
			setViewport( autofit );
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ viewport, viewportDelta, fitKey, setViewport ] );

	// On resize, rewrite the viewport to track autofit without a full re-fit.
	const viewportRef = useRef( viewport );
	viewportRef.current = viewport;
	const prevSurfaceRef = useRef< { px: CanvasPx; inset: number } | null >(
		null
	);
	useEffect( () => {
		const prev = prevSurfaceRef.current;
		if ( ! canvasPx.w || ! canvasPx.h ) {
			return; // unmeasured — keep the baseline for the first real measure
		}
		const effInset = effectiveInset( canvasPx.h, bottomObstructionPx );
		const cur = { px: canvasPx, inset: effInset };
		if (
			! prev?.px?.w ||
			! prev?.px?.h ||
			( prev.px.w === canvasPx.w &&
				prev.px.h === canvasPx.h &&
				prev.inset === effInset )
		) {
			prevSurfaceRef.current = cur;
			return;
		}
		const vp = viewportRef.current;
		if ( ! vp ) {
			// Uncontrolled: the fit-once effect above re-fits on its own.
			prevSurfaceRef.current = cur;
			return;
		}
		prevSurfaceRef.current = cur;
		// Committed nodes so a resize mid-drag fits the settled layout.
		const currentNodes = nodesRef.current;
		// Re-derive the viewport against the new autofit, holding its delta.
		const oldBox = parseViewBox(
			autofitFor( currentNodes, prev.px, prev.inset )
		);
		const newBox = parseViewBox(
			autofitFor( currentNodes, canvasPx, effInset )
		);
		const delta = deltaFromAutofit( vp, oldBox );
		const next = delta ? viewportFromDelta( delta, newBox ) : vp;
		if ( next !== vp ) {
			setViewport( next );
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ canvasPx, bottomObstructionPx ] );

	// Guarded, so a mount that wants no hover reporting can omit onHover.
	const setHovered = ( id: string | null ) => {
		if ( onHover ) {
			onHover( id );
		}
	};

	// Zoom by `factor` (>1 zooms out) around the screen point given.
	const zoomAt = (
		svg: SVGSVGElement,
		factor: number,
		clientX: number,
		clientY: number
	) => {
		const world = screenToSvg( svg, clientX, clientY );
		const current =
			liveViewportRef.current || parseViewBox( defaultViewBox );
		// Unmeasured: fall back to the viewBox size (keeps aspect + factor).
		const cs =
			canvasPx.w && canvasPx.h
				? canvasPx
				: { w: current.w, h: current.h };
		// Work in scale-space (px/world) so zoom limits are ABSOLUTE.
		const baseVb = parseViewBox( defaultViewBox );
		const fitScale = Math.min( cs.w / baseVb.w, cs.h / baseVb.h );
		const curScale = Math.min( cs.w / current.w, cs.h / current.h );
		const minScale = fitScale * ZOOM_MIN;
		const maxScale = Math.max( fitScale, SCALE_MAX );
		const nextScale = Math.max(
			minScale,
			Math.min( maxScale, curScale / factor )
		);
		// Zoomed regions take the CANVAS aspect (no letterboxing).
		const nextW = cs.w / nextScale;
		const nextH = cs.h / nextScale;
		// Anchor on cursor SCREEN fraction, not world (diverges on letterbox).
		const rect = svg.getBoundingClientRect();
		const fracX = rect.width ? ( clientX - rect.left ) / rect.width : 0.5;
		const fracY = rect.height ? ( clientY - rect.top ) / rect.height : 0.5;
		liveViewportRef.current = {
			x: world.x - fracX * nextW,
			y: world.y - fracY * nextH,
			w: nextW,
			h: nextH,
		};
		setViewport( liveViewportRef.current );
	};
	const zoomAtRef = useRef( zoomAt );
	zoomAtRef.current = zoomAt;

	// A swipe moves the view by its travel, screen pixels to canvas units.
	const panBy = ( dx: number, dy: number ) => {
		const current =
			liveViewportRef.current || parseViewBox( defaultViewBox );
		const cs =
			canvasPx.w && canvasPx.h
				? canvasPx
				: { w: current.w, h: current.h };
		const unit = Math.max( current.w / cs.w, current.h / cs.h );
		liveViewportRef.current = {
			x: current.x + dx * unit,
			y: current.y + dy * unit,
			w: current.w,
			h: current.h,
		};
		setViewport( liveViewportRef.current );
	};
	const panByRef = useRef( panBy );
	panByRef.current = panBy;

	// Swipe pans, wheel and pinch zoom; non-passive so preventDefault() holds.
	useEffect( () => {
		const el = svgRef.current;
		if ( ! el ) {
			return undefined;
		}
		const verdict = createWheelStream();
		const onWheel = ( e: WheelEvent ) => {
			e.preventDefault();
			if ( 'pan' === verdict( e ) ) {
				panByRef.current( e.deltaX, e.deltaY );
				return;
			}
			const notches = wheelNotches( e );
			if ( 0 === notches ) {
				return;
			}
			zoomAtRef.current(
				el,
				Math.pow( ZOOM_STEP, notches ),
				e.clientX,
				e.clientY
			);
		};
		// Safari sends a pinch as gesture events carrying the running scale.
		let pinched = 1;
		const onGestureStart = ( e: GestureEvent ) => {
			e.preventDefault();
			pinched = 1;
		};
		const onGestureChange = ( e: GestureEvent ) => {
			e.preventDefault();
			zoomAtRef.current( el, pinched / e.scale, e.clientX, e.clientY );
			pinched = e.scale;
		};
		el.addEventListener( 'wheel', onWheel, { passive: false } );
		el.addEventListener( 'gesturestart', onGestureStart, {
			passive: false,
		} );
		el.addEventListener( 'gesturechange', onGestureChange, {
			passive: false,
		} );
		return () => {
			el.removeEventListener( 'wheel', onWheel );
			el.removeEventListener( 'gesturestart', onGestureStart );
			el.removeEventListener( 'gesturechange', onGestureChange );
		};
	}, [] );

	// @longform Arrows and zoom keys act on a hovered or focused canvas, the
	// arrows moving a selection only with focus; Enter, Esc and `0` want focus.
	useEffect( () => {
		const onKey = ( e: KeyboardEvent ) => {
			const dir = ARROWS[ e.key ];
			const zoom = KEY_ZOOM[ e.key ];
			const act = KEY_ACTIONS[ e.key ];
			if (
				( ! dir && ! zoom && ! act ) ||
				e.defaultPrevented ||
				e.ctrlKey ||
				e.metaKey ||
				e.altKey
			) {
				return;
			}
			const svg = svgRef.current;
			const focused = !! svg && svg.ownerDocument.activeElement === svg;
			if ( ! focused && ! ( canvasHoverRef.current && ! act ) ) {
				return;
			}
			if ( isTypingTarget( e.target ) ) {
				return;
			}
			const keys = keyStateOf( keyStateRef );
			// An overlay drawn over the cards takes the keys that pick.
			const picking = focused && ! keys.overlaid;
			const selected = picking
				? nodesRef.current.find( ( n ) => n.id === keys.selectedId )
				: undefined;
			/**
			 * Every card's box as the canvas draws it.
			 *
			 * @return The boxes.
			 */
			const cardBoxes = (): Array< Box & { id: string } > =>
				nodesRef.current.map( ( n ) => ( {
					id: n.id,
					x: n.position.x,
					y: n.position.y,
					w: keys.nodeRenderW,
					h: keys.nodeRenderH,
				} ) );
			if ( 'escape' === act ) {
				if ( selected ) {
					e.preventDefault();
					keys.onDeselect?.();
				}
				return;
			}
			if ( 'enter' === act ) {
				if ( ! picking ) {
					return;
				}
				if ( selected ) {
					if (
						( selected.sidecars?.length ?? 0 ) > 0 &&
						keys.onEnterSidecars
					) {
						e.preventDefault();
						keys.onEnterSidecars( selected.id );
					}
					return;
				}
				const view = keys.vb;
				const seen =
					view.h -
					hiddenOf( view, keys.canvasPx, keys.bottomObstructionPx );
				const middle = nearestTo(
					cardBoxes(),
					view.x + view.w / 2,
					view.y + seen / 2
				);
				if ( middle ) {
					e.preventDefault();
					keys.onSelect( middle.id );
					reveal( middle );
				}
				return;
			}
			if ( 'fit' === act ) {
				e.preventDefault();
				keys.fitAll();
				return;
			}
			e.preventDefault();
			if ( zoom ) {
				if ( ! svg ) {
					throw new Error( 'SchematicCanvas: canvas missing' );
				}
				const rect = svg.getBoundingClientRect();
				zoomAtRef.current(
					svg,
					zoom,
					rect.left + rect.width / 2,
					rect.top + rect.height / 2
				);
				return;
			}
			if ( ! dir ) {
				throw new Error( 'SchematicCanvas: arrow missing' );
			}
			if ( selected ) {
				const boxes = cardBoxes();
				const from = boxes.find( ( b ) => b.id === selected.id );
				const next = from && nearestInDirection( boxes, from, dir );
				if ( next ) {
					keys.onSelect( next.id );
					reveal( next );
				}
				return;
			}
			const cur = keys.vb;
			const step = e.shiftKey ? PAN_STEP_FAST : PAN_STEP;
			setViewport( {
				...cur,
				x: cur.x + dir[ 0 ] * cur.w * step,
				y: cur.y + dir[ 1 ] * cur.h * step,
			} );
		};
		document.addEventListener( 'keydown', onKey );
		return () => document.removeEventListener( 'keydown', onKey );
	}, [ setViewport, reveal ] );

	// Pan on background drag; a non-drag click becomes deselect/autofit.
	const handleBgPointerDown = ( e: ReactPointerEvent< SVGSVGElement > ) => {
		if ( e.button !== 0 ) {
			return;
		}
		const svg = e.currentTarget;
		svg.setPointerCapture( e.pointerId );
		const current = viewport || parseViewBox( defaultViewBox );
		const rect = svg.getBoundingClientRect();
		panRef.current = {
			startClient: { x: e.clientX, y: e.clientY },
			startVb: current,
			rect,
			dragged: false,
		};
	};
	const handleBgPointerMove = ( e: ReactPointerEvent< SVGSVGElement > ) => {
		if ( ! panRef.current ) {
			return;
		}
		const p = panRef.current;
		const dxScreen = e.clientX - p.startClient.x;
		const dyScreen = e.clientY - p.startClient.y;
		if (
			! p.dragged &&
			Math.abs( dxScreen ) <= DRAG_THRESHOLD &&
			Math.abs( dyScreen ) <= DRAG_THRESHOLD
		) {
			return;
		}
		p.dragged = true;
		// Read the actual rendered scale (min rect/vb) so pan matches cursor.
		const panScale = Math.min(
			p.rect.width / p.startVb.w,
			p.rect.height / p.startVb.h
		);
		const worldDx = dxScreen / panScale;
		const worldDy = dyScreen / panScale;
		setViewport( {
			x: p.startVb.x - worldDx,
			y: p.startVb.y - worldDy,
			w: p.startVb.w,
			h: p.startVb.h,
		} );
	};
	const handleBgPointerUp = ( e: ReactPointerEvent< SVGSVGElement > ) => {
		if ( ! panRef.current ) {
			return;
		}
		try {
			e.currentTarget.releasePointerCapture( e.pointerId );
		} catch ( _err ) {
			// Pointer capture may already be released; ignore.
		}
		const wasDragged = panRef.current.dragged;
		panRef.current = null;
		if ( ! wasDragged ) {
			// Clears a selection, a HULL or a drawn overlay too, else autofits.
			if ( selectedId || selectedEdge || selectedHull || overlaid ) {
				if ( onDeselect ) {
					onDeselect();
				}
			} else {
				fitAll();
			}
		}
	};

	const beginDrag = ( e: CardEvent, node: PlacedNode ) => {
		// Left-button only.
		if ( e.button !== 0 ) {
			return;
		}
		if ( ! dragGuard.shouldHandle( e ) ) {
			return;
		}
		e.stopPropagation();
		draggedRef.current = false;
		const svg = e.currentTarget.ownerSVGElement;
		const startSvg = screenToSvg( svg, e.clientX, e.clientY );
		setDrag( {
			nodeId: node.id,
			startSvg,
			originalPos: node.position,
			currentPos: node.position,
		} );
		// Safari's post-drag mousedown names no pointer to capture.
		if ( undefined !== e.pointerId ) {
			e.currentTarget.setPointerCapture( e.pointerId );
		}
	};

	const updateDrag = ( e: ReactPointerEvent< SVGGElement > ) => {
		if ( ! drag ) {
			return;
		}
		const svg = e.currentTarget.ownerSVGElement;
		const cur = screenToSvg( svg, e.clientX, e.clientY );
		const dx = cur.x - drag.startSvg.x;
		const dy = cur.y - drag.startSvg.y;
		if (
			Math.abs( dx ) > DRAG_THRESHOLD ||
			Math.abs( dy ) > DRAG_THRESHOLD
		) {
			draggedRef.current = true;
		}
		setDrag( {
			...drag,
			currentPos: {
				x: drag.originalPos.x + dx,
				y: drag.originalPos.y + dy,
			},
		} );
	};

	const endDrag = ( e: ReactPointerEvent< SVGGElement > ) => {
		if ( ! drag ) {
			return;
		}
		try {
			e.currentTarget.releasePointerCapture( e.pointerId );
		} catch ( _err ) {
			// Pointer capture may already be released; ignore.
		}
		if ( draggedRef.current && onPositionChange ) {
			const at = snapPosition( drag.currentPos.x, drag.currentPos.y );
			onPositionChange( drag.nodeId, at );
			keepView( { [ drag.nodeId ]: at } );
		}
		setDrag( null );
		// Reset the click-suppress flag once the click has read it.
		const wasDragged = draggedRef.current;
		setTimeout( () => {
			draggedRef.current = wasDragged ? true : false;
		}, 0 );
	};

	/**
	 * What a press at `point` on the path of hull `fallback` means, judged
	 * against the selection as it stands. `pick` is the hull a click selects,
	 * under the pass-through rule `hullAt` applies to a selection; `grab` is
	 * the hull a drag moves, which is the selection itself whenever the press
	 * lands inside it. The path's own include stands in when the point falls
	 * in the stroke's outer edge, past the polygon.
	 *
	 * @param point    The press, in canvas units.
	 * @param fallback Include of the path it landed on.
	 * @return The hull to select and the hull to drag.
	 */
	const judgeHull = useCallback(
		(
			point: Position,
			fallback: string
		): { pick: string; grab: string | null } => {
			const pick = hullAt( hullPaths, point, selectedHull ) ?? fallback;
			const held = hullPaths.find( ( h ) => h.include === selectedHull );
			const grab =
				held && hullContains( held.poly, point ) ? selectedHull : pick;
			return { pick, grab };
		},
		[ hullPaths, selectedHull ]
	);
	// A hover whose own hull has gone, unhovered, says nothing.
	const hullGone =
		!! hullHover?.fallback &&
		! hullPaths.some( ( h ) => h.include === hullHover.fallback );
	useEffect( () => {
		if ( hullGone ) {
			setHullHover( null );
		}
	}, [ hullGone ] );
	const hover = useMemo(
		() =>
			hullHover && ! hullGone
				? judgeHull( hullHover.point, hullHover.fallback )
				: null,
		[ hullHover, hullGone, judgeHull ]
	);

	// @longform The FOCUSED hull: the one the pointer holds, else selected —
	// selection is the sticky form of the same gesture. Members + inner wires
	// light; the rest fades.
	const focusedHull = hover?.grab ?? selectedHull;
	const focusedHullMembers = useMemo( () => {
		const hull = hulls.find( ( h ) => h.include === focusedHull );
		return hull ? new Set( hull.nodeIds ) : null;
	}, [ hulls, focusedHull ] );

	const pointOf = ( ev: HullEvent ) =>
		screenToSvg( ev.currentTarget.ownerSVGElement, ev.clientX, ev.clientY );
	const hullPress = ( ev: HullEvent, fallback: string ) =>
		judgeHull( pointOf( ev ), fallback );
	// @longform A judgement reads the point only through the hulls holding
	// it, so a move that keeps that set, on unchanged geometry, keeps the
	// state: moves fire at frame rate and would otherwise redraw each one.
	const restHull = ( point: Position, fallback: string ) => {
		const under = hullsUnder( hullPaths, point )
			.map( ( h ) => h.include )
			.join( '\n' );
		setHullHover( ( prev ) =>
			prev?.paths === hullPaths &&
			prev.under === under &&
			prev.fallback === fallback
				? prev
				: { point, fallback, under, paths: hullPaths }
		);
	};
	const hoverHull = ( ev: HullEvent, fallback: string ) =>
		restHull( pointOf( ev ), fallback );
	const canDragHull = !! onPositionChange && interactive;

	// Snapped so the outline lands exactly where the drag drew it.
	const hullDragDelta = ( d: HullDrag ) =>
		snapClusterDelta( d.origin, d.dx || 0, d.dy || 0 );

	// A hull drag moves EVERY member by one delta; the cluster keeps shape.
	const beginHullDrag = (
		ev: ReactPointerEvent< SVGPathElement >,
		include: string | null,
		pick: string
	) => {
		const hull = hulls.find( ( h ) => h.include === include );
		if ( ! hull || ! canDragHull || ev.button !== 0 ) {
			return;
		}
		ev.stopPropagation();
		hullDraggedRef.current = false;
		const svg = ev.currentTarget.ownerSVGElement;
		const start = screenToSvg( svg, ev.clientX, ev.clientY );
		try {
			ev.currentTarget.setPointerCapture( ev.pointerId );
		} catch {
			// jsdom / no pointer capture — the drag still tracks.
		}
		setHullDrag( {
			include,
			pick,
			start,
			origin: Object.fromEntries(
				hull.nodeIds
					.filter( ( id ) => positionOverrides[ id ] )
					.map( ( id ) => [ id, positionOverrides[ id ] ] )
			),
		} );
	};
	const updateHullDrag = ( ev: ReactPointerEvent< SVGPathElement > ) => {
		if ( ! hullDrag ) {
			return;
		}
		const svg = ev.currentTarget.ownerSVGElement;
		const at = screenToSvg( svg, ev.clientX, ev.clientY );
		const dx = at.x - hullDrag.start.x;
		const dy = at.y - hullDrag.start.y;
		if (
			Math.abs( dx ) > DRAG_THRESHOLD ||
			Math.abs( dy ) > DRAG_THRESHOLD
		) {
			hullDraggedRef.current = true;
		}
		setHullDrag( ( d ) => ( d ? { ...d, dx, dy } : d ) );
	};
	// A click SELECTS a hull; only a real drag commits a reposition.
	const endHullDrag = () => {
		if ( ! hullDrag ) {
			return;
		}
		const { origin, pick } = hullDrag;
		const dragged = hullDraggedRef.current;
		hullDraggedRef.current = false;
		setHullDrag( null );
		if ( ! dragged ) {
			onSelectHull?.( pick );
			return;
		}
		const { dx, dy } = hullDragDelta( hullDrag );
		const moved: Record< string, Position > = {};
		for ( const [ id, pos ] of Object.entries< Position >( origin ) ) {
			moved[ id ] = { x: pos.x + dx, y: pos.y + dy };
			onPositionChange( id, moved[ id ] );
		}
		keepView( moved );
	};

	// A cancelled press (a touch turned scroll) neither selects nor moves.
	const cancelHullDrag = () => {
		hullDraggedRef.current = false;
		setHullDrag( null );
	};

	// The latest gesture handlers, read through `cardEvents` at event time.
	const latest = {
		beginDrag,
		updateDrag,
		endDrag,
		setHovered,
		handlePortPointerDown,
		nodeById,
		onSelect,
		onOpenSidecars,
	};
	const gestures = useRef( latest );
	gestures.current = latest;
	// One identity for the canvas's life, so a handler never re-renders a card.
	const cardEvents = useMemo(
		(): CardEvents => ( {
			select: ( ev, id ) => {
				ev.stopPropagation();
				// Suppress selection after a real drag.
				if ( draggedRef.current ) {
					draggedRef.current = false;
					return;
				}
				gestures.current.onSelect?.( id );
			},
			down: ( ev, id ) => {
				const node = gestures.current.nodeById.get( id );
				if ( ! node ) {
					throw new Error( 'SchematicCanvas: card node missing' );
				}
				gestures.current.beginDrag( ev, node );
			},
			move: ( ev ) => gestures.current.updateDrag( ev ),
			up: ( ev ) => gestures.current.endDrag( ev ),
			hover: ( id ) => gestures.current.setHovered( id ),
			port: ( ev, id ) =>
				gestures.current.handlePortPointerDown( id, ev ),
			// The "…" owns its press: nothing selects, drags or wires under it.
			hold: ( ev ) => ev.stopPropagation(),
			sidecars: ( ev, id ) => {
				ev.stopPropagation();
				gestures.current.onOpenSidecars?.( id, ev.currentTarget );
			},
		} ),
		[]
	);

	/**
	 * One visible node's frame, for the bloom-filtered layer, and its live
	 * readouts, for the layer above it. Off-viewport nodes draw nothing,
	 * except the one being dragged.
	 *
	 * @param n A positioned node from `displayNodes`.
	 * @return The pair, or null when culled.
	 */
	const renderNode = (
		n: PlacedNode
	): { card: ReactElement; readout: ReactElement } | null => {
		const isDragging = !! drag && drag.nodeId === n.id;
		if ( ! visibleIds.has( n.id ) && ! isDragging ) {
			return null;
		}
		const isHovered = n.id === hoveredId;
		const isFaded =
			( !! hoveredId && ! isHovered ) ||
			!! ( focusedHullMembers && ! focusedHullMembers.has( n.id ) );
		const isSelected = n.id === selectedId;
		const rate = rateRef?.current?.get( n.id );
		// Idle: no count since the last poll. Focus of any kind keeps full ink.
		const isIdle =
			! editMode &&
			!! rateRef &&
			! isSelected &&
			! isHovered &&
			! focusedHullMembers?.has( n.id ) &&
			! ( ( rate?.rate ?? 0 ) > 0 );
		const { x, y } = n.position;
		return {
			card: (
				<NodeCard
					key={ n.id }
					surface={ surface }
					id={ n.id }
					cls={ n.class }
					x={ x }
					y={ y }
					w={ nodeRenderW }
					h={ nodeRenderH }
					showDetail={ showDetail }
					isSelected={ isSelected }
					isActive={ isSelected && ! overlaid }
					isHovered={ isHovered }
					isFaded={ isFaded }
					isDragging={ isDragging }
					isIdle={ isIdle }
					isDrift={ !! driftIds?.has( n.id ) }
					isBorrowed={
						Array.isArray( n.origin ) && n.origin.length > 0
					}
					isPaused={ 'PAUSED' === n.polling }
					hasIn={ acceptsFill( n, classCatalog ) }
					isSnapTarget={ wireDrag?.hoveredId === n.id }
					hasOut={ hasTarget( n, classCatalog ) }
					isEdit={ editMode }
					isWireSource={ interactive && !! onConnect }
					hasSidecars={
						!! onOpenSidecars && ( n.sidecars?.length ?? 0 ) > 0
					}
					events={ cardEvents }
				/>
			),
			readout: (
				<NodeReadout
					key={ n.id }
					surface={ surface }
					x={ x }
					y={ y }
					isFaded={ isFaded }
					isDragging={ isDragging }
					isIdle={ isIdle }
					rated={ !! rateRef }
					sparkPath={
						rateRef ? sparklinePath( rate?.history ) : null
					}
					rateText={ rateRef ? formatNodeRate( rate?.rate ) : null }
					count={ n.count }
				/>
			),
		};
	};
	const drawn = displayNodes
		.map( renderNode )
		.filter( ( pair ) => null !== pair );
	const selectedAt =
		overlaid || null === selectedId
			? null
			: nodeById.get( selectedId )?.position;
	let activeId;
	if ( overlaid ) {
		activeId = overlayActive && cardDomId( surface, overlayActive );
	} else if ( null !== selectedId && visibleIds.has( selectedId ) ) {
		activeId = cardDomId( surface, selectedId );
	}
	return (
		<svg
			ref={ attachSvg }
			className="topology-canvas-svg"
			style={ bloomVars( surface ) }
			viewBox={ viewBox }
			preserveAspectRatio="xMidYMid meet"
			tabIndex={ 0 }
			role="application"
			aria-label={ __( 'Topology canvas', 'newspack-nodes' ) }
			aria-activedescendant={ activeId || undefined }
			// A click on a "…" would focus it; the canvas keeps focus instead.
			onFocus={ ( e ) =>
				e.target !== e.currentTarget &&
				e.currentTarget.focus( { preventScroll: true } )
			}
			onPointerDown={ ( e ) => {
				e.currentTarget.focus( { preventScroll: true } );
				handleBgPointerDown( e );
			} }
			onPointerMove={ handleBgPointerMove }
			onPointerUp={ handleBgPointerUp }
			onPointerCancel={ handleBgPointerUp }
			onPointerEnter={ () => {
				canvasHoverRef.current = true;
			} }
			onPointerLeave={ () => {
				canvasHoverRef.current = false;
			} }
		>
			<defs>
				{ /* Half-step grid offset; intersections on node centers. */ }
				<pattern
					id="topology-grid"
					x={ X_PAD + NODE_W / 2 }
					y={ Y_PAD + NODE_H / 2 }
					width={ X_STEP / 2 }
					height={ Y_STEP / 2 }
					patternUnits="userSpaceOnUse"
				>
					<path
						d={ `M ${ X_STEP / 2 } 0 L 0 0 0 ${ Y_STEP / 2 }` }
						className="topology-grid-line"
					/>
				</pattern>
				<marker
					id="topology-arrow"
					viewBox="0 0 10 10"
					refX="9"
					refY="5"
					markerWidth="6"
					markerHeight="6"
					orient="auto"
				>
					<path
						d="M0,0 L10,5 L0,10 z"
						className="topology-arrow-head"
					/>
				</marker>
				<marker
					id="topology-arrow-active"
					viewBox="0 0 10 10"
					refX="9"
					refY="5"
					markerWidth="6"
					markerHeight="6"
					orient="auto"
				>
					<path
						d="M0,0 L10,5 L0,10 z"
						className="topology-arrow-head topology-arrow-head--active"
					/>
				</marker>
				{ /* Group bloom: one blur pass; region pinned to viewport. */ }
				<NodeCardDefs
					surface={ surface }
					region={ visibleRegion }
					scale={ scale }
				/>
			</defs>

			{ /* The graph's box plus a margin, so a pan needs no re-render. */ }
			<rect
				x={ gridBox.x }
				y={ gridBox.y }
				width={ gridBox.w }
				height={ gridBox.h }
				fill="url(#topology-grid)"
				pointerEvents="none"
			/>

			{ /* One soft hull per include; overlapping where a node is shared. */ }
			<g className="topology-hulls">
				{ hullPaths.map( ( h ) => {
					const isDragging = hullDrag?.include === h.include;
					// SNAPPED: the outline lands where the drag drew it.
					const snapped = isDragging
						? hullDragDelta( hullDrag )
						: null;
					const offset = snapped
						? `translate(${ snapped.dx },${ snapped.dy })`
						: undefined;
					return (
						<path
							key={ h.include }
							className={ `topology-hull topology-hull--${ hullColorIndex(
								h.include
							) }${
								hover?.pick === h.include ? ' is-hovered' : ''
							}${
								selectedHull === h.include ? ' is-selected' : ''
							}${ isDragging ? ' is-dragging' : '' }` }
							data-include={ h.include }
							d={ h.d }
							transform={ offset }
							onMouseEnter={ ( ev ) =>
								! hullDrag && hoverHull( ev, h.include )
							}
							onMouseMove={ ( ev ) =>
								! hullDrag && hoverHull( ev, h.include )
							}
							onMouseLeave={ () => setHullHover( null ) }
							onMouseDown={ ( ev ) =>
								! canDragHull &&
								onSelectHull?.(
									hullPress( ev, h.include ).pick
								)
							}
							onPointerDown={ ( ev ) => {
								const { pick, grab } = hullPress(
									ev,
									h.include
								);
								beginHullDrag( ev, grab, pick );
							} }
							onPointerMove={ updateHullDrag }
							onPointerUp={ endHullDrag }
							onPointerCancel={ cancelHullDrag }
						/>
					);
				} ) }
			</g>

			{ showDetail &&
				( () => {
					// @longform Bloom only full, still edges: stub glow
					// can't bleed off-screen, and a flowing edge animates,
					// which would redraw the whole filtered layer 20 times
					// a second.
					const bloomEdges = [];
					const flowEdges = [];
					const plainEdges = [];
					const wires: Array< {
						stub: boolean;
						flowing: boolean;
						el: ReactElement;
					} > = [];
					edges.forEach( ( e, i ) => {
						const a = nodeById.get( e.from );
						const b = nodeById.get( e.to );
						if ( ! a || ! b ) {
							return;
						}
						// Cull only edges with BOTH endpoints off-screen.
						if ( ! isEdgeVisible( e.from, e.to, visibleIds ) ) {
							return;
						}
						// Animate flow where both counters moved (rate > 0).
						const fromRate =
							rateRef?.current?.get( e.from )?.rate ?? 0;
						const toRate = rateRef?.current?.get( e.to )?.rate ?? 0;
						const flowing = fromRate > 0 && toRate > 0;
						const hoverTouches =
							hoveredId === e.from || hoveredId === e.to;
						const selectTouches =
							! hoveredId &&
							( selectedId === e.from || selectedId === e.to );
						// Hover dims the rest; selection highlights, no dim.
						const touches = hoverTouches || selectTouches;
						// @longform A hovered hull lights the wires wholly inside
						// it, so an idle group doesn't read as bright boxes on
						// faded wire; every edge that leaves the hull dims.
						const lit =
							!! focusedHullMembers &&
							focusedHullMembers.has( e.from ) &&
							focusedHullMembers.has( e.to );
						const inFocusedHull = ! focusedHullMembers || lit;
						const dimmed =
							( hoveredId && ! hoverTouches ) || ! inFocusedHull;
						const isEdgeSelected =
							selectedEdge &&
							selectedEdge.from === e.from &&
							selectedEdge.to === e.to;
						// One endpoint off-screen: clip a stub to the viewport.
						const fromVis = visibleIds.has( e.from );
						const toVis = visibleIds.has( e.to );
						let d;
						let stub = false;
						if ( fromVis && toVis ) {
							d = edgePath( a, b );
						} else {
							const visP = fromVis ? outPort( a ) : inPort( b );
							const offP = fromVis ? inPort( b ) : outPort( a );
							const exit = clipSegmentExit(
								visP.x,
								visP.y,
								offP.x,
								offP.y,
								region
							);
							d = `M ${ visP.x },${ visP.y } L ${ exit.x },${ exit.y }`;
							stub = true;
						}
						wires.push( {
							stub,
							flowing,
							el: (
								<EdgeWire
									key={ `edge-${ i }-${ e.from }-${ e.to }` }
									d={ d }
									className={ `topology-edge topology-edge--active${
										flowing ? ' topology-edge--flowing' : ''
									}${ touches ? ' is-touched' : '' }${
										lit ? ' is-lit' : ''
									}${ dimmed ? ' is-dimmed' : '' }${
										isEdgeSelected ? ' is-selected' : ''
									}${ e.virtual ? ' is-virtual' : '' }${
										e.registration ? ' is-registration' : ''
									}` }
									stub={ stub }
									title={
										e.registration && e.event
											? e.event
											: null
									}
									from={ e.from }
									to={ e.to }
									onSelectEdge={
										editMode &&
										onSelectEdge &&
										edgeHasConnectRole( e ) &&
										! e.virtual &&
										! e.registration
											? onSelectEdge
											: null
									}
								/>
							),
						} );
					} );
					// Past EDGE_FLOW_MAX the flow animation drops out.
					const isStill = wires.length > EDGE_FLOW_MAX;
					const still = isStill ? ' topology-edges--still' : '';
					for ( const w of wires ) {
						if ( w.stub ) {
							plainEdges.push( w.el );
						} else if ( w.flowing && ! isStill ) {
							flowEdges.push( w.el );
						} else {
							bloomEdges.push( w.el );
						}
					}
					return (
						<>
							<g
								className={ `topology-edges topology-edges--bloom${ still }` }
							>
								{ bloomEdges }
							</g>
							<g className="topology-edges topology-edges--flow">
								{ flowEdges }
							</g>
							<g className={ `topology-edges${ still }` }>
								{ plainEdges }
							</g>
						</>
					);
				} )() }

			{ /* One stable nodes group; a drag keeps pointer capture. */ }
			<g
				className={ `topology-nodes${
					showDetail ? ' topology-nodes--bloom' : ''
				}` }
			>
				{ drawn.map( ( pair ) => pair.card ) }
			</g>
			{ /* Live readouts, unfiltered, so a poll repaints no bloom. */ }
			{ showDetail && (
				<g className="topology-readouts">
					{ drawn.map( ( pair ) => pair.readout ) }
				</g>
			) }
			{ selectedAt && (
				<FocusRing
					box={ {
						...selectedAt,
						w: nodeRenderW,
						h: nodeRenderH,
					} }
				/>
			) }
			{ overlay && <g className="topology-overlay">{ overlaid }</g> }
			{ wireDrag && (
				<g className="topology-wire-drag">
					<line
						x1={ wireDrag.x1 }
						y1={ wireDrag.y1 }
						x2={ wireDrag.x2 }
						y2={ wireDrag.y2 }
						className="topology-wire-drag__line"
					/>
				</g>
			) }
		</svg>
	);
}
