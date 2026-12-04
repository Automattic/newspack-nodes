/**
 * The Vault tab's slice view, declared rather than subclassed.
 *
 * `VaultListView` owns the credential table and nothing else. Add, update,
 * delete and test are each minted from their own node and answered there
 * ([ADR-7](../../../docs/architecture-decisions.md)), so the `vault list` reply
 * is the only message that reaches this view.
 */

import { registerSliceViews } from '@newspack-nodes/shared/nodes/slice-view-node';

/** A stored entry as `Vault_CI_Node::public_shape()` lists it: no password. */
export interface VaultServer {
	id: string;
	/** The spoke's HTTPS base URL. */
	url: string;
	/** HTTP Basic user, or '' for none. */
	auth_username: string;
	/** Vault_Group membership, or '' for none. */
	group: string;
	/** The header a password-only credential rides in, or '' for none. */
	auth_header: string;
	/** The word before that credential, or '' for none. */
	auth_scheme: string;
	/** Whether a credential line goes out with the entry's requests. */
	has_credentials: boolean;
}

/** The credential table's slice. */
export interface VaultListModel {
	servers: VaultServer[] | null;
	loading: boolean;
	error: string | null;
}

/**
 * The view classes. `useVaultGraph` hands `makeNode` the class itself rather
 * than its name, because the station mounts this tab against an
 * interpreter from another bundle and `includeNodes` is a per-bundle static
 * ([ADR-16](../../../docs/architecture-decisions.md)). Registering the names
 * still serves TSL and the console palette.
 */
export const views = registerSliceViews( {
	// An id-keyed struct; take the rows.
	VaultListView: {
		empty: {
			servers: null,
			loading: true,
			error: null,
		} satisfies VaultListModel,
		parse: ( body ): VaultListModel | null =>
			body && 'object' !== typeof body
				? null
				: {
						servers: Object.values( body || {} ),
						loading: false,
						error: null,
				  },
	},
} );
