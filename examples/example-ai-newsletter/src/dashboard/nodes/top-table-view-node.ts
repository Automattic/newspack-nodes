import { SliceViewNode } from '@newspack-nodes/shared/nodes/slice-view-node';

/**
 * One ranked item of the `top` slice. `Insights_CI_Demo_Node::shape_top()`
 * writes all three keys and passes `source` and `title` through as the item
 * carried them; every demo producer writes strings, and the table renders
 * them as text, so the type admits strings and numbers. `score` is a float.
 * Each key is optional because `itemLabel()` defaults its item to `{}`.
 */
export interface TopItem {
	source?: string | number;
	title?: string | number;
	score?: number;
}

/**
 * The `top-table:view` node, owner of the score-ranked top-items slice and
 * nothing else. `usePublisherInsightsGraph` gives it its own Fetcher and
 * receiver Tee for the `insights-demo` CI's `top` command, so that reply lands
 * here and never touches the counts or accumulated slices, and `<TopTable/>`
 * reads the published model through
 * `useNodeField( 'top-table:view', isSliceViewNode, 'view' )`.
 *
 * The command answers the struct `{ top: [ { source, title, score } ] }` — at most
 * ten items, highest score first — and that IS the slice, so the base class's
 * parse needs no override and this class declares only its empty model.
 *
 * `register.ts` registers the class as `TopTableView`, the name a TSL or
 * console `make_node` resolves. The console's class palette skips it: the
 * schema it inherits from `SliceViewNode` declares the `Hidden` category. The
 * dashboard graph hands `addSliceFetcher` the class itself instead, because
 * that name table is a per-bundle static (ADR-16).
 */
export class TopTableViewNode extends SliceViewNode {
	/**
	 * The shaped-but-empty slice, which the base constructor holds so a render
	 * arriving before the first reply is valid — `<TopTable/>` reads
	 * its empty state off `top.length`.
	 *
	 * It declares no `loading` or `error` field: the card shows its "No scored
	 * items yet" hint rather than a spinner, and a TM_ERROR reply adds `error`
	 * on its own, which the next good reply drops when it rebuilds the model.
	 *
	 * @return Empty render model.
	 */
	emptySlice(): { top: TopItem[] } {
		return { top: [] };
	}
}
