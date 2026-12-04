/**
 * The force graph's keys. Each acts while the canvas has focus or the pointer
 * is over it, but for those that another control or the page may want: Escape
 * and an arrow's move of the selection want focus, Space wants it once
 * anything in the document has it, and an arrow once a control that takes
 * arrows does.
 */

import { isTypingTarget } from '../utils/isTypingTarget';
import { ARROWS, nearestInDirection } from '../utils/keyboardNav';
import { KEY_ZOOM } from '../utils/wheelGesture';
import type { MutableRefObject } from 'react';
import type { ForceGraphProps, Stage } from './ForceGraph';

/** Pixels an arrow pans. */
const PAN_STEP = 80;

/** Roles of a control that takes the arrows while it has focus. */
const ARROW_ROLES = [
	'slider',
	'spinbutton',
	'radio',
	'tab',
	'option',
	'listbox',
	'combobox',
	'menu',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'treeitem',
	'grid',
	'treegrid',
	'gridcell',
];

/** What takes the arrows while focus is in it. */
const ARROW_CONTROL = [
	'input[type="range"]',
	'input[type="radio"]',
	...ARROW_ROLES.map( ( role ) => `[role="${ role }"]` ),
].join();

/** What the keys do to the view and the layout. */
interface KeyMoves {
	/** Move the view by pixels. */
	pan: ( dx: number, dy: number ) => void;
	/** Zoom about the middle of the canvas. */
	zoomBy: ( factor: number ) => void;
	/** Fit the view, and keep it fitted. */
	refit: () => void;
	/** Whether the pointer is over the canvas. */
	isOver: () => boolean;
	/** Pause the layout, or let it go on. */
	togglePause: () => void;
}

/** What a key does, and when the canvas takes it from the page. */
interface KeyAct {
	/** Whether the canvas takes it, given whether the canvas has focus. */
	when: ( focused: boolean ) => boolean;
	/** What it does. */
	run: () => void;
}

/**
 * Whether the host has a node, a line or a group selected.
 *
 * @param host The host's props.
 * @return True when any of the three is selected.
 */
export const hasSelection = ( {
	selectedId,
	selectedLink,
	selectedGroup,
}: ForceGraphProps ): boolean =>
	null !== ( selectedId ?? selectedLink ?? selectedGroup ?? null );

/**
 * Listen for the keys of a force graph's svg.
 *
 * @param svg     The svg.
 * @param stage   The stage the svg shows.
 * @param hostRef The host's latest props.
 * @param moves   What the keys do.
 * @return Stops listening.
 */
export const bindKeys = (
	svg: SVGSVGElement,
	stage: () => Stage,
	hostRef: MutableRefObject< ForceGraphProps >,
	{ pan, zoomBy, refit, isOver, togglePause }: KeyMoves
): ( () => void ) => {
	const doc = svg.ownerDocument;

	/**
	 * Move the selection the way an arrow points, among the nodes as painted,
	 * or with none pan that way.
	 *
	 * @param dir     The arrow.
	 * @param focused Whether the canvas has focus.
	 */
	const arrow = ( dir: [ number, number ], focused: boolean ): void => {
		const { drawing, engine } = stage();
		const { byId } = engine.model();
		const boxes = drawing.boxes().filter( ( { id } ) => byId.has( id ) );
		const { selectedId, onSelect } = hostRef.current;
		const selected =
			focused && boxes.find( ( { id } ) => id === selectedId );
		if ( ! selected ) {
			pan( -dir[ 0 ] * PAN_STEP, -dir[ 1 ] * PAN_STEP );
			return;
		}
		const next = nearestInDirection( boxes, selected, dir );
		if ( next ) {
			onSelect?.( next.id );
		}
	};

	const isLive = () => true === hostRef.current.live;

	// What each key does, and when the canvas takes it from the page.
	const acts: Partial< Record< string, KeyAct > > = {
		Escape: {
			when: ( focused ) => focused && hasSelection( hostRef.current ),
			run: () => hostRef.current.onDeselect?.(),
		},
		0: { when: () => true, run: refit },
		r: { when: () => true, run: () => stage().reset() },
		' ': {
			when: ( focused ) =>
				isLive() && ( focused || doc.body === doc.activeElement ),
			run: togglePause,
		},
		k: { when: isLive, run: () => hostRef.current.onKeepWarm?.() },
	};

	const onKey = ( e: KeyboardEvent ) => {
		const focused = svg === doc.activeElement;
		if (
			! ( focused || isOver() ) ||
			e.defaultPrevented ||
			e.altKey ||
			e.ctrlKey ||
			e.metaKey ||
			isTypingTarget( e.target )
		) {
			return;
		}
		const dir = ARROWS[ e.key ];
		const factor = KEY_ZOOM[ e.key ];
		const act = acts[ e.key ];
		if ( dir ) {
			if ( ! focused && doc.activeElement?.closest( ARROW_CONTROL ) ) {
				return;
			}
			arrow( dir, focused );
		} else if ( factor ) {
			zoomBy( 1 / factor );
		} else if ( act?.when( focused ) ) {
			if ( ! e.repeat ) {
				act.run();
			}
		} else {
			return;
		}
		e.preventDefault();
	};

	doc.addEventListener( 'keydown', onKey );
	return () => doc.removeEventListener( 'keydown', onKey );
};
