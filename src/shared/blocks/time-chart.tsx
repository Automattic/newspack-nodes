/**
 * The time-chart block, and `TimeChart`, the one panel every dashboard time
 * chart draws: the shared `AreaTimeChart` over each series' aligned points,
 * ranked by peak and coloured by rank.
 *
 * Nothing here knows which metric it draws, so one component serves the
 * station's Overview, Jobs and Tables panels, the debug overlay's two and
 * every time-chart block. The metric arrives as data: the `series` to draw,
 * each carrying the `mode` saying how a slot aggregates its points and what
 * an empty one holds, plus the `step` of the bucket grid its points sit on,
 * the `yLabel` naming the quantity, and the formatter its axis ticks and
 * tooltip rows print through: a fixed `formatValue`, or a `formatFor( peak )`
 * that picks one unit for the whole axis from what the panel draws, as
 * `axisDuration` does for a latency. A panel holding a `mean` series never
 * stacks, because means never add up.
 * `topicChartSeries` builds the series on the dashboards,
 * `overviewChartSeries` in the overlay, and a block's source names them as
 * the metrics it declares: each metric's model is a series map, and the
 * block draws the series of every metric it names.
 *
 * `buildAlignedSeries` snaps every topic onto ONE epoch-aligned bucket grid
 * first, because each worker runs its own `Topic_Probe` on an independent 15s
 * phase and the raw union of their sample instants leaves each topic gapped at
 * every other topic's instant. A probe series is folded onto that grid
 * already, 180 seconds to a point, and keeps it. The rank order that comes back
 * indexes the colours and the legend, and each rank's colour is the skin's own
 * `--chart-*` token (`chartColor`), so the panel re-skins with the page
 * through CSS alone.
 */

import {
	memo,
	useCallback,
	useDeferredValue,
	useMemo,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import type { ReactElement } from 'react';
import { chartColor } from '../hooks/useTimeChart';
import AreaTimeChart from '../components/AreaTimeChart';
import { buildAlignedSeries, isChartPanel } from '../utils/buildAlignedSeries';
import type { ChartPanel } from '../utils/buildAlignedSeries';
import type { AxisFormatter } from '../utils/axis-ticks';
import { formatGroupedCount } from '../utils/formatters';
import { optionalIs } from '../../runtime/message';
import { attributesOf } from '../composition/CompositionView';
import type { BlockAttributes } from '../composition/CompositionView';
import { fieldValue, sourceBlock } from './sourceBlock';
import type { BlockField, BlockRenderProps } from './sourceBlock';
import './time-chart.scss';

/**
 * One panel's declaration: its heading, its series and the formatter its
 * axis and tooltip print through.
 */
interface TimeChartProps {
	/** Panel heading, e.g. "Topics Messages Read". */
	title: string;
	/** Unique, untranslated chart name; see AreaTimeChart. */
	storageKey: string;
	/**
	 * Y-axis title naming the quantity, e.g. "Messages"; the ticks carry the
	 * unit.
	 */
	yLabel: string;
	/** The series by label (ts in seconds); empty or absent wipes the panel. */
	series?: ChartPanel | null;
	/**
	 * Formats a value for the Y-axis ticks and the tooltip rows, whatever the
	 * peak; a `tickValues` property on it ticks the axis in its own unit.
	 */
	formatValue: AxisFormatter;
	/** Builds that formatter from the peak drawn, in place of `formatValue`. */
	formatFor?: ( peak: number ) => AxisFormatter;
	/**
	 * Stack the series by default, for series that add up into a total; the
	 * corner toggle still flips it.
	 */
	stacked?: boolean;
}

/** Total SVG height of one panel, in pixels, axis margins included. */
const HEIGHT = 200;

/**
 * Hard cap on the axis length `buildAlignedSeries` produces.
 *
 * A panel is half a row, about 900px wide, so 500 slots keep each nearly two
 * pixels wide; a denser axis buys nothing but d3 redraw time. The 24h window
 * holds at most 481 probe buckets, so a probe panel's axis is never widened.
 */
const MAX_POINTS = 500;

/**
 * The colour a topic takes from its rank in the full list.
 *
 * @param _label The topic; the rank alone decides.
 * @param index  Its place in the ranking.
 * @return A CSS colour value.
 */
const rankColor = ( _label: string, index: number ) => chartColor( index );

export const TimeChart = memo(
	/**
	 * One panel: ranked areas over a shared aligned time axis.
	 *
	 * The props are typed on this inner function, from which `memo()` takes
	 * them. The `memo` keeps the redraw off unrelated renders: a
	 * panel rebuilds its whole SVG from scratch every time, while Overview
	 * re-renders on each poll tick, fold, expand and reorder. Callers hand over
	 * props stable across those renders — a memoized `series` and module-level
	 * formatters — so a panel whose own inputs did not move skips the draw
	 * entirely.
	 *
	 * @param props The panel's declaration.
	 * @return The rendered panel.
	 */
	function TimeChart( {
		title,
		storageKey,
		yLabel,
		series,
		formatValue,
		formatFor,
		stacked = false,
	}: TimeChartProps ): ReactElement {
		const chartState = useMemo(
			() => buildAlignedSeries( series, MAX_POINTS ),
			[ series ]
		);
		// Means never add up, so a panel holding one never stacks.
		const stackable = ! Object.values( series ?? {} ).some(
			( one ) => 'mean' === one.mode?.agg
		);
		const fixed = useCallback( () => formatValue, [ formatValue ] );
		const yFormatFor = formatFor ?? fixed;

		return (
			<div className="newspack-nodes-card nodes-topics">
				<AreaTimeChart
					series={ chartState.series }
					yFormatFor={ yFormatFor }
					colorAt={ rankColor }
					title={ title }
					storageKey={ storageKey }
					yLabel={ yLabel }
					height={ HEIGHT }
					stacked={ stackable && stacked }
					stackable={ stackable }
					totalLabel={ __( 'Total', 'newspack-nodes' ) }
				/>
			</div>
		);
	}
);

/**
 * A tab's panels, one `TimeChart` per declaration.
 *
 * A declaration is `{ title, storageKey, yLabel, series, formatValue,
 * formatFor?, stacked? }`, keyed by its `storageKey`, since a
 * translated title can repeat. The array may be rebuilt per render, but each
 * `series` must stay a memoized object, and a `formatFor` a module-level
 * function, or the chart's memo redraws.
 *
 * @param props Component props.
 * @return The charts, two to a grid row.
 */
export function TimeChartPanels( {
	panels,
}: {
	/** Panel declarations, drawn in order. */
	panels: TimeChartProps[];
} ): ReactElement {
	return (
		<div className="nodes-topics-panels">
			{ panels.map( ( panel ) => (
				<TimeChart key={ panel.storageKey } { ...panel } />
			) ) }
		</div>
	);
}

/**
 * The block: one panel over the series of every metric it names, every
 * declared series when it names nothing, the axis titled by the first
 * metric's `axis`, else its label, and printed through its `formatFor`, else
 * its `format`. The model is deferred, so a redraw stays off the input path. A metric's model is a series map; with
 * more than one metric, each series is named after its metric too, and the
 * panel redraws whenever the model moves.
 *
 * @param props The block's attributes (`{ source, metrics, stacked, title }`),
 *              the source's model and the metrics drawn.
 * @return The panel.
 */
function TimeChartBlock( {
	attributes,
	model: live,
	fields,
}: BlockRenderProps< 'series' > ): ReactElement {
	const { source, stacked, title } = attributesOf(
		'newspack-nodes/time-chart',
		attributes,
		(
			a
		): a is BlockAttributes & {
			source: string;
			stacked?: boolean;
			title?: string;
		} =>
			'string' === typeof a.source &&
			optionalIs( a.stacked, 'boolean' ) &&
			optionalIs( a.title, 'string' )
	);
	const model = useDeferredValue( live );
	// One metric's map passes as held, so a moving model redraws nothing.
	const drawn =
		1 === fields.length ? fieldValue( fields[ 0 ], model ) : model;
	const series = useMemo(
		() =>
			1 === fields.length
				? panelOf( fields[ 0 ], drawn )
				: Object.fromEntries(
						fields.flatMap( ( field ) =>
							Object.entries(
								panelOf( field, fieldValue( field, model ) )
							).map( ( [ label, one ] ) => [
								`${ field.label }: ${ label }`,
								one,
							] )
						)
				  ),
		[ drawn, fields, model ]
	);
	const [ first ] = fields;
	return (
		<TimeChart
			title={
				title || fields.map( ( field ) => field.label ).join( ' · ' )
			}
			storageKey={ `newspack-nodes:time-chart:${ source }:${ fields
				.map( ( field ) => field.key )
				.join( ',' ) }` }
			yLabel={ first.axis ?? first.label }
			series={ series }
			formatValue={ first.format ?? formatGroupedCount }
			formatFor={ first.formatFor }
			stacked={ stacked }
		/>
	);
}

/**
 * @param  field The metric.
 * @param  value Its value in the model.
 * @return Its series map, empty while the model holds none.
 * @throws {TypeError} When the value is not a series map.
 */
function panelOf( field: BlockField< 'series' >, value: unknown ): ChartPanel {
	const panel = value ?? {};
	if ( ! isChartPanel( panel ) ) {
		throw new TypeError( `time-chart: ${ field.key } series missing` );
	}
	return panel;
}

export default sourceBlock( TimeChartBlock, {
	kind: 'series',
	list: 'metrics',
	settings: [ 'title', 'stacked' ],
} );
