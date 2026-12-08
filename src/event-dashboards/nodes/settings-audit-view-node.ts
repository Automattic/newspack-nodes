import { Node, kindGuard } from '../../runtime/node';
import { ReactBridge } from '../../runtime/react-bridge';
import { TIMESTAMP, VALUE } from '../../runtime/message';
import type { Message } from '../../runtime/message';
import type { NodeSchemaRecord } from '../../runtime/node';
import { isRecord } from '../../runtime/guards';

/**
 * One settings change on the timeline: its arrival sequence, its instant and
 * option, and the value excerpts the writer's allowlist let through.
 */
interface SettingsAuditEntry {
	id: number;
	ts: number;
	option: string;
	old?: string;
	new?: string;
}

/**
 * Entries held before the oldest ARRIVAL is dropped.
 *
 * The dashboard subscribes in history mode, replaying the whole of
 * `settings.p0` retention, so this cap is what bounds a long-lived tab. Only
 * `newspack_`-prefixed options are watched, and a day of their changes sits
 * well under it.
 */
const MAX_ENTRIES = 5000;

/**
 * Shortest gap between two publishes, in milliseconds.
 *
 * Leading edge plus one trailing flush, so a replay burst publishes at its
 * start and again when it settles rather than re-rendering React per frame.
 */
const PUBLISH_THROTTLE_MS = 500;

/**
 * `settings-audit:view` — the Config Audit timeline model over settings.p0.
 *
 * Each inbound frame is one settings-change event (`Settings_Event_Writer` writes
 * VALUE = `{ option }` plus, for allowlisted options, `old`/`new` value excerpts;
 * the instant is the Message TIMESTAMP). The view appends `{ id, ts, option, old?,
 * new? }` to a bounded ring (the oldest ARRIVAL dropped past `maxEntries`) and
 * publishes a throttled newest-first snapshot as the `view` field, `{ entries }`.
 * Nothing is deduped — every change is its own event, so two edits to one option
 * are two rows.
 *
 * A terminal view node: no target, no sink, and it sends nothing. `fill()`
 * returns on every shape it cannot use instead of throwing, because Router
 * dispatches it with no per-message try/catch and a throw would abort the whole
 * message turn.
 *
 * @param [maxEntries] Ring cap (defaults to MAX_ENTRIES; injectable for tests).
 */
export class SettingsAuditViewNode extends ReactBridge( Node ) {
	/** The timeline and its ring: up to 5000 settings events apiece. */
	static dumpOmits = [ 'view', '_entries' ];

	declare maxEntries: number;

	declare _entries: SettingsAuditEntry[];

	declare _seq: number;

	declare _lastPublish: number;

	declare _flushTimer: ReturnType< typeof setTimeout > | null;

	/** The published timeline React reads, null until the first publish. */
	declare view: { entries: SettingsAuditEntry[] } | null;

	/**
	 * Sizes the ring and zeroes the throttle state.
	 *
	 * @param [maxEntries] Ring cap; MAX_ENTRIES when omitted. Tests pass a
	 *                     small value to exercise the oldest-drop path.
	 */
	constructor( maxEntries?: number ) {
		super();
		this.maxEntries = maxEntries || MAX_ENTRIES;
		// Arrival order; snapshot() sorts newest-first on publish.
		this._entries = [];
		this._seq = 0;
		this._lastPublish = 0;
		this._flushTimer = null;
		this.view = null;
	}

	/**
	 * Append one settings-change event to the ring, then publish (throttled).
	 *
	 * A frame whose VALUE is not an object carrying a non-empty `option` string is
	 * not a settings-change record and is ignored — the counter still advances, so
	 * the overlay's throughput reflects everything that arrived. `old` and `new`
	 * ride only when the writer's allowlist let the value excerpts through, so both
	 * are copied only when present as strings.
	 *
	 * `id` is the arrival sequence, which breaks a timestamp tie in `snapshot()`
	 * and gives React a key that survives every re-sort. A frame carrying no
	 * TIMESTAMP records `ts` 0, which the table renders as an em dash.
	 *
	 * @param message The 7-field positional message; VALUE is the event record,
	 *                TIMESTAMP the instant of the change.
	 */
	fill( message: Message ) {
		// Terminal node (no sink): count here for the overlay's throughput.
		this.counter += 1;

		const value = message[ VALUE ];
		if (
			! isRecord( value ) ||
			'string' !== typeof value.option ||
			'' === value.option
		) {
			return; // not a settings-change record — ignore.
		}

		this._seq += 1;
		const entry: SettingsAuditEntry = {
			id: this._seq,
			ts: Number( message[ TIMESTAMP ] ) || 0,
			option: value.option,
		};
		if ( 'string' === typeof value.old ) {
			entry.old = value.old;
		}
		if ( 'string' === typeof value.new ) {
			entry.new = value.new;
		}
		this._entries.push( entry );
		if ( this._entries.length > this.maxEntries ) {
			this._entries.shift();
		}
		this._maybePublish();
	}

	/**
	 * Publish now, or arm a trailing flush when inside the throttle window.
	 *
	 * Leading-edge throttle plus a single trailing timer, so a full-replay burst
	 * publishes once at its start and once more when it settles — the newest entry
	 * always lands without a publish per frame.
	 */
	_maybePublish() {
		const now = Date.now();
		if ( now - this._lastPublish < PUBLISH_THROTTLE_MS ) {
			if ( null === this._flushTimer ) {
				const wait = PUBLISH_THROTTLE_MS - ( now - this._lastPublish );
				this._flushTimer = setTimeout(
					() => this._publishNow(),
					Math.max( 0, wait )
				);
			}
			return;
		}
		this._publishNow();
	}

	/**
	 * Publish the snapshot immediately and reset the throttle window.
	 *
	 * Cancels any armed trailing flush first, so an entry that arrives just before
	 * a leading-edge publish does not trigger a redundant second one.
	 */
	_publishNow() {
		if ( null !== this._flushTimer ) {
			clearTimeout( this._flushTimer );
			this._flushTimer = null;
		}
		this._lastPublish = Date.now();
		this.setField( 'view', { entries: this.snapshot() } );
	}

	/**
	 * The published timeline: a newest-first copy of the ring.
	 *
	 * Sorted by timestamp descending, with the arrival sequence (`id`) descending as
	 * the tiebreak, so changes sharing one second still read in the order they
	 * happened. A fresh array every time — React must not see the live ring mutate.
	 *
	 * @return Entries shaped `{ id, ts, option, old?, new? }`.
	 */
	snapshot() {
		return this._entries
			.slice()
			.sort( ( a, b ) => b.ts - a.ts || b.id - a.id );
	}

	/**
	 * Tear down, cancelling any armed trailing flush.
	 *
	 * Without the cancel, a pending timer would publish on a node the graph
	 * has already dropped.
	 */
	removeNode() {
		if ( null !== this._flushTimer ) {
			clearTimeout( this._flushTimer );
			this._flushTimer = null;
		}
		super.removeNode();
	}

	/**
	 * Hidden from the node palette: the dashboard wires this sink itself, and it
	 * takes no arguments and no target.
	 *
	 * @return The `node_schema()` descriptor the console and `help` read.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description:
				'Config Audit render-model sink (option-name timeline).',
			registrations: [ 'view' ],
			// Terminal receiver: no target → no out-port.
			has_target: false,
			arguments: [],
			commands: [],
		};
	}
}

/** The guard telling the settings audit's view node from any other node. */
export const isSettingsAuditViewNode =
	kindGuard< SettingsAuditViewNode >( '_entries' );
