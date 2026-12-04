import { __ } from '@wordpress/i18n';
import type { TopItem } from './nodes/top-table-view-node';

/**
 * Resolve a ranked item's title and source for display, applying the shared
 * empty-field fallbacks ONCE, so the on-screen preview, the markdown draft
 * and the draft-post HTML agree on what an empty field reads as. The text is
 * RAW — whatever renders it escapes or formats for its own target.
 *
 * The `'?'` source fallback repeats what `Insights_CI_Demo_Node::shape_top()`
 * writes for a missing or non-string `source`; here it catches the empty
 * string that key can still hold.
 *
 * @param [item] A ranked item.
 * @return Display title and source.
 */
export function itemLabel( item: TopItem = {} ) {
	return {
		title: item.title || __( '(untitled)', 'example-ai-newsletter' ),
		source: item.source || '?',
	};
}
