/**
 * A composed page's layout as a reader reads it: each block by its view
 * under the page it stands on, each core block by the substrate's view of
 * it, and a stored layout that no longer reads as the shared read error in
 * its place, with no Try again, since a read refuses it again; a curator is
 * offered **Restore default**, which asks first. A refused declaration set
 * is the plugin's to fix, so an operator reads that instead and no restore
 * is offered. The layout stands under one
 * `PageStateProvider` and one `SourcesProvider`, so its blocks read page
 * state and sources with no provider of the consumer's own, every column
 * sharing each.
 *
 * The reader half of the composition layer: it imports no block library.
 */

import { useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import CompositionView from '../CompositionView';
import { useComposition } from '../useComposition';
import { Confirm } from '../../components/Modal';
import { SourcesProvider } from '../../sources';
import Unread from '../../components/Unread';
import { CORE_VIEWS } from './coreViews';
import { ComposedPage, providedViews } from './pageContext';
import { PageStateProvider } from './pageState';
import type { ReactElement } from 'react';
import type { CompositionViews } from '../CompositionView';
import type { CompositionAnswer } from '../useComposition';
import type { ComposedPageValue } from './pageContext';

/** A context's layout refused, as `Composition_Store::page_data()` answers it. */
interface LayoutRefusal {
	/** The context. */
	context: string;
	/** Why it was refused. */
	error: string;
	/** Set when the plugin's declaration set was refused. */
	declaration?: true;
}

/** What `Composition_Store::page_data()` answers for a page's context. */
export type PageLayout = CompositionAnswer | LayoutRefusal;

/** Read the page again, the one way to read its layouts again. */
const reload = () => window.location.reload();

/**
 * A block that could not render, in its own place.
 *
 * @param error Why.
 * @return The read error.
 */
const unreadBlock = ( error: Error ): ReactElement => (
	<Unread error={ error.message } refresh={ reload } />
);

/**
 * The way back from a stored layout that no longer reads: the default
 * restored once the curator confirms, as the layout editor restores it.
 *
 * @param props The context and its page.
 * @return The line and its control.
 */
function RestoreDefault( {
	context,
	page,
}: {
	context: string;
	page: ComposedPageValue;
} ): ReactElement {
	const [ asking, setAsking ] = useState( false );
	const { restore, refusal, writing } = useComposition(
		page.group,
		context,
		( answer ) => page.onRestored( answer )
	);
	return (
		<>
			<p>
				{ __(
					'This layout names a block or a setting this version does not have.',
					'newspack-nodes'
				) }{ ' ' }
				<button
					type="button"
					className="button"
					disabled={ writing }
					onClick={ () => setAsking( true ) }
				>
					{ __( 'Restore default', 'newspack-nodes' ) }
				</button>
			</p>
			{ refusal && (
				<div className="newspack-nodes-error-banner" role="alert">
					{ refusal }
				</div>
			) }
			{ asking && (
				<Confirm
					title={ __(
						'Restore the default layout?',
						'newspack-nodes'
					) }
					body={ __(
						'Everyone who opens this page will see the default.',
						'newspack-nodes'
					) }
					yes={ __( 'Restore default', 'newspack-nodes' ) }
					no={ __( 'Cancel', 'newspack-nodes' ) }
					onYes={ () => {
						setAsking( false );
						restore();
					} }
					onNo={ () => setAsking( false ) }
				/>
			) }
		</>
	);
}

/**
 * @param props        The layout, its views and its page.
 * @param props.layout What `Composition_Store::page_data()` answered for the page's context.
 * @param props.views  Block name => view, each View handed `editing`. The substrate supplies each core block's view.
 * @return The layout, or nothing for an empty one.
 */
export default function ComposedLayout( {
	layout,
	views,
	page,
}: {
	layout: PageLayout;
	views: CompositionViews;
	page: ComposedPageValue;
} ): ReactElement | null {
	if ( 'error' in layout ) {
		return (
			<ComposedPage.Provider value={ page }>
				<Unread error={ layout.error } />
				{ layout.declaration && page.operator && (
					<p>
						{ __(
							'A plugin\u2019s composition declaration was refused. The server log says why.',
							'newspack-nodes'
						) }
					</p>
				) }
				{ ! layout.declaration && page.canTune && (
					<RestoreDefault context={ layout.context } page={ page } />
				) }
			</ComposedPage.Provider>
		);
	}
	if ( 0 === layout.blocks.length ) {
		return null;
	}
	return (
		<ComposedPage.Provider value={ page }>
			<PageStateProvider>
				<SourcesProvider>
					<div className="newspack-nodes-composed-layout">
						<CompositionView
							blocks={ layout.blocks }
							views={ {
								...providedViews( views ),
								...CORE_VIEWS,
							} }
							renderError={ unreadBlock }
						/>
					</div>
				</SourcesProvider>
			</PageStateProvider>
		</ComposedPage.Provider>
	);
}
