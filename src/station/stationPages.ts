/**
 * The station's composed pages: each tab's page slug, the context it lays
 * out, and the page data a station load localizes as
 * `NewspackNodesStationPages` (`Station_Pages::page_data()`). A station
 * page stands over whichever tab opened it, so its edit link keeps the
 * `tab` param and names no view.
 */

import type { ComposedPages } from '@newspack-nodes/shared/composition/page/editMode';
import type { PageLayout } from '@newspack-nodes/shared/composition/page/ComposedLayout';

/** The surface every station page's layout commands are sent for. */
export const STATION_GROUP = 'station';

/**
 * Each composed station page => the edit-mode entry the substrate's edit
 * links read.
 */
export const STATION_PAGES: ComposedPages = {
	'station-overview': { view: null, subject: null },
	'station-jobs': { view: null, subject: null },
	'station-tables': { view: null, subject: null },
	'station-aggregator': { view: null, subject: null },
};

/**
 * The context a station page lays out.
 *
 * @param page A STATION_PAGES key.
 * @return Its context.
 */
export const stationContext = ( page: string ) => `newspack-nodes/${ page }`;

/**
 * What a station load localized: whether the reader may curate and read a
 * refusal's own words, and each context's layout or its refusal.
 */
interface StationPageData {
	/** Whether the reader may curate. */
	canTune: boolean;
	/** Whether the reader is an operator. */
	canManage: boolean;
	/** Context => its layout or refusal. */
	compositions: Record< string, PageLayout >;
}

/**
 * The page data a station load localized.
 *
 * @throws {Error} On a page that localized none.
 */
export function stationPages() {
	const data = (
		window as Window & { NewspackNodesStationPages?: StationPageData }
	 ).NewspackNodesStationPages;
	if ( ! data ) {
		throw new Error(
			'a station page reads NewspackNodesStationPages, which the station load localizes'
		);
	}
	return data;
}
