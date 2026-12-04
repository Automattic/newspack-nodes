/**
 * The Sessions tab's slice view, declared rather than subclassed.
 *
 * `SessionListView` owns the whole tab. One `sessions list` reply carries the
 * issued sessions, the OAuth connections, the TTL ceiling and the scopes, each
 * with its label, together, so both tables, the TTL bound and the scope picker
 * read one slice. The bound, the scopes and their words come from the server
 * because a second copy of them in JavaScript drifts into offering a scope the
 * mint refuses, or describing it as the approval page does not.
 */

import { isRecord } from '@newspack-nodes/runtime';
import { registerSliceViews } from '@newspack-nodes/shared/nodes/slice-view-node';

/** One issued session, as `Sessions::listing()` lists it: never the key. */
export interface IssuedSession {
	/** Names the session, and is what a revoke sends. */
	handle: string;
	/** The operator's name for it. */
	label: string;
	scope: string;
	/** When it was minted, in Unix seconds. */
	created: number;
	/** When it lapses, in Unix seconds. */
	expires: number;
}

/** One approved OAuth connection, as `Oauth_Store::grants()` lists it. */
export interface OauthConnection {
	/** Names the grant, and is what a revoke sends. */
	grant: string;
	/** The name its approver gave it. */
	name: string;
	/** The name its client registered, or '' once that registration lapsed. */
	client: string;
	scope: string;
	/** When it was approved, in Unix seconds. */
	created: number;
	/** When it lapses, in Unix seconds. */
	expires: number;
}

/** The whole tab's slice: both tables, the TTL bound and the scope labels. */
export interface SessionListModel {
	sessions: IssuedSession[] | null;
	connections: OauthConnection[] | null;
	/** Each scope a create may name, with its label. */
	scopes: Record< string, string >;
	/** The server's TTL ceiling in seconds, 0 until a reply lands. */
	ttlMax: number;
	loading: boolean;
	error: string | null;
}

/**
 * The view classes. `useSessionsGraph` hands `makeNode` the class itself rather
 * than its name, because the station mounts this tab against an interpreter from
 * another bundle and `includeNodes` is a per-bundle static
 * ([ADR-16](../../../docs/architecture-decisions.md)). Registering the names
 * still serves TSL and the console palette.
 */
export const views = registerSliceViews( {
	SessionListView: {
		empty: {
			sessions: null,
			connections: null,
			scopes: {},
			ttlMax: 0,
			loading: true,
			error: null,
		} satisfies SessionListModel,
		// Guard the two fields the tables map; a shape miss keeps the rows.
		parse: ( body ): SessionListModel | null =>
			isRecord( body ) &&
			Array.isArray( body.sessions ) &&
			Array.isArray( body.connections )
				? {
						sessions: body.sessions,
						connections: body.connections,
						scopes: isScopeMap( body.scopes ) ? body.scopes : {},
						ttlMax: Number( body.ttl_max ) || 0,
						loading: false,
						error: null,
				  }
				: null,
	},
} );

/**
 * Whether the `list` command's `scopes` is the scope-to-label map it serves.
 *
 * @param scopes The reply's `scopes`.
 * @return True for a plain object of labels; a list does not name any.
 */
function isScopeMap( scopes: unknown ): scopes is Record< string, string > {
	return (
		isRecord( scopes ) &&
		! Array.isArray( scopes ) &&
		Object.values( scopes ).every( ( label ) => 'string' === typeof label )
	);
}
