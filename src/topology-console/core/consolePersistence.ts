/**
 * localStorage persistence for the console's session state: the debug
 * overlay's transcript, the topology console's station transcript, the REPL
 * command history and the `debug_ui` choice. Neither `debug_level` nor a
 * node's `debug_state` is stored: a reload starts both at 0.
 *
 * Every read and write goes through `readStorage` / `writeStorage`, so
 * private-mode, disabled or quota-full storage degrades to in-memory defaults
 * rather than throwing, and a corrupt stored value falls back to those same
 * defaults. Credential values are masked on the way IN: what a browser stores
 * has no expiry, and the server never hands a stored password back
 * (`Vault_CI_Node::public_shape` strips it).
 *
 * Both REPLs share this module — the topology console for the station transcript
 * and ReplFooter's history, the debug overlay for the transcript and
 * `debug_ui` — so it lives in `topology-console/core`, where
 * each can import it.
 */

import { TRANSCRIPT_MAX } from '../../runtime/dumper-node';
import { Core } from '../../runtime/core';
import { REDACTED } from '../../runtime/node';
import { readStorage, writeStorage } from '../../shared/utils/storage';

/** Namespace prefix on every key this module owns. */
const NS = 'newspack-nodes:console:';

/** Where the debug overlay's transcript is stored. */
const TRANSCRIPT_KEY = `${ NS }transcript`;

/**
 * Where the topology console's station transcript is stored. Its own key, so the
 * worker-realm lines and the overlay's transcript never clobber each other.
 */
const STATION_TRANSCRIPT_KEY = `${ NS }station-transcript`;

/** Where the REPL's command history is stored. */
const HISTORY_KEY = `${ NS }history`;

/** Where the `debug_ui` choice is stored. */
const DEBUG_UI_KEY = `${ NS }debug-ui`;

/**
 * Most command lines a persisted history keeps. A transcript takes its cap from
 * Dumper's `TRANSCRIPT_MAX` instead, so a restored transcript holds exactly
 * what the live ring would.
 */
const MAX_PERSISTED_HISTORY = 100;

/**
 * Read a JSON array from storage.
 *
 * Absent, unreadable, unparseable and non-array values all answer with an empty
 * array — a caller restoring a transcript or a history has one
 * nothing-to-restore branch for the four.
 *
 * @param key Storage key.
 * @return The stored array, empty when there is nothing usable.
 */
function readArray( key: string ) {
	const raw = readStorage( key );
	if ( null === raw ) {
		return [];
	}
	try {
		const value = JSON.parse( raw );
		return Array.isArray( value ) ? value : [];
	} catch ( e ) {
		return [];
	}
}

/**
 * Matches an argument token in each of the three shapes a value arrives in:
 * the whole token quoted (`'--k=a b'`), the value quoted (`--k="a b"`), and a
 * bare value running to the next space. One alternation covers all three
 * because a second pass re-matches the redaction the first one wrote and eats
 * its closing quote.
 */
const ARG_TOKEN =
	/(['"])(--[\w.-]+=)(?:\\.|(?!\1)[^\\])*\1|(--[\w.-]+=)('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\S*)/g;

/** Matches a `"name": "value"` pair inside a rendered JSON command payload. */
const JSON_PAIR = /("[\w.-]+"\s*:\s*)"(?:\\.|[^"\\])*"/g;

/**
 * Mask credential values in a console line. Two shapes carry them: a
 * `--password=…` argument token (what the Vault UI sends, what the REPL
 * echoes verbatim, and what the history recalls), and a `"password":"…"` pair
 * inside a rendered command payload. The name survives so the line still
 * reads; only the value goes.
 *
 * A value ends where its QUOTING says it ends, not at the first space. A
 * passphrase makes `Node::serialize_args()` quote the whole token —
 * `'--password=correct horse battery'` — so a matcher stopping at
 * whitespace leaves everything past the first word sitting in localStorage
 * beside the redaction marker. Both quote characters appear: serialize_args
 * emits single quotes, the JSON payload shape double. The masked line stays
 * quoted as it arrived, so history recalls it replayable.
 *
 * @param text A console line.
 * @return The line with credential values masked.
 */
function redactSecrets( text: string ) {
	if ( 'string' !== typeof text ) {
		return text;
	}
	const secret = ( name: string ) => Core.isSecretProperty( name );
	return text
		.replace( ARG_TOKEN, ( all, quote, wrapped, lead, value ) => {
			if ( wrapped ) {
				return secret( wrapped )
					? `${ quote }${ wrapped }${ REDACTED }${ quote }`
					: all;
			}
			if ( ! secret( lead ) ) {
				return all;
			}
			const q = /^['"]/.test( value ) ? value[ 0 ] : '';
			return `${ lead }${ q }${ REDACTED }${ q }`;
		} )
		.replace( JSON_PAIR, ( all, lead ) =>
			secret( lead ) ? `${ lead }"${ REDACTED }"` : all
		);
}

/**
 * Persist a transcript under one key: the newest `TRANSCRIPT_MAX` entries, each
 * line masked. An entry whose `text` is not a string is stored as it arrived.
 *
 * @param key     Storage key.
 * @param entries Stamped transcript entries, oldest first.
 */
function saveTranscriptTo( key: string, entries: object[] ) {
	const safe = ( entries || [] )
		.slice( -TRANSCRIPT_MAX )
		.map( ( e ) =>
			e && 'text' in e && 'string' === typeof e.text
				? { ...e, text: redactSecrets( e.text ) }
				: e
		);
	writeStorage( key, JSON.stringify( safe ) );
}

/**
 * Restore the debug overlay's transcript from the last session. Feed the result
 * to `DumperNode.restore()`, which drops an entry that is not a transcript line
 * and stamps one stored without a key.
 *
 * @return The stored transcript entries, oldest first; empty when nothing is
 *         stored, storage is unavailable, or the stored value is corrupt.
 */
export function loadTranscript() {
	return readArray( TRANSCRIPT_KEY );
}

/**
 * Persist the debug overlay's transcript, newest TRANSCRIPT_MAX
 * entries only, with credential values masked.
 *
 * @param entries Stamped transcript entries, oldest first.
 */
export function saveTranscript( entries: object[] ) {
	saveTranscriptTo( TRANSCRIPT_KEY, entries );
}

/**
 * Restore the topology console's station transcript — the worker-realm lines, kept
 * under their own key so the overlay's transcript never clobbers them.
 *
 * @return The stored transcript entries, oldest first; empty when nothing is
 *         stored or the stored value is corrupt.
 */
export function loadStationTranscript() {
	return readArray( STATION_TRANSCRIPT_KEY );
}

/**
 * Persist the topology console's station transcript under its own key, capped and
 * redacted the same way the overlay transcript is.
 *
 * @param entries Stamped transcript entries, oldest first.
 */
export function saveStationTranscript( entries: object[] ) {
	saveTranscriptTo( STATION_TRANSCRIPT_KEY, entries );
}

/**
 * Restore the REPL's command history — what ReplFooter's up/down arrows recall.
 *
 * @return Command lines, oldest first; empty when nothing is stored or the
 *         stored value is corrupt.
 */
export function loadHistory(): string[] {
	return readArray( HISTORY_KEY );
}

/**
 * Persist the REPL's command history, newest MAX_PERSISTED_HISTORY lines only,
 * masked the same way the transcript is — the typed line and its transcript
 * echo are the same keystroke, so masking one without the other masks nothing.
 *
 * @param entries Command lines, oldest first.
 */
export function saveHistory( entries: string[] ) {
	writeStorage(
		HISTORY_KEY,
		JSON.stringify(
			( entries || [] )
				.slice( -MAX_PERSISTED_HISTORY )
				.map( redactSecrets )
		)
	);
}

/**
 * Restore whether UI-button traffic shows in the transcript.
 *
 * @return The stored choice, false when unset.
 */
export function loadDebugUi() {
	return '1' === readStorage( DEBUG_UI_KEY );
}

/**
 * Persist whether UI-button traffic shows in the transcript.
 *
 * @param on The `debug_ui` state the Dumper publishes, 1 or 0.
 */
export function saveDebugUi( on: number ) {
	writeStorage( DEBUG_UI_KEY, on ? '1' : '0' );
}
