/**
 * ComposedPageFrame — a composed page's frame: the page's controls in its
 * header beside a ⋯ menu offering **Edit layout** to a `tune` reader, its
 * chrome, and the layout its context reads, all under one
 * `PageStateProvider` and one `SourcesProvider`, so the chrome, the controls
 * and every block share each source's one fetch. On a load whose `edit`
 * names the page, for a `tune` reader, the context's editor takes the
 * layout's place, and its answer is the layout the page reads next; a page
 * left mid-edit drops the edit. Its blocks read a box in the header as their
 * page's `headerSlot`, so a block may put its own controls there, after the
 * page's own and ahead of the ⋯ menu, which always stands last. While the
 * editor holds a change, an in-page
 * leave a `guardLeave` answers asks first, through the shared `Confirm`; a
 * page leave the editor guards itself. A `layout` the caller hands it anew,
 * a read that has just answered, replaces the one it shows.
 *
 * A consumer's bundle renders this with its own views, so the providers and
 * the blocks come from that one bundle.
 */

import { DropdownMenu } from '@wordpress/components';
import { useEffect, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import CompositionEditSlot from '../CompositionEditSlot';
import { SourcesProvider } from '../../sources';
import { HeaderSlot } from '../../components/HeaderSlot';
import { Confirm } from '../../components/Modal';
import ComposedLayout from './ComposedLayout';
import { editLayoutControl, editTarget, leaveEdit } from './editMode';
import { PageStateProvider } from './pageState';
import type { ReactElement, ReactNode } from 'react';
import type { CompositionViews } from '../CompositionView';
import type { CompositionAnswer } from '../useComposition';
import type { PageLayout } from './ComposedLayout';
import type { ComposedPages } from './editMode';
import type { ComposedPageValue } from './pageContext';

/** The box blocks put header controls in, which the header's row lays out. */
const BLOCK_SLOT = { display: 'contents' };

/** The edit slot, which hands every prop past `context` to the editor. */
const EditSlot = CompositionEditSlot;

/** A leave the frame was asked about: `leave()` goes ahead with it. */
interface FrameLeave {
	leave: () => void;
}

/** What a composed page's frame is handed. */
export interface ComposedPageFrameProps
	extends Pick< ComposedPageValue, 'group' | 'canTune' > {
	context: string;
	page: string;
	pages: ComposedPages;
	canManage: boolean;
	layout: PageLayout;
	views: CompositionViews;
	standing?: object;
	headerControlsSlot?: Element | null;
	controls?: ReactNode;
	children?: ReactNode;
	guardLeave?: ( guard: ( next: FrameLeave ) => boolean ) => () => void;
}

/**
 * @param props                      What the frame is handed.
 * @param props.page                 Its key in `pages`, which `?edit=` names.
 * @param props.group                The surface the page's commands are sent for.
 * @param props.canManage            Whether the reader is an operator.
 * @param props.layout               The layout or refusal the page read; a new one replaces the one shown.
 * @param [props.standing]           What the page's blocks stand on beside the frame's own `group`, `canTune`, `operator` and `onRestored`.
 * @param [props.headerControlsSlot] The header's slot; null withholds the controls, undefined renders them inline.
 * @param [props.controls]           The page's own header controls.
 * @param [props.children]           The chrome above the layout.
 * @param [props.guardLeave]         Registers the answer an in-page leave, a tab switch, asks while the editor holds a change; answers its release.
 * @return The page.
 */
export default function ComposedPageFrame( {
	context,
	page,
	pages,
	group,
	canTune,
	canManage,
	layout: read,
	views,
	standing = {},
	headerControlsSlot,
	controls = null,
	children = null,
	guardLeave,
}: ComposedPageFrameProps ): ReactElement {
	const [ layout, setLayout ] = useState( read );
	const [ handed, setHanded ] = useState( read );
	if ( read !== handed ) {
		setHanded( read );
		setLayout( read );
	}
	const [ editing, setEditing ] = useState(
		() =>
			canTune &&
			page === editTarget( window.location.search, pages )?.page
	);
	const [ dirty, setDirty ] = useState( false );
	const [ blockSlot, setBlockSlot ] = useState< HTMLDivElement | null >(
		null
	);
	const [ leaving, setLeaving ] = useState< FrameLeave | null >( null );
	useEffect( () => {
		if ( editing ) {
			return () => leaveEdit( pages );
		}
	}, [ editing, pages ] );
	useEffect( () => {
		if ( editing && dirty && guardLeave ) {
			return guardLeave( ( next ) => {
				// The open question wins: Discard runs the leave it asked.
				setLeaving( ( held ) => held ?? next );
				return false;
			} );
		}
	}, [ editing, dirty, guardLeave ] );
	const done = ( answer: CompositionAnswer | null ) => {
		if ( answer ) {
			setLayout( answer );
		}
		setDirty( false );
		setEditing( false );
		leaveEdit( pages );
	};
	const discard = () => {
		if ( ! leaving ) {
			throw new Error( 'ComposedPageFrame: no leave to discard' );
		}
		setLeaving( null );
		leaving.leave();
	};
	return (
		<PageStateProvider>
			<SourcesProvider>
				<HeaderSlot slot={ headerControlsSlot }>
					{ controls }
					<div ref={ setBlockSlot } style={ BLOCK_SLOT } />
					{ canTune && (
						<DropdownMenu
							icon="ellipsis"
							label={ __( 'Layout actions', 'newspack-nodes' ) }
							toggleProps={ { size: 'small' } }
							controls={ [
								editLayoutControl( { page }, pages ),
							] }
						/>
					) }
				</HeaderSlot>
				{ editing ? (
					<EditSlot
						context={ context }
						target={ { page } }
						onDirty={ setDirty }
						onDone={ done }
					/>
				) : (
					<>
						{ children }
						<ComposedLayout
							layout={ layout }
							views={ views }
							page={ {
								...standing,
								group,
								canTune,
								operator: canManage,
								onRestored: setLayout,
								headerSlot:
									undefined === headerControlsSlot
										? undefined
										: blockSlot,
							} }
						/>
					</>
				) }
				{ leaving && (
					<Confirm
						title={ __(
							'Discard your changes to this layout?',
							'newspack-nodes'
						) }
						yes={ __( 'Discard changes', 'newspack-nodes' ) }
						no={ __( 'Keep editing', 'newspack-nodes' ) }
						onYes={ discard }
						onNo={ () => setLeaving( null ) }
					/>
				) }
			</SourcesProvider>
		</PageStateProvider>
	);
}
