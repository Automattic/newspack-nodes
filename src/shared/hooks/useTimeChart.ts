/* global requestAnimationFrame, cancelAnimationFrame */
/**
 * The one d3 frame every dashboard time chart is drawn on.
 *
 * A caller owns its marks and nothing else: `openFrame` wipes the container
 * and hands back the plot box, `drawAxes` dresses it, `setupTooltip` binds
 * the hover column, and `useTimeChart` re-runs the draw whenever the picture
 * would change; the legend is the `ChartLegend` component beside the SVG,
 * picking series through `useSeriesSelection`. Panels across the substrate
 * and its consumers therefore share one set of margins, one tick style, one
 * hover behaviour and one legend, and a fix to any of them lands in all of
 * them at once.
 *
 * Nothing here reads a host global. The retention window, the series and the
 * formatters all arrive as arguments. `retentionSeconds` carries a default, so
 * a consumer built against an older substrate keeps the stock window rather
 * than failing on a signature it has never seen.
 */

import { useCallback, useEffect, useRef } from '@wordpress/element';
import * as d3 from 'd3';
import type { ScaleLinear, ScaleTime, Selection } from 'd3';
import type { MutableRefObject } from 'react';

import { useContainerRefit } from './useContainerRefit';
import { cycledToken } from '../utils/formatUtils';
import { adminChromeRects, clientBox } from '../utils/viewportChrome';
import type { AxisFormatter } from '../utils/axis-ticks';

/** The plot-area group `openFrame` translates by `MARGIN`. */
type Plot = Selection< SVGGElement, unknown, null, undefined >;

/** The plot's box, its slots and the x scale over them. */
interface PlotFrame {
	/** Chart inner width. */
	innerW: number;
	/** Chart inner height. */
	innerH: number;
	/** One `Date` per slot, ascending. */
	dates: Date[];
	/** D3 x scale over `dates`. */
	x: ScaleTime< number, number >;
}

/** A drag press, from its pointer's press to its release. */
interface Press {
	/** The pointer the press answers to. */
	pointerId: number;
	/** The plot x it was pressed at. */
	x0: number;
	/** The slot it was pressed on. */
	from: number;
	/** The slot it has reached. */
	to: number;
	/** Whether it has travelled far enough to be a drag. */
	live: boolean;
	/** Whether a release or an Escape has settled it. */
	done: boolean;
}

/**
 * Window `buildTimeSlots()` covers when its caller names none: 24 hours.
 *
 * The substrate knows no host's retention and must not go looking for one.
 * Reading a consumer's localized global here would hand every OTHER consumer
 * this fallback silently, and would freeze the value at bundle-evaluation time
 * whatever the host localizes afterwards. A host owns its own window and
 * passes it to `buildTimeSlots()`; `newspack-event-logger-nodes`'s
 * `src/overview/retention.js` is the worked example.
 */
export const DEFAULT_RETENTION_SECONDS = 86400;

/**
 * Pitch of one bucket, in minutes. It matches the five-minute bucket the
 * server files stats under, so one slot reads exactly one stored record.
 */
export const BUCKET_MINUTES = 5;

/** The bucket pitch in seconds — the divisor a per-second rate uses. */
export const BUCKET_SECONDS = BUCKET_MINUTES * 60;

/** The bucket pitch in milliseconds — the unit `Date` arithmetic takes. */
export const BUCKET_MS = BUCKET_SECONDS * 1000;

/**
 * Slots the default window holds. A chart drawing a window of its own reads
 * `buildTimeSlots( seconds ).length` instead; this constant follows
 * `DEFAULT_RETENTION_SECONDS` alone.
 */
export const NUM_BUCKETS = Math.ceil(
	DEFAULT_RETENTION_SECONDS / BUCKET_SECONDS
);

/**
 * Plot-box insets in pixels, each side sized by what it has to clear:
 * `bottom` the time labels `drawAxes` rotates 45 degrees, `left` the rotated
 * axis title plus value labels as wide as `768 KB/s` or `1000000`, and `right`
 * the last time label's overhang. The legend is not in the SVG: `ChartLegend`
 * sits beside it in the `.newspack-nodes-chart__row`. Marks scale to the inner
 * box, so a chart never draws over them.
 */
export const MARGIN = { top: 20, right: 20, bottom: 65, left: 72 };

/**
 * Value-axis ticks asked of d3, which reads the count as a hint. Five is what
 * the 200-280px plots the dashboards draw read comfortably.
 */
const Y_TICKS = 5;

/**
 * Series colors, indexed modulo the length so a chart with more series than
 * colors repeats rather than running out. The first ten are Tableau 10, which
 * stay apart on a dense overlay; the rest extend the run for the long topic
 * and category lists. Each hue has to read on a light and a dark panel, since
 * a chart outside a skinned subtree falls back to these (`chartColor`).
 */
export const PALETTE = [
	'#4e79a7',
	'#f28e2b',
	'#e15759',
	'#76b7b2',
	'#59a14f',
	'#edc948',
	'#b07aa1',
	'#ff9da7',
	'#9c755f',
	'#bab0ac',
	'#6b46c1',
	'#2ca02c',
	'#d62728',
	'#1f77b4',
	'#ff7f0e',
	'#8c564b',
	'#7f7f7f',
	'#bcbd22',
	'#17becf',
	'#aec7e8',
];

/** How many `--chart-*` tokens a skin declares. */
export const SKIN_COLORS = 8;

/**
 * The colour a series takes from its rank: the skin's `--chart-N` token, with
 * the `PALETTE` entry behind it for a chart outside any skinned subtree.
 *
 * A CSS value rather than a resolved colour, so a d3 fill or a legend swatch
 * painted with it re-skins with the page on its own, the way every other
 * surface does when `applySkin()` swaps the class on `<html>`. Reading the
 * token's computed value instead would hand the chart a colour it keeps until
 * something else happens to redraw it, and cost a second draw on mount to
 * read it at all. Set it through `.style( 'fill', … )`: a presentation
 * attribute does not resolve `var()`.
 *
 * @param index The series' place in the full list, from 0.
 * @return A CSS colour value.
 */
export const chartColor = ( index: number ): string =>
	cycledToken(
		'chart',
		SKIN_COLORS,
		index,
		PALETTE[ index % PALETTE.length ]
	);

/**
 * A name's stable integer: the x31 hash of its code points, unsigned 32-bit.
 *
 * @param name Any entity name.
 * @return A non-negative integer that holds still for the name.
 */
export const nameHash = ( name: string ): number => {
	let hash = 0;
	for ( const char of name ) {
		const point = char.codePointAt( 0 );
		if ( undefined === point ) {
			throw new Error( 'nameHash: code point missing' );
		}
		hash = ( hash * 31 + point ) >>> 0;
	}
	return hash;
};

/**
 * Build the five-minute slots a chart's time axis is drawn over.
 *
 * Each slot carries both readings of one bucket. `date` is local wall clock,
 * which is what the axis labels and the tooltip show; `bucketKey` is the UTC
 * `YYYY-MM-DD-HH-MM` name the server files that bucket under (`gmdate(
 * 'Y-m-d-H-i' )` floored to five minutes), which is what a caller looks its
 * stats up by. Deriving both in one place is what stops the two spellings
 * drifting apart in each consumer.
 *
 * @param retentionSeconds Seconds of history to cover; defaults to 24 hours.
 * @return One slot per five minutes, oldest first.
 */
export const buildTimeSlots = (
	retentionSeconds = DEFAULT_RETENTION_SECONDS
): Array< { date: Date; bucketKey: string } > => {
	const buckets = Math.ceil( retentionSeconds / BUCKET_SECONDS );
	const now = new Date();
	const slots: Array< { date: Date; bucketKey: string } > = [];
	for ( let i = buckets - 1; i >= 0; i-- ) {
		// Floored in absolute time, so a repeated local hour cannot move it.
		const date = new Date(
			Math.floor( ( now.getTime() - i * BUCKET_MS ) / BUCKET_MS ) *
				BUCKET_MS
		);
		const bucketKey = [
			date.getUTCFullYear(),
			String( date.getUTCMonth() + 1 ).padStart( 2, '0' ),
			String( date.getUTCDate() ).padStart( 2, '0' ),
			String( date.getUTCHours() ).padStart( 2, '0' ),
			String( Math.floor( date.getUTCMinutes() / 5 ) * 5 ).padStart(
				2,
				'0'
			),
		].join( '-' );
		slots.push( { date, bucketKey } );
	}
	return slots;
};

/**
 * Label one time-axis tick as `M/D H:MM`, in the reader's own zone.
 *
 * The date rides along because a day-long window crosses midnight, and ticks
 * reading `23:55` then `0:00` need the day to order. The year does not: it
 * doubles the width of a label the axis already rotates to fit.
 *
 * @param d Instant the tick sits at.
 * @return Tick label.
 */
export const formatXTick = ( d: Date ): string => {
	const month = d.getMonth() + 1;
	const day = d.getDate();
	const hour = d.getHours();
	const min = String( d.getMinutes() ).padStart( 2, '0' );
	return `${ month }/${ day } ${ hour }:${ min }`;
};

/**
 * Wipe a chart container and open a fresh frame in it.
 *
 * Every render redraws from scratch; d3 holds no update join. The container's
 * measured width drives the plot box, so a resize is just another render, and
 * an unlaid container falls back to 800px rather than drawing a zero-width
 * chart.
 *
 * @param container Container element the chart owns; its contents are replaced.
 * @param height    Total SVG height in pixels, margins included.
 * @return The SVG, the plot-area group translated by `MARGIN`, and the measured box.
 */
export const openFrame = (
	container: Element,
	height: number
): {
	svg: Selection< SVGSVGElement, unknown, null, undefined >;
	g: Plot;
	width: number;
	innerW: number;
	innerH: number;
} => {
	const root = d3.select( container );
	// Before the wipe: measuring after it forces a layout flush.
	const width = container.clientWidth || 800;

	root.selectAll( '*' ).remove();
	const svg = root
		.append( 'svg' )
		.attr( 'width', width )
		.attr( 'height', height );
	const g = svg
		.append( 'g' )
		.attr( 'transform', `translate(${ MARGIN.left },${ MARGIN.top })` );

	return {
		svg,
		g,
		width,
		innerW: width - MARGIN.left - MARGIN.right,
		innerH: height - MARGIN.top - MARGIN.bottom,
	};
};

/**
 * Draw the axis frame: rotated time axis, value axis, and Y-axis title.
 *
 * Time labels are rotated 45 degrees and capped at eight ticks, because a
 * day's 288 slots at `M/D H:MM` overprint each other several times over. The
 * value axis ticks through `yFormat`, and through the ladder `yFormat` may
 * carry: a formatter counting in anything but base 10 has to choose its own
 * tick values, or d3's round numbers print as fractions of its unit.
 *
 * @param g      The inner chart area.
 * @param params Configuration.
 */
export const drawAxes = (
	g: Plot,
	{
		x,
		y,
		innerH,
		tickCount,
		yFormat,
		yLabel,
		xFormat,
	}: {
		/** The time scale. */
		x: ScaleTime< number, number >;
		/** The value scale. */
		y: ScaleLinear< number, number >;
		/** Chart inner height. */
		innerH: number;
		/** Slot count; the time axis caps ticks at 8. */
		tickCount: number;
		/**
		 * Formats a value for the Y axis; a `tickValues` property on it ticks
		 * the axis in its own unit.
		 */
		yFormat: AxisFormatter;
		/** Translated Y-axis title naming the quantity; the ticks carry the unit. */
		yLabel: string;
		/** Words each time tick level; absent, `formatXTick()` slants them. */
		xFormat?: ( d: Date ) => string;
	}
): void => {
	const ticks = g
		.append( 'g' )
		.attr( 'transform', `translate(0,${ innerH })` )
		.call(
			d3
				.axisBottom< Date >( x )
				.ticks( Math.min( tickCount, 8 ) )
				.tickFormat( xFormat ?? formatXTick )
		)
		.selectAll( 'text' );
	if ( xFormat ) {
		ticks.style( 'text-anchor', 'middle' );
	} else {
		ticks.attr( 'transform', 'rotate(-45)' ).style( 'text-anchor', 'end' );
	}

	const yAxis = d3
		.axisLeft< number >( y )
		.ticks( Y_TICKS )
		.tickFormat( yFormat );
	if ( yFormat.tickValues ) {
		yAxis.tickValues( yFormat.tickValues( y, Y_TICKS ) );
	}
	g.append( 'g' ).call( yAxis );

	g.append( 'text' )
		.attr( 'class', 'y-label' )
		.attr( 'transform', 'rotate(-90)' )
		.attr( 'y', 0 - MARGIN.left )
		.attr( 'x', 0 - innerH / 2 )
		.attr( 'dy', '1em' )
		.style( 'text-anchor', 'middle' )
		.style( 'font-size', '12px' )
		.text( yLabel );
};

/**
 * A slot's column: the plot tall, running from the midpoint to the slot
 * before it to the midpoint to the slot after it, the first starting and the
 * last ending at the plot's edge. Neighbouring columns therefore meet, and
 * none overhangs the plot. The hover highlight and the selected-slot shading
 * both draw it, so the two cover the same strip.
 *
 * @param g      The inner chart area.
 * @param params The plot's box, slots and x scale.
 * @return `append` adds an unplaced column rect to `g`; `place` sets a rect's
 * x and width to slot `idx`'s column and returns it; `pitch` is the plot's
 * width over its gaps between slots, an inner column's width.
 */
const slotColumns = ( g: Plot, { innerW, innerH, dates, x }: PlotFrame ) => {
	const last = dates.length - 1;
	const clamp = ( edge: number ) => Math.min( innerW, Math.max( 0, edge ) );
	const mid = ( a: number, b: number ) =>
		( x( dates[ a ] ) + x( dates[ b ] ) ) / 2;
	return {
		pitch: innerW / Math.max( 1, last ),
		append: () =>
			g.append( 'rect' ).attr( 'y', 0 ).attr( 'height', innerH ),
		place: (
			rect: Selection< SVGRectElement, unknown, null, undefined >,
			idx: number
		) => {
			const left = 0 === idx ? 0 : clamp( mid( idx - 1, idx ) );
			const right = last === idx ? innerW : clamp( mid( idx, idx + 1 ) );
			return rect.attr( 'x', left ).attr( 'width', right - left );
		},
	};
};

/**
 * Shade the selected slots' columns, in the geometry the hover highlight
 * takes. Draw it before the marks, so the bands stay legible over it; the
 * `newspack-nodes-chart__selected` role paints it, so the accent re-skins with
 * the page.
 *
 * @param g      The inner chart area.
 * @param params The plot's box, slots and x scale, and the slots to shade.
 */
export const shadeSlots = (
	g: Plot,
	{
		selectedSlots,
		...frame
	}: PlotFrame & {
		/** Indexes into `dates` to shade; one outside it shades nothing. */
		selectedSlots: ReadonlySet< number >;
	}
): void => {
	const column = slotColumns( g, frame );
	frame.dates.forEach( ( date, idx ) => {
		if ( selectedSlots.has( idx ) ) {
			column.place(
				column
					.append()
					.attr( 'class', 'newspack-nodes-chart__selected' ),
				idx
			);
		}
	} );
};

/**
 * The rows a tooltip lists for the hovered bucket, in display order. Values
 * arrive already formatted, because only the caller knows the unit.
 */
type EntryFormatter = (
	index: number
) => Array< { label: string; value: string } >;

/** Whether cmd or ctrl asked a pick to add to the selection, not replace it. */
export interface Additive {
	additive: boolean;
}

/**
 * Takes a clicked slot's index, and whether cmd or ctrl asked to add it to
 * the caller's selection rather than replace it.
 */
export type SlotClick = ( index: number, click: Additive ) => void;

/**
 * Takes the first and last slot a drag crossed, `from <= to`, and whether cmd
 * or ctrl, held at release, asked to add the span to the caller's selection.
 */
export type SlotRange = ( from: number, to: number, drag: Additive ) => void;

/**
 * Whether a click ends a drag-selection, as one over the tick labels does.
 *
 * @param event The click, on the element it bound.
 * @return True when the document holds a non-collapsed selection.
 */
const isDragSelection = ( event: Event ): boolean => {
	const target = event.currentTarget;
	if ( ! ( target instanceof Element ) ) {
		throw new Error( 'isDragSelection: click bound off an element' );
	}
	const selection = target.ownerDocument.defaultView?.getSelection();
	return Boolean( selection && ! selection.isCollapsed );
};

/**
 * Route a pointer's events to `el` until release. A pointer already released
 * cannot be captured, which is no fault of the gesture.
 *
 * @param el        The element to capture to.
 * @param pointerId The pointer.
 */
const capture = ( el: EventTarget | null, pointerId: number ) => {
	if ( ! ( el instanceof Element ) ) {
		throw new Error( 'capture: pointer target is not an element' );
	}
	try {
		el.setPointerCapture?.( pointerId );
	} catch {
		// The gesture carries on uncaptured.
	}
};

/** Px between a tooltip flipped above its chart row and the row's top. */
const ABOVE_GAP = 4;

/**
 * The rectangle a tooltip may show in, in viewport px: the client box less
 * WordPress's admin bar where it shows at the top and its admin menu on the
 * side it shows.
 *
 * @return The area.
 */
function clientArea(): ReturnType< typeof clientBox > {
	const area = clientBox();
	const { bar, menu, menuSide } = adminChromeRects();
	const shows = ( r: DOMRect | null ): r is DOMRect =>
		!! r &&
		r.bottom > area.top &&
		r.top < area.bottom &&
		r.right > area.left &&
		r.left < area.right;
	if ( shows( bar ) && bar.top <= area.top ) {
		area.top = bar.bottom;
	}
	if ( shows( menu ) && 'right' === menuSide ) {
		area.right = Math.min( area.right, menu.left );
	} else if ( shows( menu ) ) {
		area.left = Math.max( area.left, menu.right );
	}
	return area;
}

/**
 * Where a tooltip's near edge goes on one axis: at `first` when it fits
 * between `lo` and `hi` there, else at `second` when it fits there, else at
 * whichever overflows less; then moved the least that brings it inside, a
 * tooltip larger than the span keeping its near edge in view.
 *
 * @param first  The preferred near edge.
 * @param second The flipped near edge.
 * @param size   The tooltip's extent on this axis.
 * @param lo     The span's near edge.
 * @param hi     The span's far edge.
 * @return The near edge, in viewport px.
 */
function placeOnAxis(
	first: number,
	second: number,
	size: number,
	lo: number,
	hi: number
): number {
	const overflow = ( at: number ) =>
		Math.max( 0, lo - at ) + Math.max( 0, at + size - hi );
	const at = overflow( second ) < overflow( first ) ? second : first;
	return Math.max( lo, Math.min( at, hi - size ) );
}

/**
 * What a hover places its tooltip against, measured as it starts: the area,
 * the row's left and bottom, and the chart's top. A scroll or a resize hides
 * the tooltip first, so none of them moves while the hover lasts.
 *
 * @param row The chart row; its parent is the chart.
 * @return The measures.
 */
function measureHover( row: HTMLElement | null | undefined ) {
	const chart = row?.parentElement;
	if ( ! row || ! chart ) {
		throw new Error( 'measureHover: chart row detached' );
	}
	const { left, bottom } = row.getBoundingClientRect();
	return {
		area: clientArea(),
		rowLeft: left,
		rowBottom: bottom,
		chartTop: chart.getBoundingClientRect().top,
	};
}

/**
 * Place a shown tooltip in viewport px: right of the cursor and below the
 * chart row when it fits, else as `placeOnAxis()` decides, flipping left of
 * the cursor or above the chart, clear of its title. Only the tooltip's own
 * size is measured here.
 *
 * @param tooltip  The tooltip, shown.
 * @param measured The `measureHover()` this hover took.
 * @param x        The cursor's x across the row.
 */
function placeTooltip(
	tooltip: HTMLElement,
	measured: ReturnType< typeof measureHover >,
	x: number
): void {
	const box = tooltip.getBoundingClientRect();
	const wide = box.right - box.left;
	const tall = box.bottom - box.top;
	const { area, rowLeft, rowBottom, chartTop } = measured;
	const cursor = rowLeft + x;
	const left = placeOnAxis(
		cursor,
		cursor - wide,
		wide,
		area.left,
		area.right
	);
	const top = placeOnAxis(
		rowBottom,
		chartTop - tall - ABOVE_GAP,
		tall,
		area.top,
		area.bottom
	);
	tooltip.style.left = `${ left }px`;
	tooltip.style.top = `${ top }px`;
}

/**
 * Bind the hover: a highlight column on the nearest bucket, and a tooltip
 * listing that bucket's rows. A click on the plot hands that bucket's index
 * to `onSlotClick`, with `additive` true when cmd or ctrl was held; the click
 * ending a drag-selection reports nothing.
 *
 * With `onSlotRange`, a left-button press dragged at least one column wide,
 * and never under 4px, selects the span of slots it crosses instead: the span
 * shades live as the pointer moves, clamped to the edge slot once it leaves
 * the plot, and the release hands it to `onSlotRange` and swallows the click
 * that follows. The press captures its pointer, so a drag ending off the plot
 * still releases here, and answers that pointer alone: another pointer's
 * press, move, release or cancel does nothing until the press settles. Escape cancels the
 * drag, through the listener `useTimeChart` holds. The
 * press lives in `dragRef` rather than in this draw, so a redraw mid-drag —
 * a poll landing, or the caller's own answer to the span — keeps it.
 *
 * A transparent rectangle over the whole plot takes the pointer, so every
 * column is hoverable, the empty ones included. The move handler records the
 * pointer and schedules a frame rather than drawing in place: d3 reports moves
 * far more often than the display refreshes, and each pass rebuilds the
 * tooltip's children and re-measures the viewport.
 *
 * The tooltip is fixed at body level, out of every box the chart sits in,
 * and placed in viewport px inside the client box, which is the viewport
 * less its scrollbar gutters on whichever side, less WordPress's admin bar
 * where it shows at the top and its admin menu on the side it shows. That
 * area and the row's and the chart's rects are measured as a hover starts and
 * again after the next hide; each frame measures only the tooltip. It opens
 * right of the cursor and below the chart row; on each axis it flips (left of
 * the cursor, above the chart, clear of its title) when its first side does
 * not fit and the flipped side does, else takes the side overflowing less and
 * moves the least that brings it inside, over the chart where it must. One
 * larger than the area keeps its top and left edges in view.
 *
 * @param g      The inner chart area.
 * @param params Configuration: the plot's box, its slots (the hover snaps to
 *               the nearest) and x scale, and the chart's refs; this draw
 *               cancels the hover frame an earlier draw left in `frameRef`.
 */
export const setupTooltip = (
	g: Plot,
	{
		innerW,
		innerH,
		dates,
		x,
		formatEntry,
		tooltipRef,
		lastMouseXRef,
		frameRef,
		containerRef,
		hideRef,
		onSlotClick,
		onSlotRange,
		dragRef,
		selectable = dates.length,
		formatHeader = ( d ) => d.toLocaleTimeString(),
	}: PlotFrame &
		Omit< ChartRefs, 'dragRef' > &
		Partial< Pick< ChartRefs, 'dragRef' > > & {
			/** Rows to list for the hovered slot. */
			formatEntry: EntryFormatter;
			/** Titles the hovered slot; its local time when absent. */
			formatHeader?: ( d: Date ) => string;
			/** Takes the clicked slot's index into `dates`. */
			onSlotClick?: SlotClick;
			/**
			 * Takes a drag's span of indexes into `dates`, and needs `dragRef`;
			 * absent, a drag is a click.
			 */
			onSlotRange?: SlotRange;
			/**
			 * The leading slots a click or a drag may name, every one when
			 * absent: a click past them names none, and a drag shades and
			 * reports up to the last of them.
			 */
			selectable?: number;
		}
): void => {
	cancelFrame( frameRef );
	const bisect = d3.bisector( ( d ) => d ).left;
	const frame = { innerW, innerH, dates, x };
	const column = slotColumns( g, frame );

	const highlight = column
		.append()
		// Neutral grey so the hover column reads on light AND dark panels.
		.attr( 'fill', 'rgba(128,128,128,0.18)' )
		.attr( 'stroke', 'rgba(128,128,128,0.4)' )
		.attr( 'stroke-width', 1 )
		.attr( 'opacity', 0 );
	if ( onSlotRange && ! dragRef ) {
		throw new Error( 'setupTooltip: onSlotRange needs dragRef' );
	}
	const ranged =
		onSlotRange && dragRef
			? { onSlotRange, dragRef, shade: g.append( 'g' ) }
			: null;

	const tooltip = tooltipRef.current;
	if ( ! tooltip ) {
		throw new Error( 'setupTooltip: tooltip element missing' );
	}
	// Measured as a hover starts; a scroll or a resize hides it first.
	let measured: ReturnType< typeof measureHover > | null = null;

	const slotAt = ( mx: number ) => {
		const dateAtMouse = x.invert( mx );
		const at = dateAtMouse.getTime();
		const i1 = Math.min( bisect( dates, dateAtMouse ), dates.length - 1 );
		const i0 = Math.max( 0, i1 - 1 );
		return at - dates[ i0 ].getTime() < dates[ i1 ].getTime() - at
			? i0
			: i1;
	};

	const showTooltip = ( mx: number ) => {
		const idx = slotAt( mx );
		const xPos = x( dates[ idx ] );

		column.place( highlight, idx ).attr( 'opacity', 1 );

		// Labels are wire data: build with textContent, never innerHTML.
		tooltip.textContent = '';
		const header = document.createElement( 'strong' );
		header.textContent = formatHeader( dates[ idx ] );
		tooltip.appendChild( header );

		const entries = formatEntry( idx );
		entries.forEach( ( e ) => {
			tooltip.appendChild( document.createElement( 'br' ) );
			tooltip.appendChild(
				document.createTextNode( `${ e.label }: ${ e.value }` )
			);
		} );
		tooltip.style.display = 'block';

		measured ??= measureHover( containerRef.current?.parentElement );
		placeTooltip( tooltip, measured, MARGIN.left + xPos );
	};

	const scheduleHover = ( mx: number ) => {
		lastMouseXRef.current = mx;
		cancelFrame( frameRef );
		frameRef.current = requestAnimationFrame( () => {
			frameRef.current = null;
			if ( lastMouseXRef.current === null ) {
				return;
			}
			showTooltip( lastMouseXRef.current );
		} );
	};
	const hideTooltip = () => {
		cancelFrame( frameRef );
		lastMouseXRef.current = null;
		measured = null;
		tooltip.style.display = 'none';
		highlight.attr( 'opacity', 0 );
	};
	hideRef.current = hideTooltip;

	const overlay = g
		.append( 'rect' )
		.attr( 'width', innerW )
		.attr( 'height', innerH )
		.attr( 'fill', 'none' )
		.attr( 'pointer-events', 'all' )
		.on( 'mousemove', ( event ) =>
			scheduleHover( d3.pointer( event )[ 0 ] )
		)
		.on( 'mouseleave', hideTooltip )
		.on( 'click', ( event ) => {
			// The click a drag's release, or an Escape, already settled.
			if ( ranged?.dragRef.current?.done ) {
				ranged.dragRef.current = null;
				return;
			}
			const idx = slotAt( d3.pointer( event )[ 0 ] );
			if (
				onSlotClick &&
				idx < selectable &&
				! isDragSelection( event )
			) {
				onSlotClick( idx, {
					additive: Boolean( event.metaKey || event.ctrlKey ),
				} );
			}
		} );
	if ( ranged ) {
		bindDrag( overlay, {
			dragRef: ranged.dragRef,
			onSlotRange: ranged.onSlotRange,
			slotAt: ( mx ) => Math.min( slotAt( mx ), selectable - 1 ),
			scheduleHover,
			threshold: Math.max( column.pitch, MIN_DRAG_PX ),
			paint: () =>
				paintDrag( ranged.shade, frame, ranged.dragRef.current ),
		} );
	}

	// Restore the hover this redraw would otherwise have dropped.
	if ( lastMouseXRef.current !== null ) {
		showTooltip( lastMouseXRef.current );
	}
};

/**
 * Cancel the hover frame a ref holds, if any, and empty the ref.
 *
 * @param frameRef The hover's frame.
 */
const cancelFrame = ( frameRef: ChartRefs[ 'frameRef' ] ) => {
	if ( null !== frameRef.current ) {
		cancelAnimationFrame( frameRef.current );
		frameRef.current = null;
	}
};

/**
 * A press's span as `[ from, to ]`, low to high.
 *
 * @param press The press.
 * @return The first and last slot it crossed.
 */
const spanOf = ( press: Pick< Press, 'from' | 'to' > ) => [
	Math.min( press.from, press.to ),
	Math.max( press.from, press.to ),
];

/**
 * Redraw a drag's live shading: the span of a live, unsettled press, or none.
 *
 * @param shade D3 group the shading owns.
 * @param frame The plot's `innerW`, `innerH`, `dates` and `x`.
 * @param press The press in progress, or null.
 */
const paintDrag = (
	shade: Plot,
	frame: PlotFrame,
	press: Press | null
): void => {
	shade.selectAll( '*' ).remove();
	if ( press?.live && ! press.done ) {
		const [ from, to ] = spanOf( press );
		shadeSlots( shade, {
			...frame,
			selectedSlots: new Set( d3.range( from, to + 1 ) ),
		} );
	}
};

/**
 * The fewest pixels a press travels to become a drag, however narrow a column
 * is, so a click's jitter never selects a span.
 */
const MIN_DRAG_PX = 4;

/**
 * Bind the drag gesture to the overlay, and resume a press a redraw cut off.
 *
 * @param overlay The overlay rect selection.
 * @param params  Configuration.
 */
const bindDrag = (
	overlay: Selection< SVGRectElement, unknown, null, undefined >,
	{
		dragRef,
		onSlotRange,
		slotAt,
		scheduleHover,
		threshold,
		paint,
	}: {
		/** Holds the press. */
		dragRef: ChartRefs[ 'dragRef' ];
		/** Takes the released span. */
		onSlotRange: SlotRange;
		/** The slot nearest a plot x. */
		slotAt: ( mx: number ) => number;
		/** Moves the hover to a plot x. */
		scheduleHover: ( mx: number ) => void;
		/** Pixels a press travels to become a drag. */
		threshold: number;
		/** Redraws the live shading. */
		paint: () => void;
	}
): void => {
	// A press settled by Escape waits for its click; nothing moves it.
	const unsettled = () =>
		dragRef.current && ! dragRef.current.done ? dragRef.current : null;
	const pressing = () => null !== unsettled();
	const pressedBy = ( event: PointerEvent ) => {
		const press = unsettled();
		return press && event.pointerId === press.pointerId ? press : null;
	};
	overlay
		.style( 'touch-action', 'pan-y' )
		.on( 'pointerdown', ( event: PointerEvent ) => {
			// A second touch mid-drag leaves the press with the first.
			if ( event.button !== 0 || pressing() ) {
				return;
			}
			// The press would otherwise start a text selection over the labels.
			event.preventDefault();
			const [ mx ] = d3.pointer( event );
			const at = slotAt( mx );
			dragRef.current = {
				pointerId: event.pointerId,
				x0: mx,
				from: at,
				to: at,
				live: false,
				done: false,
			};
			capture( event.currentTarget, event.pointerId );
		} )
		.on( 'pointermove', ( event: PointerEvent ) => {
			const press = pressedBy( event );
			if ( ! press ) {
				return;
			}
			const [ mx ] = d3.pointer( event );
			// Mouse moves stop while a cancelled press is down; hover here.
			scheduleHover( mx );
			if ( Math.abs( mx - press.x0 ) >= threshold ) {
				press.live = true;
			}
			press.to = slotAt( mx );
			paint();
		} )
		.on( 'pointerup', ( event: PointerEvent ) => {
			const press = pressedBy( event );
			if ( ! press ) {
				return;
			}
			if ( ! press.live ) {
				dragRef.current = null;
				return;
			}
			press.to = slotAt( d3.pointer( event )[ 0 ] );
			press.done = true;
			paint();
			const [ from, to ] = spanOf( press );
			onSlotRange( from, to, {
				additive: Boolean( event.metaKey || event.ctrlKey ),
			} );
		} )
		.on( 'pointercancel', ( event: PointerEvent ) => {
			if ( ! pressedBy( event ) ) {
				return;
			}
			dragRef.current = null;
			paint();
		} );
	const resumed = unsettled();
	if ( resumed ) {
		paint();
		capture( overlay.node(), resumed.pointerId );
	}
};

/** The elements one chart's draw is wired through, plus its pointer state. */
export interface ChartRefs {
	/** Ref to the element the SVG is drawn into. */
	containerRef: MutableRefObject< HTMLDivElement | null >;
	/** Ref to the tooltip element. */
	tooltipRef: MutableRefObject< HTMLDivElement | null >;
	/** Ref holding the last pointer x, or null. */
	lastMouseXRef: MutableRefObject< number | null >;
	/** Ref holding the hover's pending frame id, or null. */
	frameRef: MutableRefObject< number | null >;
	/** Ref holding the drag press in progress, or null. */
	dragRef: MutableRefObject< Press | null >;
	/** Ref holding the draw's hide, which a scroll or a resize calls. */
	hideRef: MutableRefObject< ( () => void ) | null >;
}

/**
 * Own a chart's refs, and re-run its draw whenever the picture changes.
 *
 * The hook redraws on the two events that change what a chart shows —
 * `renderFn`'s own identity, which carries its data and theme, and a resize of
 * the container. It also runs the draw's own hide, which drops the tooltip,
 * the lit column and any pending frame, when anything around the chart
 * scrolls, the page, a modal body or a dashboard's pane, or the window
 * resizes: the tooltip is fixed in the viewport, so either would strand it,
 * and a hover measures its area only once. Escape
 * cancels a drag in progress, ahead of any other Escape handler, so a chart
 * in a modal drops the drag without closing the modal.
 *
 * Callers must memoize `renderFn`. The drawing effect depends on it, so an
 * unstable one re-renders forever.
 *
 * @param renderFn Draws one frame into `refs.containerRef`.
 * @return Refs to attach to the container and tooltip elements.
 */
export function useTimeChart(
	renderFn: ( refs: ChartRefs ) => void
): ChartRefs {
	const containerRef = useRef< HTMLDivElement | null >( null );
	const tooltipRef = useRef< HTMLDivElement | null >( null );
	const lastMouseXRef = useRef< number | null >( null );
	const frameRef = useRef< number | null >( null );
	const dragRef = useRef< Press | null >( null );
	const hideRef = useRef< ( () => void ) | null >( null );

	const renderChart = useCallback( () => {
		renderFn( {
			containerRef,
			tooltipRef,
			lastMouseXRef,
			frameRef,
			dragRef,
			hideRef,
		} );
	}, [ renderFn ] );

	// A frame left pending would paint into a container React has let go.
	useEffect(
		() => () => {
			cancelFrame( frameRef );
			lastMouseXRef.current = null;
		},
		[]
	);

	// Settled rather than cleared, so the click the release makes is swallowed.
	useEffect( () => {
		const cancelDrag = ( event: KeyboardEvent ) => {
			if (
				'Escape' === event.key &&
				dragRef.current &&
				! dragRef.current.done
			) {
				event.stopPropagation();
				dragRef.current.done = true;
				renderChart();
			}
		};
		window.addEventListener( 'keydown', cancelDrag, true );
		return () => {
			window.removeEventListener( 'keydown', cancelDrag, true );
		};
	}, [ renderChart ] );

	// Draw on mount, and again each time `renderFn` re-identifies.
	useEffect( () => {
		renderChart();
	}, [ renderChart ] );

	// The dep that binds it: a chart rendering null has no container yet.
	useContainerRefit( containerRef, renderChart, [ renderChart ] );

	// @longform Scroll does not bubble, so listen in the capture phase and hide
	// only when a box around the chart scrolls, or the window resizes.
	useEffect( () => {
		const hide = ( { target }: Event ) => {
			const chart = containerRef.current;
			if (
				chart &&
				( window === target ||
					( target instanceof window.Node &&
						target.contains( chart ) ) )
			) {
				hideRef.current?.();
			}
		};
		const options = { capture: true, passive: true };
		window.addEventListener( 'scroll', hide, options );
		window.addEventListener( 'resize', hide );
		return () => {
			window.removeEventListener( 'scroll', hide, options );
			window.removeEventListener( 'resize', hide );
		};
	}, [] );

	return {
		containerRef,
		tooltipRef,
		lastMouseXRef,
		frameRef,
		dragRef,
		hideRef,
	};
}
