import { useMemo, useRef, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import { ForceGraph } from '@newspack-nodes/shared/forceGraph';
import { useForceRows } from '../hooks/useForceRows';
import { useGraphRates } from '../hooks/useGraphRates';
import { useChrome } from '../ChromeContext';
import {
	placeHulls,
	targetLinkId,
	toForceGraph,
} from '../utils/forceGraphModel';
import names from '../../runtime/reserved-node-names.json';
import type { MutableRefObject } from 'react';
import type { GraphLink } from '@newspack-nodes/shared/forceGraph/model';
import type { ForceGraphInput, Hull } from '../utils/forceGraphModel';
import type { RateEntry } from '../hooks/useGraphRates';
import type { IncludeNode } from './IncludeTree';
import type { EdgeEnds } from './SchematicCanvas';

/**
 * Whether two flat records hold the same fields.
 *
 * @param one The record from this render.
 * @param two The record kept from the last one.
 * @return True when they read the same.
 */
const isSame = ( one: object, two: object ) => {
	const fields = Object.keys( one );
	return (
		fields.length === Object.keys( two ).length &&
		fields.every(
			( field ) => Reflect.get( one, field ) === Reflect.get( two, field )
		)
	);
};

/**
 * A list of flat records under one identity for as long as it reads the same,
 * which is what the ForceGraph takes for no change.
 *
 * @param list The list as it now is.
 * @return It, or the list handed back before it while the two read the same.
 */
const useKept = < T extends object >( list: T[] ) => {
	const kept = useRef( list );
	if (
		list.length !== kept.current.length ||
		! list.every( ( one, i ) => isSame( one, kept.current[ i ] ) )
	) {
		kept.current = list;
	}
	return kept.current;
};

/**
 * ForceCanvas — the console's second canvas: the graph GraphView holds, laid
 * out by force, its includes as hulls and every sidecar joined to its patron.
 * It takes what the schematic takes, less what wires nodes and opens grids,
 * and polls the sidecars itself, so the graph GraphView holds never gains one.
 *
 * A full layout comes with a change of scope, with the first snapshot of a
 * seed, and with the first answer about the sidecars.
 *
 * @param props The graph and its scope, the canvas state, and the callbacks.
 * @return The canvas `<svg>`.
 */
export default function ForceCanvas( {
	parsed,
	seeded,
	driftIds,
	selectedId,
	sidecar,
	onSelect,
	onPickSidecar,
	onDeselect,
	hoveredId,
	onHover,
	selectedEdge,
	onSelectEdge,
	selectedHull,
	onSelectHull,
	hulls,
	tree,
	resetKey,
	editMode,
	showSinks,
	keepWarm,
	onKeepWarm,
	rateRef,
	rateVersion,
	svgRef,
}: {
	/** The graph to draw. */
	parsed: ForceGraphInput;
	/**
	 * Whether it is the seed, with no snapshot yet to sample or to ask about
	 * sidecars.
	 */
	seeded: boolean;
	/** Runtime drift; null without drift information. */
	driftIds: Set< string > | null;
	/** Id of the selected canvas node. */
	selectedId: string | null;
	/** The sidecar shown in its place. */
	sidecar: string | null;
	/** Takes a pressed canvas node. */
	onSelect: ( id: string ) => void;
	/**
	 * Takes a pressed sidecar, and the canvas node at the root of its chain.
	 */
	onPickSidecar: ( root: string, name: string ) => void;
	/**
	 * Runs on a press of the canvas, on Escape, and on the interpreter, whose
	 * panel is the no-node one.
	 */
	onDeselect: () => void;
	/** Id of the hovered node. */
	hoveredId: string | null;
	/** Takes the node the pointer is over, or null. */
	onHover: ( id: string | null ) => void;
	/** The selected edge. */
	selectedEdge: EdgeEnds | null;
	/** Takes a pressed connection; edit mode only. */
	onSelectEdge: ( edge: EdgeEnds ) => void;
	/** The selected include. */
	selectedHull: string | null;
	/** Takes a pressed hull. */
	onSelectHull: ( include: string ) => void;
	/** One hull per include. */
	hulls: Hull[];
	/** The include tree. */
	tree: IncludeNode;
	/** Identity of the scope shown. */
	resetKey: string;
	/**
	 * Whether the graph is a draft: no sidecars, no rates, and edges to
	 * select.
	 */
	editMode: boolean;
	/**
	 * Whether to draw sinks, and the interpreter nearly every node sinks
	 * into.
	 */
	showSinks: boolean;
	/** Whether a live layout keeps moving. */
	keepWarm: boolean;
	/** Runs on `k`. */
	onKeepWarm: () => void;
	/** The canvas nodes' rates. */
	rateRef: MutableRefObject< Map< string, RateEntry > >;
	/** Ticks with each poll of them. */
	rateVersion: number;
	/**
	 * Takes the canvas `<svg>`, for a host that asks whether an event landed
	 * on it.
	 */
	svgRef?: MutableRefObject< SVGSVGElement | null >;
} ) {
	const [ hoveredHull, setHoveredHull ] = useState< string | null >( null );
	const { bottomObstructionPx } = useChrome();
	const isSnapshot = ! editMode && ! seeded;
	const { rows, snapshot } = useForceRows( isSnapshot, resetKey );
	const { rateRef: rowRateRef } = useGraphRates( snapshot, resetKey );

	const { groups, seats } = useMemo(
		() => placeHulls( hulls, tree ),
		[ hulls, tree ]
	);
	const {
		nodes,
		links,
		patronOf,
		selectedId: shownId,
	} = useMemo(
		() =>
			toForceGraph( {
				graph: parsed,
				rows,
				hulls,
				seats,
				showSinks,
				rateOf: ( id ) =>
					(
						rateRef.current.get( id ) ??
						rowRateRef.current.get( id )
					)?.rate ?? 0,
				state: {
					selectedId,
					sidecar,
					hoveredId,
					hoveredHull,
					selectedHull,
					driftIds,
					editMode,
				},
			} ),
		// Stable refs: `rateVersion` ticks, and `rows` is new, with each poll.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[
			parsed,
			rows,
			hulls,
			seats,
			showSinks,
			rateRef,
			rateVersion,
			selectedId,
			sidecar,
			hoveredId,
			hoveredHull,
			selectedHull,
			driftIds,
			editMode,
		]
	);

	/** @param id The pressed node, or the one an arrow reached. */
	const select = ( id: string ) => {
		const patron = patronOf.get( id );
		if ( patron ) {
			onPickSidecar( patron.root, id );
		} else if ( names.COMMAND_INTERPRETER === id ) {
			onDeselect();
		} else {
			onSelect( id );
		}
	};

	/** @param link The pressed line. */
	const selectEdge = ( {
		source,
		target,
	}: Pick< GraphLink, 'source' | 'target' > ) =>
		onSelectEdge( { from: source, to: target } );

	return (
		<ForceGraph
			className="topology-force-canvas"
			ariaLabel={ __( 'Topology canvas', 'newspack-nodes' ) }
			svgRef={ svgRef }
			nodes={ useKept( nodes ) }
			links={ useKept( links ) }
			groups={ useKept( groups ) }
			layoutKey={ `${ resetKey }|${ isSnapshot }|${ null !== rows }` }
			pollKey={ rateVersion }
			live={ ! editMode }
			keepWarm={ keepWarm }
			onKeepWarm={ onKeepWarm }
			selectedId={ shownId }
			selectedLink={ selectedEdge && targetLinkId( selectedEdge ) }
			selectedGroup={ selectedHull }
			hoveredId={ hoveredId }
			onSelect={ select }
			onSelectLink={ editMode ? selectEdge : undefined }
			onSelectGroup={ onSelectHull }
			onHover={ onHover }
			onHoverGroup={ setHoveredHull }
			onDeselect={ onDeselect }
			bottomInset={ bottomObstructionPx }
		/>
	);
}
