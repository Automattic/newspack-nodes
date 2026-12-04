/**
 * The node card, the one drawing of a node wherever the console shows one:
 * on the schematic canvas, in an owner's sidecar grid and as the palette's
 * drag ghost. The frame and the live readouts are separate components so the
 * canvas can layer them. Each surface defines the clips and blooms its cards
 * draw through under its own id prefix, so an id never repeats on a page.
 */

import { memo, useId } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import type {
	KeyboardEvent,
	MouseEvent,
	PointerEvent,
	SyntheticEvent,
} from 'react';
import type { Box } from '@newspack-nodes/shared/utils/keyboardNav';
import { formatGroupedCount } from '@newspack-nodes/shared/utils/formatters';
import {
	linePath,
	sparklinePoints,
} from '@newspack-nodes/shared/utils/sparkline';
import { RATE_HISTORY_MAX } from '../hooks/useGraphRates';

/**
 * Card width in world (viewBox) units, which the canvas lays out by and every
 * card outside it is drawn at.
 */
export const NODE_W = 196;

/**
 * Card height in world units.
 */
export const NODE_H = 84;

/**
 * Offset of the card's drop shadow, which spills past the card's own box.
 */
export const NODE_SHADOW = 3;

/**
 * Radius of the IN and OUT port dots, in world units.
 */
export const PORT_R = 4.5;

/** Left edge of an owner's "…", within its card. */
const SIDECARS_X = NODE_W - 30;

/**
 * Bloom blur radius per skin, in SCREEN px. `bloomStdDev` divides by the
 * surface's scale, so the glow keeps one size on screen however far a canvas
 * is zoomed.
 */
const BLOOM_STDDEV_PX = { crt: 5, neo: 4 };

/** Room past a lone card's edge for its glow to spread into, in world units. */
const BLOOM_PAD = 16;

/** The filter region of a card drawn on its own, at one px per world unit. */
const CARD_REGION = {
	x: -BLOOM_PAD,
	y: -BLOOM_PAD,
	w: NODE_W + 2 * BLOOM_PAD,
	h: NODE_H + 2 * BLOOM_PAD,
};

/**
 * The filter's `stdDeviation` in world units, for a glow of constant screen
 * size.
 *
 * @param px    Blur radius in screen px.
 * @param scale Current px per world unit; Infinity until the canvas is
 *              measured.
 * @return The world-unit deviation, or 0 while the scale is unusable — no
 *         blur beats a blur of unknown size.
 */
function bloomStdDev( px: number, scale: number ) {
	return Number.isFinite( scale ) && scale > 0
		? ( px / scale ).toFixed( 2 )
		: 0;
}

/**
 * The id prefix of one surface that draws cards — a canvas, a grid, a drag
 * ghost — so two surfaces on one page define no id twice.
 *
 * @return The prefix every id `NodeCardDefs` defines starts with.
 */
export function useCardSurface() {
	return `topology-card-${ useId().replace( /[^\w-]/g, '' ) }`;
}

/**
 * The custom properties a surface's root carries, naming the bloom filters
 * the skins that glow apply through `var( --topology-bloom-<skin> )`.
 *
 * @param surface The surface's id prefix.
 * @return The style properties.
 */
export function bloomVars( surface: string ): Record< string, string > {
	return {
		'--topology-bloom-crt': `url(#${ surface }-bloom-crt)`,
		'--topology-bloom-neo': `url(#${ surface }-bloom-neo)`,
	};
}

/**
 * Everything a surface's cards draw through, for its `<defs>`: the card's
 * rounded clip, the id's clip short of a "…", and one bloom filter per
 * glowing skin, its region and blur in the surface's world units.
 *
 * @param props The surface, and the bloom's region and scale.
 * @return The clip paths and filters.
 */
export function NodeCardDefs( {
	surface,
	region = CARD_REGION,
	scale = 1,
}: {
	/** The surface's id prefix. */
	surface: string;
	/** The bloom region; a lone card's box by default. */
	region?: Box;
	/** Screen px per world unit; 1 by default. */
	scale?: number;
} ) {
	return (
		<>
			{ /* rx/ry round the clip so title-band corners follow. */ }
			<clipPath id={ `${ surface }-clip` } clipPathUnits="userSpaceOnUse">
				<rect
					x={ 0 }
					y={ 0 }
					width={ NODE_W }
					height={ NODE_H }
					rx={ 7 }
					ry={ 7 }
				/>
			</clipPath>
			<clipPath
				id={ `${ surface }-id-clip` }
				clipPathUnits="userSpaceOnUse"
			>
				<rect
					x={ 0 }
					y={ 0 }
					width={ SIDECARS_X - 4 }
					height={ NODE_H }
				/>
			</clipPath>
			{ Object.entries( BLOOM_STDDEV_PX ).map( ( [ skin, px ] ) => (
				<filter
					key={ skin }
					id={ `${ surface }-bloom-${ skin }` }
					filterUnits="userSpaceOnUse"
					x={ region.x }
					y={ region.y }
					width={ region.w }
					height={ region.h }
					colorInterpolationFilters="sRGB"
				>
					<feGaussianBlur
						in="SourceGraphic"
						stdDeviation={ bloomStdDev( px, scale ) }
						result="bloom"
					/>
					<feBlend mode="screen" in="SourceGraphic" in2="bloom" />
				</filter>
			) ) }
		</>
	);
}

/**
 * Left inset of the card's sparkline, in world units from the card's edge.
 */
const SPARK_X = 11;

/**
 * Top of the sparkline band, in world units from the card's top edge.
 */
const SPARK_Y = 48;

/**
 * Sparkline width: the card less an equal inset each side.
 */
const SPARK_W = NODE_W - 2 * SPARK_X;

/**
 * Sparkline height, and so the plot's full-scale deflection.
 */
const SPARK_H = 16;

/**
 * The card's rate sparkline, scaled to the tallest sample it holds and
 * right-aligned across the full `RATE_HISTORY_MAX` window: the newest sample
 * sits at the right edge and a short history walks in from there. Stretching a
 * short history across the card would make a node with two samples read like a
 * node with a full minute of them.
 *
 * @param history Trailing msg/s samples, oldest first.
 * @return An SVG path `d`, or null under two samples — one point makes no
 *         line.
 */
export function sparklinePath(
	history: number[] | null | undefined
): string | null {
	if ( ! history ) {
		return null;
	}
	return linePath(
		sparklinePoints( history, {
			width: SPARK_W,
			height: SPARK_H,
			left: SPARK_X,
			top: SPARK_Y,
			slots: RATE_HISTORY_MAX,
		} )
	);
}

/**
 * Messages per second below which a card shows no rate label rather than
 * `0.00 /s`.
 */
const RATE_LABEL_FLOOR = 0.05;

/**
 * The per-card rate label, at the precision the card has room for: whole
 * messages per second in the hundreds, one decimal in the tens, two below.
 *
 * @param rate Messages per second for one node.
 * @return The label, or null below `RATE_LABEL_FLOOR`.
 */
export function formatNodeRate( rate?: number ): string | null {
	if ( ! rate || rate < RATE_LABEL_FLOOR ) {
		return null;
	}
	if ( rate >= 100 ) {
		return `${ Math.round( rate ) } /s`;
	}
	if ( rate >= 10 ) {
		return `${ rate.toFixed( 1 ) } /s`;
	}
	return `${ rate.toFixed( 2 ) } /s`;
}

/**
 * A keydown handler pressing an SVG control on Enter or Space, as a button
 * presses, since an SVG element has no button semantics of its own.
 *
 * @param press What the press does, given the key.
 * @return The handler.
 */
function pressOnKey( press: ( ev: KeyboardEvent< SVGGElement > ) => void ) {
	return ( ev: KeyboardEvent< SVGGElement > ) => {
		if ( 'Enter' === ev.key || ' ' === ev.key ) {
			ev.preventDefault();
			press( ev );
		}
	};
}

/**
 * The DOM id of the card the keys act on, unique to the surface drawing it.
 * The name is URI-encoded, because a node's name may hold whitespace, which
 * an id may not.
 *
 * @param surface The id prefix of the surface's defs.
 * @param name    The node the card draws.
 * @return The id.
 */
export function cardDomId( surface: string, name: string ) {
	return `${ surface }-card-${ encodeURIComponent( name ) }`;
}

/**
 * A card-sized ring around the card the keys act on, drawn outside every
 * layer that dims a card and shown only while the canvas has keyboard focus.
 *
 * @param props The card's box.
 * @return The ring's `<g>`.
 */
export function FocusRing( {
	box,
}: {
	/** The card as drawn, in world units. */
	box: Box;
} ) {
	return (
		<g className="topology-focus">
			<rect
				className="topology-node-focus"
				x={ box.x }
				y={ box.y }
				width={ box.w }
				height={ box.h }
			/>
		</g>
	);
}

/**
 * A press or click on a card: a pointer event, or the mouse event Safari
 * falls back to after a drag, which carries no `pointerId`.
 */
export type CardEvent< E extends Element = SVGGElement > = MouseEvent< E > & {
	pointerId?: number;
};

/** The canvas's card handlers, one object for its lifetime. */
export interface CardEvents {
	/** A click on the card. */
	select: ( ev: CardEvent, id: string ) => void;
	/** A press on the card, which may start a drag. */
	down: ( ev: CardEvent, id: string ) => void;
	/** A pointer move during a drag. */
	move: ( ev: PointerEvent< SVGGElement > ) => void;
	/** A pointer release or cancel, which ends a drag. */
	up: ( ev: PointerEvent< SVGGElement > ) => void;
	/** The hovered card, or null on leave. */
	hover: ( id: string | null ) => void;
	/** A press on the OUT port, which may start a wire. */
	port: ( ev: CardEvent< SVGCircleElement >, id: string ) => void;
	/** A press on the "…", kept from the card under it. */
	hold: ( ev: SyntheticEvent< SVGGElement > ) => void;
	/** The "…" pressed, which opens the owner's sidecars. */
	sidecars: ( ev: SyntheticEvent< SVGGElement >, id: string ) => void;
}

/**
 * The "…" on an owner's card, a button opening the sidecars the schematic never
 * draws. It sits at the same spot of every card that draws one, the canvas's
 * and the grid's, in the card's own coordinates. It is not a Tab stop: Enter on
 * its card opens the same grid.
 *
 * @param props The owner, and the press handlers.
 * @return The "…"'s `<g>`.
 */
export function SidecarsTrigger( {
	id,
	onOpen,
	onHold,
}: {
	id: string;
	/** A click, or Enter or Space. */
	onOpen: ( ev: SyntheticEvent< SVGGElement > ) => void;
	/** A press on it, kept from what it sits on. */
	onHold?: ( ev: SyntheticEvent< SVGGElement > ) => void;
} ) {
	return (
		<g
			className="topology-node__sidecars"
			data-owner={ id }
			role="button"
			tabIndex={ -1 }
			aria-haspopup="dialog"
			aria-label={ sprintf(
				// translators: %s: the node that owns them.
				__( 'Owned nodes of %s', 'newspack-nodes' ),
				id
			) }
			transform={ `translate(${ SIDECARS_X },31)` }
			onClick={ onOpen }
			onKeyDown={ pressOnKey( onOpen ) }
			onPointerDown={ onHold }
			onMouseDown={ onHold }
		>
			<rect width={ 22 } height={ 16 } rx={ 3 } />
			<text x={ 11 } y={ 12 } textAnchor="middle">
				…
			</text>
		</g>
	);
}

export const NodeCard = memo(
	/**
	 * One node card's frame: everything that holds still from poll to poll. It is
	 * memoized on its structural props alone, so a poll that moves only counters
	 * re-renders no card, and the bloom-filtered layer it sits in is left alone.
	 * Every handler comes through `events`, one object for the canvas's lifetime;
	 * a card drawn without it answers no gesture. Every flag defaults off, and
	 * the geometry to one detailed card at the origin. A card drawn with
	 * `events` takes no focus: the canvas holds it and names the active card.
	 *
	 * @param props The card's identity, geometry, flags and handlers.
	 * @return The card's `<g>`.
	 */
	function NodeCard( {
		surface,
		id,
		cls,
		x = 0,
		y = 0,
		w = NODE_W,
		h = NODE_H,
		showDetail = true,
		isSelected = false,
		isActive = false,
		isHovered = false,
		isFaded = false,
		isDragging = false,
		isIdle = false,
		isDrift = false,
		isBorrowed = false,
		isPaused = false,
		hasIn = false,
		isSnapTarget = false,
		hasOut = false,
		isEdit = false,
		isWireSource = false,
		hasSidecars = false,
		events,
	}: {
		/** The id prefix of the surface's defs. */
		surface: string;
		/** Node id. */
		id: string;
		/** Node class, shown in the title band. */
		cls: string;
		/** Card left, in world units. */
		x?: number;
		/** Card top, in world units. */
		y?: number;
		/** Rendered width, floored for a tiny scale. */
		w?: number;
		/** Rendered height, floored likewise. */
		h?: number;
		/** Draw labels and ports, not a bare rect. */
		showDetail?: boolean;
		/** The selected node. */
		isSelected?: boolean;
		/**
		 * The card the canvas's keys act on, carrying the id its
		 * `aria-activedescendant` names.
		 */
		isActive?: boolean;
		/** The hovered node. */
		isHovered?: boolean;
		/** Faded behind a hover or a focused hull. */
		isFaded?: boolean;
		/** Being dragged. */
		isDragging?: boolean;
		/**
		 * Live, unselected, and its counter held still since the last poll.
		 */
		isIdle?: boolean;
		/** Runtime drift: off the .tsl, or console-made. */
		isDrift?: boolean;
		/** Borrowed via `include`, so locked. */
		isBorrowed?: boolean;
		/** A Consumer holding its cursor. */
		isPaused?: boolean;
		/** Draws an IN port: it accepts fill. */
		hasIn?: boolean;
		/** The IN port a dragged wire would land on. */
		isSnapTarget?: boolean;
		/** Draws an OUT port: it carries a target. */
		hasOut?: boolean;
		/** Edit mode, which paints the OUT port. */
		isEdit?: boolean;
		/** A wire drag may start at the OUT port. */
		isWireSource?: boolean;
		/**
		 * Its row lists sidecars, so its id clips short of a "…", drawn here
		 * with `events`.
		 */
		hasSidecars?: boolean;
		/** The canvas's stable card handlers. */
		events?: CardEvents;
	} ) {
		const pressPort = ( ev: CardEvent< SVGCircleElement > ) => {
			if ( ! isWireSource ) {
				return;
			}
			if ( ! events ) {
				throw new Error( 'NodeCard: card events missing' );
			}
			events.port( ev, id );
		};
		const gestures = events && {
			onClick: ( ev: CardEvent ) => events.select( ev, id ),
			onPointerDown: ( ev: CardEvent ) => events.down( ev, id ),
			onMouseDown: ( ev: CardEvent ) => events.down( ev, id ),
			onPointerMove: events.move,
			onPointerUp: events.up,
			onPointerCancel: events.up,
			onMouseEnter: () => events.hover( id ),
			onMouseLeave: () => events.hover( null ),
		};
		return (
			<g
				className={ `topology-node${
					isSelected ? ' is-selected' : ''
				}${ isHovered ? ' is-hovered' : '' }${
					isFaded ? ' is-faded' : ''
				}${ isDragging ? ' is-dragging' : '' }${
					showDetail ? '' : ' is-static'
				}${ isIdle ? ' is-idle' : '' }${ isDrift ? ' is-drift' : '' }${
					isBorrowed ? ' is-borrowed' : ''
				}` }
				transform={ `translate(${ x },${ y })` }
				data-node={ id }
				id={ isActive ? cardDomId( surface, id ) : undefined }
				{ ...gestures }
				{ ...( events && {
					role: 'group',
					'aria-label': sprintf(
						// translators: 1: a node's name, 2: its class.
						__( '%1$s (%2$s)', 'newspack-nodes' ),
						id,
						cls
					),
					'aria-current': isSelected || undefined,
				} ) }
			>
				<rect
					className="topology-node__shadow"
					x={ NODE_SHADOW }
					y={ NODE_SHADOW }
					width={ NODE_W }
					height={ NODE_H }
				/>
				<rect className="topology-node__bg" width={ w } height={ h } />
				{ /* Labels and ports only when zoomed in. */ }
				{ showDetail && (
					<>
						{ /* Labels clipped to the card; ports sit outside. */ }
						<g clipPath={ `url(#${ surface }-clip)` }>
							{ /* Title band behind type/id; per-skin fill. */ }
							<rect
								className="topology-node__header"
								width={ NODE_W }
								height={ 22 }
							/>
							<line
								className="topology-node__divider"
								x1={ 0 }
								y1={ 22 }
								x2={ NODE_W }
								y2={ 22 }
							/>
							<text
								className="topology-node__type"
								x={ 11 }
								y={ 15 }
							>
								{ cls }
							</text>
							<circle
								className="topology-node__led"
								cx={ NODE_W - 12 }
								cy={ 13 }
								r={ 3.5 }
							/>
							{ /* ⏸ badge when a Consumer holds the cursor. */ }
							{ isPaused && (
								<text
									className="topology-node__paused"
									x={ NODE_W - 24 }
									y={ 17 }
									textAnchor="end"
								>
									⏸
								</text>
							) }
							{ isBorrowed && (
								<text
									className="topology-node__lock"
									x={ NODE_W - 32 }
									y={ 15 }
								>
									🔒
								</text>
							) }
							<g
								clipPath={
									hasSidecars
										? `url(#${ surface }-id-clip)`
										: undefined
								}
							>
								<text
									className="topology-node__id"
									x={ 11 }
									y={ 44 }
								>
									{ id }
								</text>
							</g>
						</g>
						{ hasIn && (
							<circle
								className={ `topology-port topology-port--in${
									isSnapTarget ? ' is-snap-target' : ''
								}` }
								cx={ 0 }
								cy={ NODE_H / 2 }
								r={ PORT_R }
							/>
						) }
						{ hasSidecars && events && (
							<SidecarsTrigger
								id={ id }
								onOpen={ ( ev ) => events.sidecars( ev, id ) }
								onHold={ events.hold }
							/>
						) }
						{ hasOut && (
							<circle
								className={ `topology-port topology-port--out${
									isEdit ? ' is-edit' : ''
								}${ isWireSource ? ' is-wire-source' : '' }` }
								cx={ NODE_W }
								cy={ NODE_H / 2 }
								r={ PORT_R }
								onPointerDown={ pressPort }
								onMouseDown={ pressPort }
							/>
						) }
					</>
				) }
			</g>
		);
	}
);

export const NodeReadout = memo(
	/**
	 * One card's live readouts — sparkline, rate and counter — drawn over the card
	 * in a layer of their own, outside the bloom filter, so a poll that moves a
	 * counter re-renders this alone and repaints none of the filtered layer.
	 *
	 * @param props The card's place and state, and the readouts.
	 * @return The readouts' `<g>`.
	 */
	function NodeReadout( {
		surface,
		x = 0,
		y = 0,
		isFaded = false,
		isDragging = false,
		isIdle = false,
		rated = true,
		sparkPath,
		rateText,
		count,
	}: {
		/** The id prefix of the surface's defs. */
		surface: string;
		/** Card left, in world units. */
		x?: number;
		/** Card top, in world units. */
		y?: number;
		/** Faded with its card. */
		isFaded?: boolean;
		/** Being dragged with its card. */
		isDragging?: boolean;
		/** Dimmed with its card. */
		isIdle?: boolean;
		/** Live mode, so a rate and sparkline exist. */
		rated?: boolean;
		/** Sparkline `d`, or null under two samples. */
		sparkPath: string | null;
		/** Rate label, or null below the label floor. */
		rateText: string | null;
		/** Cumulative message count. */
		count?: number;
	} ) {
		return (
			<g
				className={ `topology-node-readout${
					isFaded ? ' is-faded' : ''
				}${ isDragging ? ' is-dragging' : '' }${
					isIdle ? ' is-idle' : ''
				}` }
				transform={ `translate(${ x },${ y })` }
			>
				<g clipPath={ `url(#${ surface }-clip)` }>
					{ sparkPath && (
						<path
							className="topology-node__spark"
							d={ sparkPath }
						/>
					) }
					{ /* Rate, bottom-left; quiet nodes show none. */ }
					{ rated && (
						<text className="topology-node__rate" x={ 11 } y={ 76 }>
							{ rateText }
						</text>
					) }
					<text
						className="topology-node__counter"
						x={ NODE_W - 11 }
						y={ 76 }
						textAnchor="end"
					>
						{ formatGroupedCount( count ?? null ) }
					</text>
				</g>
			</g>
		);
	}
);
