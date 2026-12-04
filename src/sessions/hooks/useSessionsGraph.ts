/**
 * useSessionsGraph — the issued-session table and the commands that change it.
 *
 * The table is the `sessions list` catalog, polled as a slice like every other
 * catalog in the substrate. `useCatalogSlice` owns the poll, so a refused tick
 * keeps what is on screen rather than emptying the table.
 *
 * Revoke serves both tables: a session goes by its handle, an OAuth
 * connection by its grant id, and the server tells the two apart.
 *
 * ONE node per verb serves every row, because the SUBJECT rides in the ADDRESS.
 * A revoke of `h-4471` is minted FROM `sessions:revoke:in/h-4471`; the server
 * echoes TO = FROM; the Router peels `sessions:revoke:in` off and the answer
 * arrives there carrying `h-4471` as its remaining TO. The breadcrumb IS the
 * correlation ([ADR-7](../../../docs/architecture-decisions.md)).
 */

import { useCallback } from '@wordpress/element';
import { useCatalogSlice } from '@newspack-nodes/shared/hooks/useBatchedPoll';
import { useCommandOnce } from '@newspack-nodes/shared/hooks/useCommandOnce';
import { formatCommandArgs } from '../../runtime/command-args';
import { views } from '../nodes/register';
import type { CommandAnswer } from '@newspack-nodes/shared/hooks/useCommandOnce';
import type { SessionListModel } from '../nodes/register';

/** The server CI mount all three commands address (`Sessions_CI_Node`). */
const SESSIONS_CI = 'sessions';

/** The group every command the Sessions screen sends belongs to. */
const GROUP = 'sessions';

/**
 * A session lapses on its own TTL with nobody editing, so this listing goes
 * stale on a clock rather than on an edit. Polling well under the catalog
 * default retires a row about when it expires.
 */
const LIST_INTERVAL_MS = 5000;

/** A verb the Sessions screen sends. */
type SessionVerb = 'create' | 'revoke';

/**
 * One reply, as `onAnswer` receives it: which verb answered, which row it was
 * about, and what came back.
 *
 * Its `subject` is the first argument token, so a create answers to its label
 * and a revoke to its handle or grant id. A create's `result` is the only
 * place the session key is ever disclosed.
 */
export interface SessionAnswer extends CommandAnswer {
	/** The verb this reply answers. */
	verb: SessionVerb;
}

/**
 * How the form hands a create over: the three fields the `create` command
 * takes, the label already trimmed and the lifetime already a number, so the
 * caller only has to spell them as arguments.
 */
export interface SessionFields {
	/** The operator's name for the session. */
	label: string;
	/** Its capability ceiling. */
	scope: string;
	/** Its lifetime, in seconds. */
	ttl: number;
}

/**
 * @param o Who hears each answer.
 * @return The tables' model and the two commands; each answer reaches the
 *   caller through `onAnswer`.
 */
export function useSessionsGraph( {
	onAnswer,
}: {
	/** Runs once per reply, naming the row it was about. */
	onAnswer?: ( answer: SessionAnswer ) => void;
} = {} ): SessionListModel & {
	createSession: ( fields: SessionFields ) => void;
	revoke: ( id: string ) => void;
	pendingVerb: ( subject: string | null ) => SessionVerb | null;
	refresh: () => void;
} {
	const list = useCatalogSlice< SessionListModel >( {
		scope: 'sessions',
		group: GROUP,
		ci: SESSIONS_CI,
		viewClass: views.SessionListView,
		key: 'sessions',
		intervalMs: LIST_INTERVAL_MS,
	} );

	// A mutation shows in the table at once; the cadence is only the retry.
	const { refresh } = list;
	const answered = ( verb: SessionVerb ) => ( answer: CommandAnswer ) => {
		onAnswer?.( { verb, ...answer } );
		refresh();
	};

	const create = useCommandOnce( {
		group: GROUP,
		ci: SESSIONS_CI,
		command: 'create',
		onDone: answered( 'create' ),
	} );
	const revocation = useCommandOnce( {
		group: GROUP,
		ci: SESSIONS_CI,
		command: 'revoke',
		sendsOnRemoval: true,
		onDone: answered( 'revoke' ),
	} );
	const { run: runCreate } = create;
	const { run: runRevoke } = revocation;

	// WHICH verb a row waits on; the outbox knows, so the screen asks.
	const pendingVerb = useCallback(
		( subject: string | null ) => {
			if ( create.isPending( subject ) ) {
				return 'create';
			}
			return revocation.isPending( subject ) ? 'revoke' : null;
		},
		[ create, revocation ]
	);

	const createSession = useCallback(
		( { label, scope, ttl }: SessionFields ) =>
			runCreate( formatCommandArgs( [ label ], { scope, ttl } ) ),
		[ runCreate ]
	);

	const revoke = useCallback(
		( id: string ) => runRevoke( formatCommandArgs( [ id ] ) ),
		[ runRevoke ]
	);

	return {
		...list,
		sessions: list.sessions ?? null,
		connections: list.connections ?? null,
		scopes: list.scopes ?? {},
		ttlMax: list.ttlMax ?? 0,
		createSession,
		revoke,
		pendingVerb,
	};
}
