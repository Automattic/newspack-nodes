/**
 * <VaultAdmin> — the React view over the Vault server-credential node graph.
 *
 * `useVaultGraph` owns the data and the transport: the table is the `vault
 * list` catalog polled as a slice, and add, update, delete and test are
 * one-shot commands. This file renders that model and keeps only what an
 * answer never supplies — the form's own refusals, and which row it is open on.
 *
 * Every answer arrives already naming the row it is about, because the subject
 * rides in the reply's ADDRESS (ADR-7). `onAnswer` files each one under that
 * id through `useSubjectAnswers`, so one store serves the table and the form
 * alike, and a row keeps its own line while a sibling is being tested.
 *
 * ONE form serves add and edit, seeded blank or from the row: the two collect
 * the same fields, and the verb is the only difference — so it is the only
 * thing that varies, right down to the words the status line uses.
 *
 * A successful add, update or delete refreshes the catalog slice, and the table
 * re-renders from the fresh model with no page reload.
 *
 * The table wears the substrate's canonical themed class; the form keeps
 * WordPress's structural `form-table` layout.
 */

import { useRef, useState } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';

import { useVaultGraph } from './hooks/useVaultGraph';
import './vault-admin.scss';
import { primaryButtonClass } from '@newspack-nodes/shared/utils/buttonClass';
import { answerStatus } from '@newspack-nodes/shared/utils/answerStatus';
import Modal, { ModalHeader } from '@newspack-nodes/shared/components/Modal';
import { HeaderSlot } from '@newspack-nodes/shared/components/HeaderSlot';
import { useSubjectAnswers } from '@newspack-nodes/shared/hooks/useSubjectAnswers';
import { closeDialog } from '@newspack-nodes/shared/hooks/useDialog';
import type { MutableRefObject } from 'react';
import type { DialogHandle } from '@newspack-nodes/shared/hooks/useDialog';
import type { ComposedPageFrameProps } from '@newspack-nodes/shared/composition/page/ComposedPageFrame';
import type { VaultAnswer, VaultServerFields } from './hooks/useVaultGraph';
import type { VaultServer } from './nodes/register';

/** A row's last answer, as the screen files it. */
type FiledAnswer = Pick< VaultAnswer, 'verb' | 'error' >;

/**
 * Minimal confirm dialog for a removal.
 *
 * The confirm button takes first focus, so the dialog is operable from the
 * keyboard the moment it opens. ESC and the backdrop cancel through `Modal`.
 * Remove runs the removal at once, then plays the exit like Cancel.
 *
 * @param props How the dialog ends.
 * @return The modal.
 */
function ConfirmRemoveModal( {
	onClose,
	onConfirm,
}: {
	/** Runs once the exit has played. */
	onClose: () => void;
	/** Runs the removal. */
	onConfirm: () => void;
} ) {
	const confirmRef = useRef< HTMLButtonElement >( null );
	const modal = useRef< DialogHandle >( null );

	return (
		<Modal
			ariaLabel={ __( 'Remove server', 'newspack-nodes' ) }
			onClose={ onClose }
			handleRef={ modal }
			initialFocus={ confirmRef }
		>
			<p>
				{ __(
					'Are you sure you want to remove this server?',
					'newspack-nodes'
				) }
			</p>
			<div className="newspack-nodes-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => closeDialog( modal ) }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>{ ' ' }
				<button
					type="button"
					ref={ confirmRef }
					className="button button-link-delete"
					onClick={ () => {
						onConfirm();
						closeDialog( modal );
					} }
				>
					{ __( 'Remove', 'newspack-nodes' ) }
				</button>
			</div>
		</Modal>
	);
}

/**
 * A refusal in the plainest words a status line can carry.
 *
 * @param e The refusal text the reply carried.
 * @return The status line.
 */
const errorText = ( e: string ) =>
	// translators: %s: error message.
	sprintf( __( 'Error: %s', 'newspack-nodes' ), e );

/**
 * What each command says about its own outcome, in that command's own words.
 *
 * `answerStatus` reads `busy`, `failed` and `ok`, and says nothing for a key
 * that is absent — which is why only `test` names its success. Add, update and
 * delete announce themselves in the table the answer refreshed, so a line
 * saying so as well would be noise.
 */
const VERB_TEXTS = {
	add: { busy: __( 'Adding…', 'newspack-nodes' ), failed: errorText },
	update: { busy: __( 'Saving…', 'newspack-nodes' ), failed: errorText },
	test: {
		busy: __( 'Testing…', 'newspack-nodes' ),
		failed: ( e: string ) =>
			// translators: %s: connection error message.
			sprintf( __( 'Failed: %s', 'newspack-nodes' ), e ),
		ok: __( 'Connected!', 'newspack-nodes' ),
	},
	delete: {
		busy: __( 'Working…', 'newspack-nodes' ),
		failed: ( e: string ) =>
			// translators: %s: removal error message.
			sprintf( __( 'Remove failed: %s', 'newspack-nodes' ), e ),
	},
};

/**
 * What the form starts from when it is adding rather than editing.
 *
 * The blank id IS the signal: `ServerModal` and `saveServer` each read
 * `'' === server.id` to tell an add from an edit, so there is no second mode
 * flag that could disagree with the seed.
 */
const BLANK_SERVER = {
	id: '',
	url: '',
	auth_username: '',
	group: '',
	auth_header: '',
	auth_scheme: '',
};

/** The `Vault::is_valid_id()` rule, which a server id and a group both obey. */
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * A single server row — its id, url and status, with Test, Edit and Remove.
 *
 * The row renders the answer that NAMED it. Each reply arrives already
 * addressed to one server — the sender put it in the reply path — so the table
 * hands each row its own, and a sibling being tested cannot blank this line.
 *
 * @param props The server the row lists, and what its buttons do.
 * @return The rendered row.
 */
function ServerRow( {
	server,
	answer,
	pending,
	onEdit,
	onRemove,
	onTest,
}: {
	/** Public server shape from the view model. */
	server: VaultServer;
	/** This row's last answer, or null. */
	answer: FiledAnswer | null;
	/** The verb outstanding about this row, if any. */
	pending: FiledAnswer[ 'verb' ] | null;
	/** Opens the form on this server. */
	onEdit: ( server: VaultServer ) => void;
	/** Removes the server. */
	onRemove: ( id: string ) => void;
	/** Probes the connection. */
	onTest: ( id: string ) => void;
} ) {
	const { id, url, group } = server;
	const [ isConfirmOpen, setIsConfirmOpen ] = useState( false );
	const busy = Boolean( pending );
	// An outstanding verb picks the words; once answered, the answer does.
	const verb = pending ?? answer?.verb;
	const status = answerStatus( answer, verb ? VERB_TEXTS[ verb ] : {}, busy );

	return (
		<tr data-server-id={ id }>
			<td>
				<code>{ id }</code>
			</td>
			<td>{ url }</td>
			<td>{ group }</td>
			<td>
				<span
					className={ `newspack-nodes-status test-status ${ status.tone }` }
				>
					{ status.text }
				</span>
			</td>
			<td>
				<button
					type="button"
					className="button button-small nodes-vault__test"
					data-server-id={ id }
					disabled={ busy }
					onClick={ () => onTest( id ) }
				>
					{ __( 'Test', 'newspack-nodes' ) }
				</button>{ ' ' }
				<button
					type="button"
					className="button button-small nodes-vault__edit"
					data-server-id={ id }
					disabled={ busy }
					onClick={ () => onEdit( server ) }
				>
					{ __( 'Edit', 'newspack-nodes' ) }
				</button>{ ' ' }
				<button
					type="button"
					className="button button-small button-link-delete nodes-vault__remove"
					data-server-id={ id }
					disabled={ busy }
					onClick={ () => setIsConfirmOpen( true ) }
				>
					{ __( 'Remove', 'newspack-nodes' ) }
				</button>
				{ isConfirmOpen && (
					<ConfirmRemoveModal
						onClose={ () => setIsConfirmOpen( false ) }
						onConfirm={ () => onRemove( id ) }
					/>
				) }
			</td>
		</tr>
	);
}

/**
 * The form's own refusal, before anything is sent.
 *
 * The store refuses every case as well, so this buys the operator a
 * message beside the field rather than a round trip ending in `add failed:
 * check URL format`.
 *
 * @param id    Trimmed server id.
 * @param url   Trimmed server URL.
 * @param group Trimmed group name; '' joins no group.
 * @return The refusal text, or '' when the fields are usable.
 */
function validate( id: string, url: string, group: string ) {
	if ( ! id ) {
		return __( 'ID is required', 'newspack-nodes' );
	}
	if ( ! ID_PATTERN.test( id ) ) {
		return __(
			'ID may hold only letters, digits, - and _ (at most 64)',
			'newspack-nodes'
		);
	}
	if ( ! url ) {
		return __( 'Server URL is required', 'newspack-nodes' );
	}
	if ( ! /^https:\/\//i.test( url ) ) {
		return __( 'URL must start with https://', 'newspack-nodes' );
	}
	if ( group && ! ID_PATTERN.test( group ) ) {
		return __(
			'Group may hold only letters, digits, - and _ (at most 64)',
			'newspack-nodes'
		);
	}
	return '';
}

/**
 * The server modal — id, url, group, username, password, credential header
 * and scheme, plus submit. Owns
 * the field state and the validation/status line. The dialog is the form, so
 * Enter in a field saves, as the footer button does; it closes on a successful
 * save (the answer clears `editing`) or on ESC / backdrop / Cancel.
 *
 * The seed says which act this is: a server with no id yet is one being added.
 * The answer arrives named after the id that was SENT — the row's existing one
 * on an edit — like every other command here, so the form reads it the way a row
 * does.
 *
 * @param props The entry the form starts from, and where a save goes.
 * @return The modal.
 */
function ServerModal( {
	server,
	onSave,
	answer,
	busy,
	onClose,
	handleRef,
}: {
	/** The row being edited, or BLANK_SERVER. */
	server: Omit< VaultServer, 'has_credentials' >;
	/** Save callback; the password rides untrimmed. */
	onSave: ( fields: VaultServerFields ) => void;
	/** The answer for the submitted id, if any. */
	answer: FiledAnswer | null;
	/** Whether the save is outstanding. */
	busy: boolean;
	/** Runs once the modal's exit has played. */
	onClose: () => void;
	/** Takes the modal's animated close. */
	handleRef: MutableRefObject< DialogHandle | null >;
} ) {
	const isNew = '' === server.id;
	const title = isNew
		? __( 'Add New Server', 'newspack-nodes' )
		: __( 'Edit Server', 'newspack-nodes' );
	const [ id, setId ] = useState( server.id );
	const [ url, setUrl ] = useState( server.url );
	const [ group, setGroup ] = useState( server.group ?? '' );
	const [ username, setUsername ] = useState( server.auth_username ?? '' );
	// Never seeded: the stored password does not reach the browser at all.
	const [ password, setPassword ] = useState( '' );
	const [ header, setHeader ] = useState( server.auth_header ?? '' );
	const [ scheme, setScheme ] = useState( server.auth_scheme ?? '' );
	// Local validation only; the answer supplies everything else.
	const [ invalid, setInvalid ] = useState( '' );

	const status = invalid
		? { text: invalid, tone: 'is-error' }
		: answerStatus( answer, VERB_TEXTS[ isNew ? 'add' : 'update' ], busy );

	const handleSave = () => {
		const trimmedId = id.trim();
		const trimmedUrl = url.trim();
		const trimmedGroup = group.trim();
		const refusal = validate( trimmedId, trimmedUrl, trimmedGroup );
		setInvalid( refusal );
		if ( refusal ) {
			return;
		}
		onSave( {
			id: trimmedId,
			url: trimmedUrl,
			group: trimmedGroup,
			auth_username: username.trim(),
			auth_password: password,
			auth_header: header.trim(),
			auth_scheme: scheme.trim(),
		} );
	};

	return (
		<Modal
			onClose={ onClose }
			onSubmit={ handleSave }
			handleRef={ handleRef }
			initialFocus="field"
		>
			<ModalHeader title={ title } />
			<table className="form-table" style={ { maxWidth: '600px' } }>
				<tbody>
					<tr>
						<th>
							<label htmlFor="vault-server-id">
								{ __( 'ID', 'newspack-nodes' ) }
							</label>
						</th>
						<td>
							<input
								type="text"
								id="vault-server-id"
								className="regular-text"
								placeholder="prod-web-01"
								value={ id }
								onChange={ ( e ) => setId( e.target.value ) }
							/>
							<p className="description">
								{ __(
									'Letters, digits, hyphen, underscore.',
									'newspack-nodes'
								) }
								{ ! isNew &&
									` ${ __(
										'Renaming unlinks topologies that name it.',
										'newspack-nodes'
									) }` }
							</p>
						</td>
					</tr>
					<tr>
						<th>
							<label htmlFor="vault-server-url">
								{ __( 'Server URL', 'newspack-nodes' ) }
							</label>
						</th>
						<td>
							<input
								type="url"
								id="vault-server-url"
								className="regular-text"
								placeholder="https://example.com"
								value={ url }
								onChange={ ( e ) => setUrl( e.target.value ) }
							/>
							<p className="description">
								{ __(
									'HTTPS URL the credential goes to.',
									'newspack-nodes'
								) }
							</p>
						</td>
					</tr>
					<tr>
						<th>
							<label htmlFor="vault-server-group">
								{ __( 'Group', 'newspack-nodes' ) }
							</label>
						</th>
						<td>
							<input
								type="text"
								id="vault-server-group"
								className="regular-text"
								placeholder="spoke"
								value={ group }
								onChange={ ( e ) => setGroup( e.target.value ) }
							/>
							<p className="description">
								{ __(
									'Topologies reach servers by group.',
									'newspack-nodes'
								) }
							</p>
						</td>
					</tr>
					<tr>
						<th>
							<label htmlFor="vault-server-username">
								{ __( 'Username', 'newspack-nodes' ) }
							</label>
						</th>
						<td>
							<input
								type="text"
								id="vault-server-username"
								className="regular-text"
								value={ username }
								onChange={ ( e ) =>
									setUsername( e.target.value )
								}
							/>
							<p className="description">
								{ __(
									'Set it for Basic auth.',
									'newspack-nodes'
								) }
							</p>
						</td>
					</tr>
					<tr>
						<th>
							<label htmlFor="vault-server-password">
								{ __(
									'Application Password',
									'newspack-nodes'
								) }
							</label>
						</th>
						<td>
							<input
								type="password"
								id="vault-server-password"
								className="regular-text"
								value={ password }
								onChange={ ( e ) =>
									setPassword( e.target.value )
								}
							/>
							<p className="description">
								{ isNew
									? __(
											'Application Password or API token.',
											'newspack-nodes'
									  )
									: __(
											'Blank keeps the stored one.',
											'newspack-nodes'
									  ) }
							</p>
						</td>
					</tr>
					<tr>
						<th>
							<label htmlFor="vault-server-header">
								{ __( 'Credential header', 'newspack-nodes' ) }
							</label>
						</th>
						<td>
							<input
								type="text"
								id="vault-server-header"
								className="regular-text"
								placeholder="X-Api-Key"
								value={ header }
								onChange={ ( e ) =>
									setHeader( e.target.value )
								}
							/>
							<p className="description">
								{ __(
									'Token header when Username is blank.',
									'newspack-nodes'
								) }
							</p>
						</td>
					</tr>
					<tr>
						<th>
							<label htmlFor="vault-server-scheme">
								{ __( 'Scheme', 'newspack-nodes' ) }
							</label>
						</th>
						<td>
							<input
								type="text"
								id="vault-server-scheme"
								className="regular-text"
								placeholder="Bearer"
								value={ scheme }
								onChange={ ( e ) =>
									setScheme( e.target.value )
								}
							/>
							<p className="description">
								{ __(
									'Token prefix, or blank for none.',
									'newspack-nodes'
								) }
							</p>
						</td>
					</tr>
				</tbody>
			</table>
			<div className="newspack-nodes-modal__actions">
				<span
					id="vault-server-status"
					className={ `newspack-nodes-status nodes-vault__save-status ${ status.tone }` }
				>
					{ status.text }
				</span>
				<button
					type="button"
					className="button"
					onClick={ () => closeDialog( handleRef ) }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
				<button
					type="submit"
					className={ primaryButtonClass( busy ) }
					id="vault-server-save"
					disabled={ busy }
				>
					{ isNew
						? __( 'Add Server', 'newspack-nodes' )
						: __( 'Save Changes', 'newspack-nodes' ) }
				</button>
			</div>
		</Modal>
	);
}

/**
 * The Vault credential screen: the server table and the add/edit modal.
 *
 * Holds three pieces of screen state and no data — which row the form is open
 * on, which id the outstanding save was addressed to, and each row's last
 * answer. Everything else comes from `useVaultGraph`.
 *
 * @param props Where the screen's controls go.
 * @return The rendered admin app.
 */
export default function VaultAdmin( {
	headerControlsSlot,
}: {
	/**
	 * Station shared-header slot to portal the Add control into; null
	 * withholds it while the host's slot mounts, undefined renders it inline.
	 */
	headerControlsSlot?: ComposedPageFrameProps[ 'headerControlsSlot' ];
} ) {
	// The row open in the form; BLANK_SERVER means adding, null means closed.
	const [ editing, setEditing ] = useState< Omit<
		VaultServer,
		'has_credentials'
	> | null >( null );
	const [ submitted, setSubmitted ] = useState< string | null >( null );
	const serverModal = useRef< DialogHandle | null >( null );
	const { file, answerFor } = useSubjectAnswers< FiledAnswer >();
	const {
		servers,
		error,
		addServer,
		updateServer,
		removeServer,
		testServer,
		pendingVerb,
	} = useVaultGraph( {
		onAnswer: ( { verb, subject, error: refusal } ) => {
			// A reply naming no subject is about no row.
			if ( null !== subject ) {
				file( subject, { verb, error: refusal } );
			}
			// A successful save closes the modal, on its own answer.
			if ( ! refusal && ( 'add' === verb || 'update' === verb ) ) {
				serverModal.current?.close();
			}
		},
	} );

	// An entry with no id yet is one being added; everything else is an edit.
	const verb = editing && '' === editing.id ? 'add' : 'update';

	const saveServer = (
		row: Pick< VaultServer, 'id' >,
		fields: VaultServerFields
	) => {
		if ( 'add' === verb ) {
			setSubmitted( fields.id );
			addServer( fields );
			return;
		}
		// Addressed by the id the row HAS — the new one rides as a field.
		setSubmitted( row.id );
		updateServer( row.id, fields );
	};

	// The Add trigger, which the station header takes when it offers a slot.
	const controls = (
		<button
			type="button"
			className="nodes-cards__new nodes-vault__add-trigger button"
			onClick={ () => setEditing( BLANK_SERVER ) }
		>
			{ __( '+ Add Server', 'newspack-nodes' ) }
		</button>
	);

	return (
		<div className="event-aggregator-servers-admin">
			{ error && (
				<div className="newspack-nodes-error-banner">
					<p>{ error }</p>
				</div>
			) }
			<HeaderSlot slot={ headerControlsSlot }>{ controls }</HeaderSlot>
			<table className="newspack-nodes-table">
				<thead>
					<tr>
						<th style={ { width: '12%' } }>
							{ __( 'ID', 'newspack-nodes' ) }
						</th>
						<th style={ { width: '36%' } }>
							{ __( 'URL', 'newspack-nodes' ) }
						</th>
						<th style={ { width: '12%' } }>
							{ __( 'Group', 'newspack-nodes' ) }
						</th>
						<th style={ { width: '15%' } }>
							{ __( 'Status', 'newspack-nodes' ) }
						</th>
						<th style={ { width: '25%' } }>
							{ __( 'Actions', 'newspack-nodes' ) }
						</th>
					</tr>
				</thead>
				<tbody>
					{ servers && servers.length > 0 ? (
						servers.map( ( server ) => (
							<ServerRow
								key={ server.id }
								server={ server }
								answer={ answerFor( server.id ) }
								pending={ pendingVerb( server.id ) }
								onEdit={ setEditing }
								onRemove={ removeServer }
								onTest={ testServer }
							/>
						) )
					) : (
						<tr>
							<td colSpan={ 5 }>
								{ __(
									'No servers configured.',
									'newspack-nodes'
								) }
							</td>
						</tr>
					) }
				</tbody>
			</table>

			{ editing && (
				<ServerModal
					server={ editing }
					onSave={ ( fields ) => saveServer( editing, fields ) }
					answer={
						null === submitted ? null : answerFor( submitted )
					}
					busy={ verb === pendingVerb( submitted ) }
					handleRef={ serverModal }
					onClose={ () => {
						setEditing( null );
						setSubmitted( null );
					} }
				/>
			) }
		</div>
	);
}
