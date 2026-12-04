/**
 * The one message shape in the browser: the 7-field positional array, its type
 * bitmask, and the JSON codec that puts it on the wire.
 *
 * Index through the constants below. There is no object form and no hash form
 * (ADR-2): the array in memory IS the array on the wire, so a boundary
 * never pays for a key-to-index translation, and a forwarding path indexes
 * rather than hashes.
 *
 * `includes/class-message.php` decides the layout. Every index, flag and label
 * here mirrors it, and `__tests__/message.test.js` pins them, so a drift
 * between the two ports fails a suite rather than a production decode. The
 * ports part company on a frame that is not exactly seven fields: PHP throws,
 * where `unpack()` hands back a fresh message for bad JSON or a short list and
 * keeps the first seven fields of a longer one.
 */

/**
 * Bitmask of the TM_* flags below. Test it with `&` — a strict `===` misses
 * every composite, and composites are routine (`TM_COMMAND | TM_RESPONSE`).
 */
export const TYPE = 0;

/** Unix timestamp in seconds, a float, stamped at mint. */
export const TIMESTAMP = 1;

/** Slash-delimited path the message came from; a reply addresses TO=FROM. */
export const FROM = 2;

/** Slash-delimited path it is bound for; Router peels one segment per hop. */
export const TO = 3;

/** Producer-owned identifier — a reader's `{segment}:{offset}:{length}`. */
export const ID = 4;

/** Partition and grouping key. A forwarder carries it, never overwrites it. */
export const KEY = 5;

/** The payload: a string under TM_BYTESTREAM, a struct under TM_STRUCT. */
export const VALUE = 6;

/**
 * Last canonical index. `pack()` and `unpack()` slice through it, which is what
 * drops whatever sits past VALUE.
 *
 * @testonly Exported so the wire-shape test can pin the layout.
 */
export const LAST_VALUE_INDEX = VALUE;

/**
 * Provenance taint appended AFTER the canonical seven, so its presence means
 * "minted in this process". `pack()` slices it off and nothing arriving over
 * the wire can carry it, which is what makes it trustworthy as the
 * interpreter's default authorization gate (ADR-15).
 */
export const LOCAL = 7;

/** A string VALUE — one raw line or frame. Mutually exclusive with TM_STRUCT. */
export const TM_BYTESTREAM = 1;

/** End of a stream. An interpreter bounces an unaddressed one TO=FROM. */
export const TM_EOF = 2;

/** Round-trip probe carrying its send time; the receiver bounces it back. */
export const TM_PING = 4;

/** Graph construction and administration, dispatched by an interpreter. */
export const TM_COMMAND = 8;

/**
 * A structured VALUE — an array or an object. Consumers gate on this flag, not
 * on the VALUE's runtime type.
 */
export const TM_STRUCT = 16;

/** A failure, addressed TO=FROM so it walks the breadcrumb trail back. */
export const TM_ERROR = 32;

/** An unsolicited notice; its VALUE is a flat string, never a struct. */
export const TM_INFO = 64;

/** A live query, answered in the addressed node's own `fill()`. */
export const TM_REQUEST = 128;

/** Marks an answer, so the interpreter it passes does not re-dispatch it. */
export const TM_RESPONSE = 256;

/** Fire-and-forget command: the interpreter suppresses the routed reply. */
export const TM_NOREPLY = 512;

/**
 * The mint default: a message that exists but has not been typed yet.
 *
 * A free HIGH bit, so it matches NO type gate — an untyped message is inert
 * rather than every type at once (which is what a -1 sentinel would be as a
 * bitmask). Every minter assigns TYPE and overwrites it; one that reaches a sink
 * still carrying it is a bug, and the drop audit names it. A naked array (no
 * TYPE at all) stays TYPE_UNKNOWN — a different failure, worth telling apart.
 */
export const TM_UNTYPED = 1024;

/**
 * Raw log bytes, exactly as a segment holds them, with the place they begin in
 * ID. Mirror of PHP Message::TM_BATCH.
 */
export const TM_BATCH = 2048;

/**
 * The ONE flags-to-names map, beside the constants it names. Renderers read it
 * through typeLabels() and supply their own separator and no-match label; a
 * private copy is how a renderer ends up omitting a flag. Mirror of PHP
 * Message::TYPE_NAMES, in that file's order — the order both ports RENDER in,
 * which is not numeric order.
 */
const TYPE_NAMES: Array< [ number, string ] > = [
	[ TM_BYTESTREAM, 'TM_BYTESTREAM' ],
	[ TM_EOF, 'TM_EOF' ],
	[ TM_PING, 'TM_PING' ],
	[ TM_COMMAND, 'TM_COMMAND' ],
	[ TM_RESPONSE, 'TM_RESPONSE' ],
	[ TM_ERROR, 'TM_ERROR' ],
	[ TM_INFO, 'TM_INFO' ],
	[ TM_STRUCT, 'TM_STRUCT' ],
	[ TM_REQUEST, 'TM_REQUEST' ],
	[ TM_NOREPLY, 'TM_NOREPLY' ],
	[ TM_UNTYPED, 'TM_UNTYPED' ],
	[ TM_BATCH, 'TM_BATCH' ],
];

/**
 * The result inside a reply VALUE.
 *
 * A command reply wraps its result in `{ name, arguments, payload }` so the
 * reply can say which ask it answers; every other VALUE — a list, a line, a
 * refusal string — IS the result. Absent means null, never undefined, so a
 * consumer's `??` fallback fires on both.
 *
 * An enveloped VALUE with no `payload` unwraps to `fallback` — null by
 * default, so a payload-less ack cannot blank a poller's grid. `_metadata`
 * passes the value itself, because `dump_metadata` answers bare as often as
 * enveloped and the bare map IS the answer.
 *
 * @param value    The message VALUE.
 * @param fallback What an enveloped value with no payload unwraps to.
 * @return The payload, or the value itself.
 */
export function payloadOf( value: unknown, fallback: unknown = null ): unknown {
	if ( ! isRecord( value ) ) {
		return value ?? null;
	}
	return Array.isArray( value ) ? value : value.payload ?? fallback;
}

/**
 * Names of every flag set in `type`, in TYPE_NAMES order. Empty when `type`
 * sets no known flag — the caller names that case (the drop audit says
 * TYPE_UNKNOWN, the Dumper prints the unmatched bits in hex). Mirror of PHP
 * Message::type_labels().
 *
 * @param type The TYPE bitmask.
 * @return Label per set flag.
 */
export function typeLabels( type: number ): string[] {
	return TYPE_NAMES.filter( ( [ flag ] ) => 0 !== ( type & flag ) ).map(
		( [ , label ] ) => label
	);
}

/**
 * A message: the seven positional fields, then LOCAL when minted here. Its
 * slots are read through the field constants, never by type. TIMESTAMP is a
 * string when a composer forged one, and reaches the wire as typed.
 */
export type Message = [
	type: number,
	timestamp: number | string,
	from: string,
	to: string,
	id: string,
	key: string,
	value: unknown,
	local?: true,
];

/**
 * Mint a message: TM_UNTYPED, a timestamp, and empty strings everywhere else.
 * The caller assigns TYPE.
 *
 * TIMESTAMP is Unix SECONDS as a float rather than `Date.now()` milliseconds,
 * because PHP stamps seconds and a message crosses between the two ports.
 *
 * The slots are heterogeneous — VALUE carries a string, a struct, or a command
 * object — so the array is untyped on purpose; the field constants above are
 * what say which index means what.
 *
 * @return The 7-field positional message.
 */
export function newMessage(): Message {
	return [ TM_UNTYPED, Date.now() / 1000, '', '', '', '', '' ];
}

/**
 * Whether a value is a message: seven slots, each typed as `Message` declares,
 * and LOCAL only as `true`.
 *
 * @param value A value read off the wire, such as a reply's record.
 * @return True for a message.
 */
export function isMessage( value: unknown ): value is Message {
	return (
		Array.isArray( value ) &&
		( 7 === value.length ||
			( 8 === value.length && true === value[ LOCAL ] ) ) &&
		'number' === typeof value[ TYPE ] &&
		[ 'number', 'string' ].includes( typeof value[ TIMESTAMP ] ) &&
		[ FROM, TO, ID, KEY ].every(
			( slot ) => 'string' === typeof value[ slot ]
		)
	);
}

/**
 * Serialize a message for the wire as a JSON array of the canonical 7 fields.
 *
 * The `LOCAL` provenance taint lives past VALUE and never leaves this process,
 * so it is sliced off rather than encoded.
 *
 * @param m Message to serialize; extra fields past VALUE are dropped.
 * @return JSON array of exactly 7 fields.
 */
export function pack( m: Message ): string {
	return JSON.stringify( m.slice( 0, LAST_VALUE_INDEX + 1 ) );
}

/**
 * Split a flat TM_INFO VALUE — space-separated `KEY VALUE` pairs of
 * whitespace-free tokens, the shape of a stream's `connected` envelope and a
 * raw block's header — into a map, as PHP `Message::info_pairs()` does.
 *
 * @param value The VALUE.
 * @return Each KEY to the token after it, or null when a KEY has no VALUE or the VALUE is not a string.
 */
export function infoPairs( value: unknown ): Record< string, string > | null {
	if ( 'string' !== typeof value ) {
		return null;
	}
	// PHP's trim() set, which leaves other Unicode spaces in place.
	const tokens = value
		.replace( /^[ \t\n\r\0\v]+|[ \t\n\r\0\v]+$/g, '' )
		.split( / +/ );
	if ( 0 !== tokens.length % 2 ) {
		return null;
	}
	const info: Record< string, string > = {};
	for ( let i = 0; i < tokens.length; i += 2 ) {
		info[ tokens[ i ] ] = tokens[ i + 1 ];
	}
	return info;
}

/**
 * Parse a wire line back into a 7-field message.
 *
 * Never throws and never returns a short array: malformed JSON, a non-array, or
 * fewer than 7 fields all yield a fresh `newMessage()`, so a caller can index
 * `VALUE` unconditionally. A trailing eighth field — a peer claiming `LOCAL`
 * provenance — is truncated away.
 *
 * @param s JSON array as produced by `pack()`.
 * @return The 7-field positional message.
 */
export function unpack( s: string ): Message {
	let d: unknown;
	try {
		d = JSON.parse( s );
	} catch ( e ) {
		return newMessage();
	}
	if ( isFrame( d ) ) {
		const [ type, timestamp, from, to, id, key, value ] = d;
		return [ type, timestamp, from, to, id, key, value ];
	}
	return newMessage();
}

/**
 * Whether a parsed frame holds the seven positional fields. Their types are
 * the producer's word: neither port checks a field's type at the wire.
 *
 * @param d A parsed wire line.
 * @return True for an array of at least seven fields.
 */
function isFrame( d: unknown ): d is Message {
	return Array.isArray( d ) && d.length > LAST_VALUE_INDEX;
}

/**
 * Whether a value can be read by key: a struct VALUE or a command object.
 *
 * @param value Any VALUE, or a field of one.
 * @return True for a non-null object, an array included.
 */
export function isRecord( value: unknown ): value is Record< string, unknown > {
	return null !== value && 'object' === typeof value;
}

/**
 * @param value A field of a wire value.
 * @return Whether it is a list of strings.
 */
export function isStringList( value: unknown ): value is string[] {
	return (
		Array.isArray( value ) &&
		value.every( ( one ) => 'string' === typeof one )
	);
}

/**
 * @param value An optional field of a wire value.
 * @param type  The `typeof` it holds when present.
 * @return Whether it is absent or holds that type.
 */
export function optionalIs(
	value: unknown,
	type: 'string' | 'number' | 'boolean'
): boolean {
	return undefined === value || type === typeof value;
}

/** Each `typeof` name `nullableIs()` takes, by the type it names. */
interface TypeOfName {
	string: string;
	number: number;
	boolean: boolean;
}

/**
 * @param value A nullable field of a wire value.
 * @param type  The `typeof` it holds when not null.
 * @return Whether it is null or holds that type.
 */
export function nullableIs< K extends keyof TypeOfName >(
	value: unknown,
	type: K
): value is TypeOfName[ K ] | null {
	return null === value || type === typeof value;
}

/**
 * A log line without the NUL bytes an unclean stop can leave ahead of it, as
 * PHP's `Message::unpacked()` and `Tail_Node::text_record()` skip them: the
 * appends a stop lost read back as zeros, and the first record written after
 * the restart follows them on the same line.
 *
 * @param line One line of a log, without its newline.
 * @return The line from its first byte that is not NUL.
 */
export function withoutZeros( line: string ): string {
	let start = 0;
	while ( 0 === line.charCodeAt( start ) ) {
		start++;
	}
	return 0 === start ? line : line.slice( start );
}

/**
 * Parse a wire line as PHP's `Message::unpacked()` does: exactly seven
 * positional fields, or null, leading zeros skipped. The block split's torn
 * test, held to PHP's by `tests/fixtures/raw-blocks.json`.
 *
 * @param s One packed line.
 * @return The message, or null when the line will not unpack.
 */
export function unpacked( s: string ): Message | null {
	try {
		const d: unknown = JSON.parse( withoutZeros( s ) );
		return isFrame( d ) && 7 === d.length ? d : null;
	} catch ( e ) {
		return null;
	}
}

/**
 * A mixed message field as PHP's `Core::as_string()` reads it: a string or a
 * number as its string, a boolean as `1` or empty, anything else empty. The
 * one JS spelling of that cast, so every port of a PHP read agrees.
 *
 * @param value A raw message field.
 * @return Its PHP string.
 */
export function asString( value: unknown ): string {
	if ( 'boolean' === typeof value ) {
		return value ? '1' : '';
	}
	return 'string' === typeof value || 'number' === typeof value
		? String( value )
		: '';
}

/**
 * A mixed message field as PHP reads a list: `is_array ? array_values : []`.
 * An array passes through, an object yields its values, anything else is
 * empty; the elements stand as they are.
 *
 * @param value A raw message field.
 * @return Its PHP list.
 */
export function asList( value: unknown ): unknown[] {
	if ( Array.isArray( value ) ) {
		return value;
	}
	return isRecord( value ) ? Object.values( value ) : [];
}

/** Any UTF-16 unit outside ASCII; its absence makes length the byte count. */
const NON_ASCII = /[^\x00-\x7f]/;

/**
 * UTF-8 byte length of a string, matching what PHP's `strlen()` reports: a
 * lone surrogate counts as the three bytes of the U+FFFD it encodes as.
 *
 * Counted from the UTF-16 code units, allocating nothing, because a raw
 * block measures a megabyte at a time, and an all-ASCII string, which a
 * packed frame always is, takes one native scan.
 *
 * @param str String to measure; nullish counts as 0.
 * @return Byte length.
 */
export function byteLength( str: string | null | undefined ): number {
	if ( str === null || str === undefined || ! NON_ASCII.test( str ) ) {
		return str?.length ?? 0;
	}
	let bytes = str.length;
	for ( let i = 0; i < str.length; i++ ) {
		const unit = str.charCodeAt( i );
		if ( unit < 0x80 ) {
			continue;
		}
		if ( unit < 0x800 ) {
			bytes += 1;
			continue;
		}
		const low = str.charCodeAt( i + 1 );
		if (
			unit <= 0xdbff &&
			unit >= 0xd800 &&
			low >= 0xdc00 &&
			low <= 0xdfff
		) {
			// A surrogate pair: two units, four bytes.
			i++;
		}
		bytes += 2;
	}
	return bytes;
}

/**
 * Size of a message's VALUE slot, for telemetry and dumper display.
 *
 * A string VALUE is measured in UTF-8 bytes; a struct or command object is
 * measured as the character length of its JSON encoding, which is an estimate,
 * not a wire-exact byte count.
 *
 * @param m Message whose VALUE to measure.
 * @return Size; 0 when VALUE is null or undefined.
 */
export function valueSize( m: Message ): number {
	const v = m[ VALUE ];
	if ( typeof v === 'string' ) {
		return byteLength( v );
	}
	if ( v === null || v === undefined ) {
		return 0;
	}
	return JSON.stringify( v ).length;
}
