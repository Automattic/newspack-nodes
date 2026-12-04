/**
 * The legend beside a dashboard chart: one row per series, scrolling inside
 * the chart's height, each row a button that picks its series.
 *
 * HTML rather than an SVG group because a list that scrolls, wraps a long
 * label's title and takes a keyboard needs the browser's own controls; the
 * SVG column it replaces clipped every label past eighteen characters and
 * heard no click. The rows are native buttons under the shared
 * `.newspack-nodes-chart-legend` role — not `.button`s, which would paint them
 * as toolbar controls — so `aria-pressed` carries the pick for assistive
 * technology while the role paints it.
 *
 * The pick itself belongs to `useSeriesSelection`; this component only
 * reports which row was clicked and whether the click carried the modifier
 * that adds instead of replacing.
 */

import type { LegendItem, SeriesSelection } from '../hooks/useSeriesSelection';

/**
 * @param props The rows, the pick, and the height bounding the list.
 * @return The legend list.
 */
export default function ChartLegend( {
	items,
	selected,
	onSelect,
	height,
}: Pick< SeriesSelection, 'selected' | 'onSelect' > & {
	/** One row per series, in draw order. */
	items: LegendItem[];
	/** The chart's height in pixels, which bounds the list. */
	height: number;
} ) {
	const dimming = selected.size > 0;
	return (
		<ul
			className="newspack-nodes-chart-legend"
			style={ { maxHeight: `${ height }px` } }
		>
			{ items.map( ( { label, color } ) => {
				const picked = selected.has( label );
				return (
					<li key={ label }>
						<button
							type="button"
							className={
								'newspack-nodes-chart-legend__item' +
								( dimming && ! picked ? ' is-dimmed' : '' )
							}
							aria-pressed={ picked }
							title={ label }
							onClick={ ( event ) =>
								onSelect(
									label,
									event.ctrlKey || event.metaKey
								)
							}
						>
							<span
								className="newspack-nodes-chart-legend__swatch"
								style={ { background: color } }
							/>
							<span className="newspack-nodes-chart-legend__label">
								{ label }
							</span>
						</button>
					</li>
				);
			} ) }
		</ul>
	);
}
