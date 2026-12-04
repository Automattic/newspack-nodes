/**
 * StationLayout — one station tab as a composed page, on the shared
 * `ComposedPageFrame`: the tab's controls and chrome over the layout its
 * context reads, Edit layout for a `tune` reader, and while the editor holds
 * a change a tab switch asks first, through the station's leave guard.
 *
 * A station load inlines the layout of the tab it opens on alone; any other
 * tab reads its own through `compositions get` as it opens, its chrome
 * standing while the read is owed.
 *
 * Each tab's bundle renders this with its own views, so the providers and
 * the blocks come from that one bundle.
 */

import { useMemo } from '@wordpress/element';
import ComposedPageFrame from '@newspack-nodes/shared/composition/page/ComposedPageFrame';
import { useComposition } from '@newspack-nodes/shared/composition/useComposition';
import { guardLeave } from './leaveGuard';
import {
	STATION_GROUP,
	STATION_PAGES,
	stationContext,
	stationPages,
} from './stationPages';
import type { ComposedPageFrameProps } from '@newspack-nodes/shared/composition/page/ComposedPageFrame';
import type { CompositionAnswer } from '@newspack-nodes/shared/composition/useComposition';

/** A station tab: `page` a STATION_PAGES key, `children` its chrome. */
type StationLayoutProps = Pick<
	ComposedPageFrameProps,
	'page' | 'views' | 'headerControlsSlot' | 'controls' | 'children'
>;

/**
 * What the station hands a tab: the header's slot, which null withholds the
 * controls from and undefined renders them inline.
 */
export type StationTabProps = Pick< StationLayoutProps, 'headerControlsSlot' >;

/**
 * @param props What the tab draws its page with.
 * @return The tab.
 */
export default function StationLayout( props: StationLayoutProps ) {
	const inlined = stationPages().compositions[ stationContext( props.page ) ];
	return inlined ? (
		<StationFrame { ...props } layout={ inlined } />
	) : (
		<ReadStationFrame { ...props } />
	);
}

/**
 * A tab the load did not inline: its layout as `compositions get` answers
 * it, an empty one while the answer is owed, and a refusal in its place.
 *
 * @param props What the tab draws its page with.
 * @return The tab.
 */
function ReadStationFrame( props: StationLayoutProps ) {
	const context = stationContext( props.page );
	const { answer, error } = useComposition( STATION_GROUP, context );
	const owed = useMemo< CompositionAnswer >(
		() => ( {
			context,
			source: 'default',
			blocks: [],
			saved_ts: null,
			actor: null,
		} ),
		[ context ]
	);
	const refused = useMemo(
		() => ( error ? { context, error } : null ),
		[ context, error ]
	);
	return <StationFrame { ...props } layout={ answer ?? refused ?? owed } />;
}

/**
 * @param props What the tab draws, over the layout its page read.
 * @return The tab over `layout`.
 */
function StationFrame( {
	page,
	views,
	layout,
	headerControlsSlot,
	controls = null,
	children = null,
}: StationLayoutProps & Pick< ComposedPageFrameProps, 'layout' > ) {
	const { canTune, canManage } = stationPages();
	return (
		<ComposedPageFrame
			context={ stationContext( page ) }
			page={ page }
			pages={ STATION_PAGES }
			group={ STATION_GROUP }
			canTune={ canTune }
			canManage={ canManage }
			layout={ layout }
			views={ views }
			headerControlsSlot={ headerControlsSlot }
			controls={ controls }
			guardLeave={ guardLeave }
		>
			{ children }
		</ComposedPageFrame>
	);
}
