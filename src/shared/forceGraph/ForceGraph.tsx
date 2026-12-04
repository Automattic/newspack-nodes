/**
 * ForceGraph — nodes, lines and nested hulls on one svg, laid out by force.
 *
 * React renders the svg and nothing under it. d3 joins keyed by id draw the
 * rest, so a node keeps its element through every change of the data, and
 * each frame of motion writes positions alone. While the layout runs unpainted
 * the svg is busy, and while nothing is painted yet either it is a skeleton.
 *
 * The host colors nodes, lines and hulls through the classes it hands them,
 * which may change on every poll without moving anything. What is selected or
 * hovered comes back as a class, as does a rate above zero. The host decides
 * what a line's rate is.
 */

import {
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from '@wordpress/element';
import { classes } from '../components/Modal';
import { useContainerRefit } from '../hooks/useContainerRefit';
import { BLOCK, createDrawing } from './drawing';
import { createEngine } from './engine';
import { useGestures } from './useGestures';
import './ForceGraph.scss';
import type { MutableRefObject, ReactElement } from 'react';
import type { Drawing } from './drawing';
import type { Engine } from './engine';
import type { GraphLink, HostGraph, Size } from './model';

/** A graph's groups when its host has none. */
const NO_GROUPS: HostGraph[ 'groups' ] = [];

export interface ForceGraphProps
	extends Pick< HostGraph, 'nodes' | 'links' >,
		Partial< Pick< HostGraph, 'groups' > > {
	/** Lays the graph out in full when it changes. */
	layoutKey?: string;
	/** With `live`, hands the rates of `nodes` to the layout when it changes. */
	pollKey?: unknown;
	/** Id of the selected node. */
	selectedId?: string | null;
	/** Id of the selected line. */
	selectedLink?: string | null;
	/** Id of the selected group. */
	selectedGroup?: string | null;
	/** Id of the hovered node. */
	hoveredId?: string | null;
	/** Takes a pressed node's id, or an arrow's. */
	onSelect?: ( id: string ) => void;
	/** Takes a pressed line; without it lines take no press. */
	onSelectLink?: ( link: GraphLink ) => void;
	/** Takes a pressed hull's group id. */
	onSelectGroup?: ( id: string ) => void;
	/** Takes the id of the node the pointer is over, or null. */
	onHover?: ( id: string | null ) => void;
	/** Takes the group id of the hull the pointer is over, or null, as on a node or a line that takes a press. */
	onHoverGroup?: ( id: string | null ) => void;
	/** Runs on a press of the canvas and on Escape; a press of the canvas fits the view unless something is selected and this clears it. */
	onDeselect?: () => void;
	/** Whether rates move the layout, and Space and `k` act. */
	live?: boolean;
	/** Whether a live layout holds its energy. */
	keepWarm?: boolean;
	/** Runs on `k`. */
	onKeepWarm?: () => void;
	/** The canvas's name. */
	ariaLabel?: string;
	/** The host's class on the svg. */
	className?: string;
	/** Pixels the host covers at the canvas's foot, which a fit keeps the graph above. */
	bottomInset?: number;
	/** Takes the svg, for a host that asks whether an event landed on it. */
	svgRef?: MutableRefObject< SVGSVGElement | null >;
}

/** What the svg shows, and the engine that moves it. */
export interface Stage {
	/** The engine. */
	engine: Engine;
	/** The drawing. */
	drawing: Drawing;
	/** The last box with area. */
	size: Size;
	/** Pixels the host covers at the canvas's foot. */
	inset: number;
	/** Whether the box has area. */
	shown: boolean;
	/** The last poll key handed over. */
	polled: unknown;
	/** Whether the model is ahead of what is painted. */
	unpainted: () => boolean;
	/** Paint the positions, and first whatever is not yet drawn. */
	paint: () => void;
	/** Draw the model: at once, or once the layout no longer runs unpainted. */
	show: () => void;
	/** Lay the graph out from scratch. */
	reset: () => void;
}

/** The poll key of a stage no poll has reached. */
const UNPOLLED = {};

/**
 * Whether the reader asked for less motion.
 *
 * @return True when layouts run unpainted.
 */
const prefersReducedMotion = () =>
	window.matchMedia?.( '(prefers-reduced-motion: reduce)' )?.matches;

/**
 * The graph. `nodes`, `links`, `groups` and `pollKey` are compared by
 * identity, so a host hands over a new array only with new data. A new
 * `nodes` is not a poll: its classes may follow a hover.
 *
 * @param props Component props.
 * @return The svg.
 */
export function ForceGraph( props: ForceGraphProps ): ReactElement {
	const {
		nodes,
		links,
		groups = NO_GROUPS,
		layoutKey,
		pollKey,
		selectedId,
		selectedLink,
		selectedGroup,
		hoveredId,
		onSelect,
		onSelectLink,
		live = false,
		keepWarm = false,
		ariaLabel,
		className,
		bottomInset = 0,
		svgRef: hostSvgRef,
	} = props;
	const svgRef = useRef< SVGSVGElement | null >( null );
	// The svg's own ref, mirrored into the host's when it passes one.
	const attachSvg = useCallback(
		( el: SVGSVGElement | null ) => {
			svgRef.current = el;
			if ( hostSvgRef ) {
				hostSvgRef.current = el;
			}
		},
		[ hostSvgRef ]
	);
	const stageRef = useRef< Stage | null >( null );
	// Every effect and event that reads the stage runs after the first sets it.
	const staged = useCallback( (): Stage => {
		const stage = stageRef.current;
		if ( ! stage ) {
			throw new Error( 'ForceGraph: stage missing' );
		}
		return stage;
	}, [] );
	const [ { isBusy, isBlank }, setWait ] = useState( {
		isBusy: false,
		isBlank: false,
	} );
	const hostRef = useRef( props );
	hostRef.current = props;
	const arrowId = `${ BLOCK }-arrow-${ useId() }`;
	const gestures = useGestures( svgRef, staged, hostRef );

	useEffect( () => {
		const svg = svgRef.current;
		if ( ! svg ) {
			throw new Error( 'ForceGraph: svg missing' );
		}
		const drawing = createDrawing( svg, arrowId );
		// Whether the model holds what the drawing lacks.
		let behind = false;
		// The engine's ticks at the last paint.
		let painted = 0;

		const place = () => {
			painted = engine.ticks();
			drawing.place();
			gestures().follow();
		};
		const draw = () => {
			behind = false;
			drawing.join( engine.model(), hostRef.current );
			place();
			gestures().prune();
		};
		const paint = () => ( behind ? draw : place )();

		const engine = createEngine( {
			width: 0,
			height: 0,
			onTick: paint,
			onUnpainted: ( unpainted ) =>
				setWait( {
					isBusy: unpainted,
					isBlank: unpainted && drawing.isEmpty(),
				} ),
			reducedMotion: prefersReducedMotion(),
		} );
		const stage: Stage = {
			engine,
			drawing,
			size: { width: 0, height: 0 },
			inset: 0,
			shown: false,
			polled: UNPOLLED,
			unpainted: () => behind || engine.ticks() !== painted,
			paint,
			show: () => {
				behind = true;
				if ( stage.shown && ! engine.runsUnpainted() ) {
					draw();
				}
			},
			reset: () => {
				engine.reset();
				stage.show();
			},
		};
		stageRef.current = stage;
		return () => {
			engine.destroy();
			drawing.clear();
		};
	}, [ arrowId, gestures ] );

	const measure = () => {
		const el = svgRef.current;
		if ( ! el ) {
			return;
		}
		const { clientWidth: width, clientHeight: height } = el;
		const stage = staged();
		const shown = width > 0 && height > 0;
		const gained = shown && ! stage.shown;
		stage.shown = shown;
		stage.engine.setHidden( ! shown );
		stage.engine.setSize( { width, height } );
		if ( shown ) {
			stage.size = { width, height };
		}
		if ( gained ) {
			stage.show();
			gestures().refit();
		} else {
			gestures().follow();
		}
	};
	useEffect( measure, [ staged, gestures ] );

	useEffect( () => {
		staged().inset = bottomInset;
		gestures().follow();
	}, [ staged, gestures, bottomInset ] );
	useContainerRefit( svgRef, measure, [], 0 );

	useEffect( () => {
		staged().engine.setLive( live );
		if ( ! live ) {
			gestures().resume();
		}
	}, [ staged, gestures, live ] );

	useEffect( () => {
		staged().engine.setKeepWarm( keepWarm );
	}, [ staged, keepWarm ] );

	useEffect( () => {
		const { engine, show } = staged();
		engine.setGraph( { nodes, links, groups }, layoutKey );
		show();
		gestures().prune();
	}, [ staged, gestures, nodes, links, groups, layoutKey ] );

	useEffect( () => {
		const stage = staged();
		if ( live && pollKey !== stage.polled ) {
			stage.polled = pollKey;
			stage.engine.setRates(
				new Map(
					hostRef.current.nodes.flatMap(
						( { id, rate = 0 } ): [ string, number ][] =>
							rate > 0 ? [ [ id, rate ] ] : []
					)
				)
			);
		}
	}, [ staged, live, pollKey ] );

	const nodesPress = !! onSelect;
	useEffect( () => {
		staged().drawing.dressNodes( hostRef.current );
	}, [ staged, selectedId, hoveredId, nodesPress ] );
	const linksPress = !! onSelectLink;
	useEffect( () => {
		staged().drawing.dressLinks( hostRef.current );
	}, [ staged, selectedLink, linksPress ] );
	useEffect( () => {
		staged().drawing.dressHulls( hostRef.current );
	}, [ staged, selectedGroup ] );

	return (
		<svg
			ref={ attachSvg }
			className={ classes( BLOCK, isBlank && 'is-blank', className ) }
			aria-busy={ isBusy }
			tabIndex={ 0 }
			role="application"
			aria-label={ ariaLabel }
		/>
	);
}
