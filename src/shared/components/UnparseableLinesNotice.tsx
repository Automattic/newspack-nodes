import { _n, sprintf } from '@wordpress/i18n';
import {
	isRemoteLinkNode,
	reservedNames,
	useNodeField,
} from '@newspack-nodes/runtime';
import { anyCarries } from '../../runtime/log-stamp';
import type { RemoteLinkNode } from '../../runtime/remote-link-node';

/** Lines skipped, by the stamp they were read from. */
type Counts = Readonly< RemoteLinkNode[ 'unparseableByStamp' ] >;

/** No counts yet: the page link has published none. */
const NO_COUNTS: Counts = {};

/**
 * The warning a log reader shows when lines it read would not parse and were
 * skipped: the SSE stream, the Overview's consumer rows and an event-logger
 * grep all keep no cursor to replay such a line from, so each skips it and
 * reports the count rather than failing every read until the segment rotates.
 * A count carried and never shown is a skip no one sees, so every page-level
 * view renders its count through here. The aggregator's spoke tiles are the
 * one exception: their count is a per-partition metric, and it sits in the
 * tile's own stat grid beside the heartbeat and HTTP code it is read against.
 *
 * A stream's count needs no threading. Hand the notice the subscriptions its
 * view streams, globs included, and it sums the counts the page link,
 * `_stream`, keeps for every stamp they carry in `unparseableByStamp`, a copy
 * of its SseIn's per-stamp counts. A paused view keeps its count, because the
 * link keeps a stamp's count until a view leaving the stamp forgets it. It
 * subscribes by name, as every thin view does, so a rebuild of the link is
 * followed. A count that arrives in a reply instead goes in as `count`.
 *
 * It wears the canonical `newspack-nodes-banner is-warning` role and declares
 * no appearance of its own. `role="status"` makes it a polite live region, so
 * a count that climbs is announced without interrupting the reader.
 *
 * A view with more than one reader shows one notice per reader, each naming
 * its `source`: two counts summed into one banner say lines were lost but not
 * where, and the per-poll count of a server read does not add to the running
 * count of a stream.
 *
 * @param props Where the count comes from, and what read the lines.
 * @return The notice, or null when nothing was skipped.
 */
export default function UnparseableLinesNotice( {
	subscribe,
	count,
	source,
}: {
	/** The view's subscriptions, whose stamps' counts it sums. */
	subscribe?: string[];
	/**
	 * Lines skipped, for a reader with no subscription; ignored beside
	 * `subscribe`. Zero or absent renders nothing.
	 */
	count?: number | null;
	/** What read the lines, for a view with several readers. */
	source?: string;
} ) {
	const byStamp: Counts =
		useNodeField(
			reservedNames.STREAM,
			isRemoteLinkNode,
			'unparseableByStamp'
		) ?? NO_COUNTS;
	const skipped = subscribe
		? Object.entries( byStamp )
				.filter( ( [ stamp ] ) => anyCarries( subscribe, stamp ) )
				.reduce( ( sum, [ , n ] ) => sum + n, 0 )
		: count;
	if ( ! skipped || ! ( skipped > 0 ) ) {
		return null;
	}
	return (
		<p className="newspack-nodes-banner is-warning" role="status">
			{ source
				? sprintf(
						// translators: 1: the reader, 2: number of log lines skipped.
						_n(
							'%1$s: %2$d line would not parse and was skipped.',
							'%1$s: %2$d lines would not parse and were skipped.',
							skipped,
							'newspack-nodes'
						),
						source,
						skipped
				  )
				: sprintf(
						// translators: %d: number of log lines skipped.
						_n(
							'%d line would not parse and was skipped.',
							'%d lines would not parse and were skipped.',
							skipped,
							'newspack-nodes'
						),
						skipped
				  ) }
		</p>
	);
}
