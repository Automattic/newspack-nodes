/**
 * The one area-chart frame every dashboard time chart draws on.
 *
 * Axes, areas, tooltip, legend and the stack toggle over a series list already
 * sampled at the caller's slot resolution: the Topics panels hand it aligned
 * probe series, event-logger-nodes' Aggregate and Category charts request
 * metrics and profile-category timings. `stacked` names the caller's default
 * mark — stacked bands where the series add up, overlaid translucent areas
 * where they do not (averages) — and the button in the chart's corner lets the
 * reader flip it for this chart alone. A caller whose bands must never be
 * summed, because one counts inside another, declines the toggle with
 * `stackable={ false }`. The legend beside the plot picks series
 * through the shared `useLegend`; a picked series is drawn alone, the axis
 * rescaled to it, in the colour its place in the full list gave it.
 *
 * The expand button beside the stack toggle doubles the chart's height, and
 * the same again restores it (`useChartExpand`); it is the only resize
 * control. Both corner choices persist under `storageKey`, a stable,
 * untranslated name unique to the chart: the expansion under
 * `<storageKey>:expanded`, the stack under `<storageKey>:stack`, each as '1'
 * or '0' through `usePersistedFlag`, written only when the reader toggles.
 *
 * A click on the plot hands the nearest slot's index to
 * `onSlotClick`, so a caller can map it to its own bucket, with `additive`
 * true when cmd or ctrl was held; without the callback a click does nothing.
 * With `onSlotRange`, a left-button drag across the plot by at least one slot's
 * width, and never under 4px, selects a span instead: it shades live, Escape cancels it, and the release
 * hands the first and last slot to `onSlotRange` with the same `additive`,
 * read at release, and fires no click. `selectedSlots` shades the caller's
 * selection beneath the bands.
 *
 * `partial` names the current bucket, still filling, its count so far and the
 * caller's label for it. It is drawn as a hatched bar ending at its bucket,
 * after the last slot, labelled only when the caller names a label, and never
 * as a point on the line, so `series` holds only complete buckets. A count
 * alone is a total, which compares only with a stack of every series, so
 * that bar, and its share of the axis, show only while the chart is stacked
 * and no pick leaves a series out, and it takes no slot index, so a tooltip
 * or a click never reads it. With `counts`, each drawn series' count keyed
 * by its label, the bar is a segment per drawn series in its colour under
 * the hatch, stacked as the bands are or overlaid from the axis, shown
 * whatever the stack toggle or a pick; the tooltip reads it as the slot one
 * past the last, each series its count and the total row the caller's
 * count, and a click or a drag never hands that slot to the caller.
 *
 * On a narrow screen (`useNarrow`) the legend moves below the plot, which it
 * always follows in DOM order.
 *
 * Every label arrives already translated. The component words only its own
 * two toggles, so `__()` keeps its literal arguments at each call site. That is
 * also why the tooltip's column total rides on `totalLabel` rather than on a
 * flag: naming the row is the caller's job, and the row prints only while the
 * bands are stacked, since a sum of overlaid averages is not a total.
 */

import { memo, useCallback, useId, useMemo } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import * as d3 from 'd3';
import {
	drawAxes,
	openFrame,
	setupTooltip,
	shadeSlots,
	useTimeChart,
} from '../hooks/useTimeChart';
import { useChartExpand } from '../hooks/useChartExpand';
import useNarrow from '../hooks/useNarrow';
import { usePersistedFlag } from '../hooks/usePersistedState';
import { useLegend } from '../hooks/useSeriesSelection';
import ChartLegend from './ChartLegend';
import { BodyPortal } from './Modal';

/** How many series the tooltip lists for a column, largest first. */
const TOOLTIP_ROWS = 12;

/** Pixel radius of the dot marking a measured slot between two gaps. */
const LONE_POINT_RADIUS = 2;

/** The partial bar's width, as a share of one slot's column. */
const PARTIAL_BAR_SHARE = 0.5;

/** The spacing of the partial bar's hatch lines, in pixels. */
const HATCH_PX = 4;

/** The gap between the partial bar's top and its label, in pixels. */
const PARTIAL_LABEL_GAP = 4;

/**
 * One slot's value on one series; a missing or unmeasured (null) slot reads
 * as 0, so it adds nothing to a peak or a tooltip row.
 *
 * @param {{values: Array<{value?: number}>}} s   The series.
 * @param {number}                            idx The slot.
 * @return {number} The value.
 */
const valueAt = ( s, idx ) => s.values[ idx ]?.value || 0;

/**
 * The peak a series list reaches across its slots: the stack's total where
 * the series add up, else the tallest single band. Plain arithmetic rather
 * than `d3.max`, so the formatter this feeds always gets a number.
 *
 * @param {Array<{values: Array<{value?: number}>}>} list    The series, sharing one slot list.
 * @param {boolean}                                  stacked Whether the series add up.
 * @return {number} The peak; 0 for an empty list.
 */
const peakOf = ( list, stacked ) => {
	const slots = list[ 0 ]?.values.length ?? 0;
	let peak = 0;
	for ( let idx = 0; idx < slots; idx++ ) {
		let total = 0;
		for ( const s of list ) {
			const v = valueAt( s, idx );
			total += v;
			if ( ! stacked && v > peak ) {
				peak = v;
			}
		}
		if ( stacked && total > peak ) {
			peak = total;
		}
	}
	return peak;
};

/**
 * The current bucket's bar: hatched at 45 degrees, half a column wide and
 * ending at the bucket's x, so it stays inside the plot, labelled above when a
 * label is given and titled with that label and its count. The
 * `newspack-nodes-chart__partial` role paints the hatch and the label.
 *
 * @param {Object} svg            The chart's SVG selection, which holds the hatch.
 * @param {Object} g              The plot-area group.
 * @param {Object} params         Configuration.
 * @param {string} params.id      The hatch pattern's page-unique id.
 * @param {number} params.x       The bucket's x.
 * @param {number} params.top     The count's y.
 * @param {number} params.innerH  The plot's height.
 * @param {number} params.column  One slot column's width.
 * @param {string} params.value   The count, formatted for the axis.
 * @param {string} [params.label] The bar's translated label; none draws it unlabelled.
 */
const drawPartial = (
	svg,
	g,
	{ id, x, top, innerH, column, value, label }
) => {
	svg.append( 'defs' )
		.append( 'pattern' )
		.attr( 'id', id )
		.attr( 'width', HATCH_PX )
		.attr( 'height', HATCH_PX )
		.attr( 'patternUnits', 'userSpaceOnUse' )
		.attr( 'patternTransform', 'rotate(45)' )
		.append( 'line' )
		.attr( 'class', 'newspack-nodes-chart__partial-hatch' )
		.attr( 'x1', HATCH_PX / 2 )
		.attr( 'x2', HATCH_PX / 2 )
		.attr( 'y2', HATCH_PX );
	const width = column * PARTIAL_BAR_SHARE;
	g.append( 'rect' )
		.attr( 'class', 'newspack-nodes-chart__partial' )
		.attr( 'x', x - width )
		.attr( 'y', top )
		.attr( 'width', width )
		.attr( 'height', innerH - top )
		.attr( 'fill', `url(#${ id })` )
		.attr( 'pointer-events', 'none' )
		.append( 'title' )
		.text(
			label
				? sprintf(
						// translators: 1: the caller's label for the bucket, 2: its count.
						__( '%1$s: %2$s', 'newspack-nodes' ),
						label,
						value
				  )
				: value
		);
	if ( ! label ) {
		return;
	}
	g.append( 'text' )
		.attr( 'class', 'newspack-nodes-chart__partial-label' )
		.attr( 'x', x )
		.attr( 'y', top - PARTIAL_LABEL_GAP )
		.style( 'text-anchor', 'end' )
		.text( label );
};

/**
 * The current bucket's per-series segments, under the hatch `drawPartial()`
 * lays over them: each drawn series' count in its colour, stacked from the
 * axis as the bands are, or each from the axis while they are overlaid; a
 * series counting nothing draws none, as an empty band draws none.
 *
 * @param {Object}                                g              The plot-area group.
 * @param {Object}                                params         Configuration.
 * @param {Array<{label: string, color: string}>} params.drawn   The drawn series.
 * @param {Object<string, number>}                params.counts  Each series' count, keyed by its label.
 * @param {boolean}                               params.stacked Whether the series add up.
 * @param {number}                                params.x       The bucket's x.
 * @param {number}                                params.column  One slot column's width.
 * @param {(value: number) => number}             params.y       The y scale.
 */
const drawSegments = ( g, { drawn, counts, stacked, x, column, y } ) => {
	const width = column * PARTIAL_BAR_SHARE;
	let base = 0;
	drawn.forEach( ( s ) => {
		const count = counts[ s.label ] ?? 0;
		if ( ! count ) {
			return;
		}
		const y0 = stacked ? base : 0;
		base = y0 + count;
		g.append( 'rect' )
			.attr( 'class', 'newspack-nodes-chart__partial-segment' )
			.attr( 'x', x - width )
			.attr( 'y', y( y0 + count ) )
			.attr( 'width', width )
			.attr( 'height', y( y0 ) - y( y0 + count ) )
			.attr( 'fill-opacity', stacked ? 0.7 : 0.5 )
			.attr( 'pointer-events', 'none' )
			.style( 'fill', s.color );
	} );
};

/**
 * Where the current bucket's bar tops out: its count alone, else the stack
 * of the drawn series' counts, or the tallest while they are overlaid.
 *
 * @param {{count: number, counts?: Object<string, number>}} partial The bucket.
 * @param {Array<{label: string}>}                           drawn   The drawn series.
 * @param {boolean}                                          stacked Whether the series add up.
 * @return {number} The bar's top, in counts.
 */
const partialTop = ( partial, drawn, stacked ) => {
	if ( ! partial.counts ) {
		return partial.count;
	}
	const counts = drawn.map( ( s ) => partial.counts[ s.label ] ?? 0 );
	return stacked
		? counts.reduce( ( sum, n ) => sum + n, 0 )
		: Math.max( 0, ...counts );
};

/**
 * The stack glyph: three bands, one on another.
 *
 * @return {import('react').ReactElement} A 12px icon.
 */
const StackIcon = () => (
	<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
		<rect x="1" y="1" width="10" height="3" />
		<rect x="1" y="5" width="10" height="3" opacity="0.7" />
		<rect x="1" y="9" width="10" height="2" opacity="0.4" />
	</svg>
);

/**
 * The expand glyph: a double arrow spanning the chart's height.
 *
 * @return {import('react').ReactElement} A 12px icon.
 */
const ExpandIcon = () => (
	<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
		<path d="M6 0 L10 4 H7 V8 H10 L6 12 L2 8 H5 V4 H2 Z" />
	</svg>
);

/**
 * @param {Object}                                                                                  props                 Component props.
 * @param {Array<{label: string, values: Array<{date: Date, value?: ?number}>}>}                    props.series          Every series shares one slot list; a null value is unmeasured and draws as a gap.
 * @param {( peak: number ) => import('../utils/axis-ticks').AxisFormatter}                         props.yFormatFor      Builds a formatter for a peak. Called for the DRAWN peak, which the axis and the series rows read, so a picked series takes its own unit; and, where `totalLabel` is set, once more for the whole list's peak, which the tooltip's total row reads.
 * @param {( label: string, index: number ) => string}                                              props.colorAt         The colour for a series at its place in the full list: area, stroke and legend swatch.
 * @param {string}                                                                                  props.title           Translated heading.
 * @param {number}                                                                                  props.height          Collapsed SVG height in pixels; the expand button doubles it.
 * @param {string}                                                                                  props.storageKey      Stable, untranslated name unique to this chart; see the persistence rule above.
 * @param {string}                                                                                  props.yLabel          Translated Y-axis title naming the quantity; the ticks carry the unit.
 * @param {boolean}                                                                                 [props.stacked]       Stack the series until the reader picks; the corner toggle overrides it.
 * @param {boolean}                                                                                 [props.stackable]     Offer the toggle at all; `false` for bands that must not be summed.
 * @param {string}                                                                                  [props.totalLabel]    Translated label for the tooltip's leading column-total row, printed while the bands are stacked; omitted drops the row.
 * @param {string}                                                                                  [props.className]     Class for the chart element, beside the shared role.
 * @param {import('../hooks/useTimeChart').SlotClick}                                               [props.onSlotClick]   Takes a click's nearest slot, as an index into `series[0].values`, and whether cmd or ctrl made it additive.
 * @param {import('../hooks/useTimeChart').SlotRange}                                               [props.onSlotRange]   Takes a drag's first and last slot, `fromIndex <= toIndex`, as indexes into `series[0].values`, and whether cmd or ctrl held at release made it additive; absent, a drag is a click.
 * @param {ReadonlySet<number>}                                                                     [props.selectedSlots] Indexes into `series[0].values` to shade; absent or empty shades none.
 * @param {{bucket: (string|Date), count: number, counts?: Object<string, number>, label: ?string}} [props.partial]       The current bucket, after the last slot, its count so far, each series' count keyed by its label when given, and its translated label, without which the bar is unlabelled; absent draws no bar.
 * @param {(d: Date) => string}                                                                     [props.formatX]       Words each time tick, drawn level; absent, ticks read day and time, slanted.
 * @param {(d: Date) => string}                                                                     [props.formatSlot]    Titles the tooltip for a slot, the running bucket's included, in the caller's words; absent, the slot's local time.
 * @return {import('react').ReactElement} Rendered chart.
 */
function AreaTimeChart( {
	series,
	yFormatFor,
	colorAt,
	title,
	height: collapsedHeight,
	storageKey,
	yLabel,
	stacked: stackedDefault = false,
	stackable = true,
	totalLabel = '',
	className,
	onSlotClick,
	onSlotRange,
	selectedSlots,
	partial,
	formatX,
	formatSlot,
} ) {
	if ( ! storageKey ) {
		throw new TypeError( 'AreaTimeChart: storageKey is required' );
	}
	const { height, buttonProps } = useChartExpand(
		collapsedHeight,
		title,
		`${ storageKey }:expanded`
	);
	const [ picked, , toggleStack ] = usePersistedFlag(
		`${ storageKey }:stack`,
		stackedDefault
	);
	const stacked = stackable ? picked : stackedDefault;
	const narrow = useNarrow();
	const hatchId = `newspack-nodes-hatch-${ useId().replace( /\W/g, '' ) }`;

	const { legendItems, drawn, selected, onSelect } = useLegend(
		series,
		colorAt
	);
	// The total row's unit follows the whole list, whatever is drawn.
	const totalRow = stacked && totalLabel;
	const totalFormat = useMemo(
		() => ( totalRow ? yFormatFor( peakOf( series, true ) ) : null ),
		[ totalRow, yFormatFor, series ]
	);

	const renderFn = useCallback(
		( refs ) => {
			if ( ! refs.containerRef.current ) {
				return;
			}
			// Empty series: wipe the render so a reset clears the plot.
			if ( 0 === drawn.length ) {
				d3.select( refs.containerRef.current )
					.selectAll( '*' )
					.remove();
				return;
			}

			const { svg, g, innerW, innerH } = openFrame(
				refs.containerRef.current,
				height
			);

			const dates = drawn[ 0 ].values.map( ( v ) => v.date );
			// Over the drawn stack, or the whole bucket for the tooltip.
			const totalAt = ( idx, over ) =>
				over.reduce( ( sum, s ) => sum + valueAt( s, idx ), 0 );

			// A bare total compares only with a stack of every series.
			const shown =
				partial &&
				( partial.counts ||
					( stacked && drawn.length === series.length ) )
					? partial
					: null;
			const partialDate = shown && new Date( shown.bucket );
			const x = d3
				.scaleTime()
				.domain(
					d3.extent( shown ? [ ...dates, partialDate ] : dates )
				)
				.range( [ 0, innerW ] );

			// The axis and its unit follow what is drawn.
			const top = shown ? partialTop( shown, drawn, stacked ) : 0;
			const peak = Math.max( peakOf( drawn, stacked ), top );
			const yFormat = yFormatFor( peak );
			// 10% headroom clears the peak band; an all-zero one gets [0,1].
			const y = d3
				.scaleLinear()
				.domain( [ 0, peak * 1.1 || 1 ] )
				.range( [ innerH, 0 ] );

			drawAxes( g, {
				x,
				y,
				innerH,
				tickCount: dates.length + ( shown ? 1 : 0 ),
				yFormat,
				yLabel,
				xFormat: formatX,
			} );
			// A bucket with per-series counts is one more tooltip slot.
			const split = shown?.counts ? shown : null;
			const slots = split ? [ ...dates, partialDate ] : dates;
			if ( selectedSlots ) {
				shadeSlots( g, {
					innerW,
					innerH,
					dates: slots,
					x,
					selectedSlots,
				} );
			}

			// Stacked bands ride on the running baseline; overlaid ones on 0.
			const baseline = dates.map( () => 0 );
			const area =
				/** @satisfies {d3.Area<{date: Date, y0: number, y1: number, defined: boolean}>} */ (
					d3.area()
				)
					.x( ( d ) => x( d.date ) )
					.y0( ( d ) => y( d.y0 ) )
					.y1( ( d ) => y( d.y1 ) )
					// A null value is a gap: the band splits, never dips to 0.
					.defined( ( d ) => d.defined )
					.curve( d3.curveMonotoneX );

			// The overlaid mark trades fill for outline, so bands stay apart.
			drawn.forEach( ( s ) => {
				// An empty band only retraces the edge below it, which steps.
				if ( ! s.values.some( ( v ) => v.value ) ) {
					return;
				}
				const band = s.values.map( ( v, idx ) => {
					const y0 = stacked ? baseline[ idx ] : 0;
					baseline[ idx ] = y0 + ( v.value || 0 );
					return {
						date: v.date,
						y0,
						y1: baseline[ idx ],
						defined: null !== v.value,
					};
				} );
				g.append( 'path' )
					.datum( band )
					.style( 'fill', s.color )
					.style( 'stroke', s.color )
					.attr( 'fill-opacity', stacked ? 0.7 : 0.5 )
					.attr( 'stroke-width', stacked ? 0.5 : 1 )
					// Hit tests stroke the curve; the overlay owns the pointer.
					.attr( 'pointer-events', 'none' )
					.attr( 'd', area );
				// A lone measured slot has a zero-width area, so it gets a dot.
				band.forEach( ( point, idx ) => {
					if (
						point.defined &&
						! band[ idx - 1 ]?.defined &&
						! band[ idx + 1 ]?.defined
					) {
						g.append( 'circle' )
							.attr( 'cx', x( point.date ) )
							.attr( 'cy', y( point.y1 ) )
							.attr( 'r', LONE_POINT_RADIUS )
							.attr( 'pointer-events', 'none' )
							.style( 'fill', s.color );
					}
				} );
			} );

			if ( shown ) {
				const column = innerW / ( dates.length + 1 );
				if ( shown.counts ) {
					drawSegments( g, {
						drawn,
						counts: shown.counts,
						stacked,
						x: x( partialDate ),
						column,
						y,
					} );
				}
				drawPartial( svg, g, {
					id: hatchId,
					x: x( partialDate ),
					top: y( top ),
					innerH,
					column,
					value: yFormat( shown.count ),
					label: shown.label,
				} );
			}

			const last = dates.length - 1;
			const countAt = ( s, idx ) =>
				idx > last ? split.counts[ s.label ] ?? 0 : valueAt( s, idx );
			const totalOf = ( idx ) =>
				idx > last ? split.count : totalAt( idx, series );

			setupTooltip( g, {
				innerW,
				innerH,
				dates: slots,
				x,
				formatEntry: ( idx ) => {
					const entries = drawn
						.map( ( s ) => ( {
							label: s.label,
							value: yFormat( countAt( s, idx ) ),
							raw: countAt( s, idx ),
						} ) )
						.filter( ( e ) => e.raw > 0 )
						.sort( ( a, b ) => b.raw - a.raw )
						.slice( 0, TOOLTIP_ROWS );
					return totalRow
						? [
								{
									label: totalLabel,
									value: totalFormat( totalOf( idx ) ),
								},
								...entries,
						  ]
						: entries;
				},
				tooltipRef: refs.tooltipRef,
				lastMouseXRef: refs.lastMouseXRef,
				frameRef: refs.frameRef,
				containerRef: refs.containerRef,
				hideRef: refs.hideRef,
				onSlotClick,
				onSlotRange,
				dragRef: refs.dragRef,
				selectable: dates.length,
				formatHeader: formatSlot,
			} );
		},
		[
			series,
			drawn,
			yFormatFor,
			totalFormat,
			totalRow,
			height,
			yLabel,
			stacked,
			totalLabel,
			onSlotClick,
			onSlotRange,
			selectedSlots,
			partial,
			hatchId,
			formatX,
			formatSlot,
		]
	);

	const { containerRef, tooltipRef } = useTimeChart( renderFn );

	// `position: relative` anchors the corner buttons.
	return (
		<div
			className={ `newspack-nodes-chart${
				className ? ` ${ className }` : ''
			}` }
			style={ { position: 'relative' } }
		>
			<h3 className="newspack-nodes-chart__title">{ title }</h3>
			<div className="newspack-nodes-chart__corner">
				{ stackable && (
					<button
						type="button"
						className="newspack-nodes-chart__stack"
						aria-pressed={ stacked }
						aria-label={ sprintf(
							// translators: %s: the chart's title.
							__( 'Stack %s', 'newspack-nodes' ),
							title
						) }
						title={
							stacked
								? __( 'Overlay the series', 'newspack-nodes' )
								: __( 'Stack the series', 'newspack-nodes' )
						}
						onClick={ toggleStack }
					>
						<StackIcon />
					</button>
				) }
				<button
					type="button"
					className="newspack-nodes-chart__expand"
					{ ...buttonProps }
				>
					<ExpandIcon />
				</button>
			</div>
			<div
				className={ `newspack-nodes-chart__row${
					narrow ? ' is-narrow' : ''
				}` }
			>
				<div
					ref={ containerRef }
					className="newspack-nodes-chart__plot"
					style={ { minHeight: `${ height }px` } }
				/>
				<ChartLegend
					items={ legendItems }
					selected={ selected }
					onSelect={ onSelect }
					height={ height }
				/>
			</div>
			{ /* Fixed at body level, so no box the chart sits in clips it. */ }
			<BodyPortal>
				<div
					ref={ tooltipRef }
					className="newspack-nodes-card newspack-nodes-card--elevated newspack-nodes-chart__tooltip"
				/>
			</BodyPortal>
		</div>
	);
}

export default memo( AreaTimeChart );
