/**
 * The source registry: what each source name declares in this bundle, and
 * the live sources one `SourcesProvider` holds, with how many readers hold
 * each.
 *
 * Declarations stay with the bundle that made them, because every bundle
 * inlines its own copy of this module: a bundle reads the sources it
 * declared, and a second bundle declaring a name of its own never collides.
 *
 * A key is the source's name plus the stable JSON of its params, so equal
 * params share one live source and different params never do. Each live
 * source names its nodes under a prefix of its own, `<name>:<n>` with every
 * `/` of a namespaced name read as `:`, since a node name never holds `/`,
 * so the late answer to one key lands on that key's nodes and nowhere else
 * (ADR-7).
 * The ordinal alone is page-wide, because `Core`'s node names are.
 */

import { Core } from '@newspack-nodes/runtime';
import type { ReactNode } from 'react';
import type { NodeClass, NodeClassOrName } from '../../runtime/node';
import type { NodeRegistry } from '../../runtime/node-registry';
import type { LogRowStats } from '../components/LogRowList';
import type { AxisFormatter } from '../utils/axis-ticks';
import { announce } from '../utils/queryParams';
import type { SourceState } from './useSource';
import { isRecord, recordOf, sameEntries } from '../../runtime/guards';
import type { Fields, Guard } from '../../runtime/guards';
import type { Stored } from '../utils/stored';

/** What a source is read with, by name: equal params share one read. */
export type SourceParams = Record< string, unknown >;

/** Window key holding each page graph's count of live sources made. */
const ORDINALS_KEY = '__newspackNodesSourceOrdinals';

/** `window`, carrying the counts once a bundle makes a source. */
type OrdinalsWindow = Window & {
	[ ORDINALS_KEY ]?: WeakMap< NodeRegistry, number >;
};

/** What a chart's or a column's field declares beside its kind. */
interface FieldParts< M > {
	/** The words a block and its inspector name the field by. */
	label: string;
	/** Derives the field from the model, once per model. */
	value?: ( model: M ) => unknown;
}

/** A figure's parts, each reading the value `V` its field derives. */
interface ValueParts< V > {
	kind: 'value';
	/** The words a block and its inspector name the field by. */
	label: string;
	/** What the tile shows for the value. */
	format?: ( value: V ) => ReactNode;
	/** Names the `nodes-card--<modifier>` its tile wears. */
	modifier?: ( value: V ) => string;
	/** A dashicon slug its tile draws before the label. */
	icon?: string;
	/** A muted line beneath the label. */
	description?: string;
	/** False leaves its tile out. */
	shown?: ( value: V ) => boolean;
}

/**
 * A figure read off the model's own key, untyped by any guard, so its parts
 * read any value; one whose parts name a type derives it with `value`. A
 * field naming no part infers `V` as the field itself, which reads here too.
 */
type KeyRead< V > = { value?: undefined } & ValueParts< unknown > &
	( unknown extends V
		? unknown
		: V extends { label: string; kind: 'value' }
		? unknown
		: never );

/**
 * A figure a stat tile shows: `V` derived from the model `M` by `value`,
 * once per model, or the model's own key.
 */
export type ValueField< M = unknown, V = unknown > = ValueParts< V > &
	( { value: ( model: M ) => V } | KeyRead< V > );

/** What a field a chart draws declares beside its kind. */
interface ChartParts< M > extends FieldParts< M > {
	/** Prints the axis ticks. */
	format?: AxisFormatter;
	/** The axis formatter for the peak drawn. */
	formatFor?: ( peak: number ) => AxisFormatter;
	/** The axis title, else the label. */
	axis?: string;
}

/** A series map a time chart draws. */
export interface SeriesField< M = unknown > extends ChartParts< M > {
	kind: 'series';
}

/** A list of numbers a sparkline draws. */
export interface LineField< M = unknown > extends ChartParts< M > {
	kind: 'line';
}

/**
 * A column of the rows a table or a log stream lists. A cell's value is not
 * the model, so `format` reads any value; a log column's `cell` reads the
 * row `R` its stream's view serves.
 */
export interface RowsField< M = unknown, R = unknown > extends FieldParts< M > {
	kind: 'rows';
	/** What the cell shows for the value. */
	format?: ( value: unknown ) => ReactNode;
	/** A log column's whole cell. */
	cell?: ( row: R ) => ReactNode;
	/** A log column's grid track. */
	width?: string;
	/** A log column's header hover text. */
	tooltip?: string;
}

/** One field a source's model `M` shows, its parts by its kind. */
export type SourceField< M = unknown, V = unknown, R = unknown > =
	| ValueField< M, V >
	| SeriesField< M >
	| LineField< M >
	| RowsField< M, R >;

/**
 * A source's fields by key, `F` holding the value each figure derives and
 * `R` the row each log column's cell reads.
 */
export type SourceFields< M, F, R = unknown > = {
	[ K in keyof F ]: SourceField< NoInfer< M >, F[ K ], NoInfer< R > >;
};

/** The row a view class serves a log stream through its `lineAt()`. */
type RowOf< V extends NodeClass > = InstanceType< V > extends {
	lineAt: ( i: number ) => infer R;
}
	? NonNullable< R >
	: unknown;

/**
 * What every kind of source may declare, read with params `P`: useSource
 * reads the params and the source's host the model through their guards
 * before any part reads them.
 */
interface SourceBase< P, M, Fs > {
	label?: string;
	fields?: Fs;
	/** The page-state keys it is read with, each by the guard of its value. */
	params: Fields< P >;
	/** The guard of its model, read once a model before any part reads it. */
	model: Guard< M >;
	scope?: ( params: NoInfer< P > ) => string;
	group?: string;
	caption?: ( model: NoInfer< M > ) => string;
	rowKey?: string;
}

/** A source asked on an interval through its own Fetcher. */
export interface PollSource< P = SourceParams, M = unknown, Fs = AnyFields >
	extends SourceBase< P, M, Fs > {
	kind: 'poll';
	group: string;
	ci: string;
	command: string;
	args?: ( params: NoInfer< P > ) => string[] | null;
	transform?: ( answer: unknown, params: NoInfer< P > ) => unknown;
	viewClass?: NodeClass;
	transformClass?: NodeClassOrName;
	intervalMs: number;
	cadence?: string;
	retry?: boolean;
}

/** A source asked once, and again only when its answer went missing. */
export interface CommandSource< P = SourceParams, M = unknown, Fs = AnyFields >
	extends SourceBase< P, M, Fs > {
	kind: 'command';
	group: string;
	ci: string;
	command: string;
	args: ( params: NoInfer< P > ) => string[] | null;
	retry?: boolean;
}

/** A log tail riding the page's stream link. */
export interface StreamSource<
	P = SourceParams,
	M = unknown,
	Fs = AnyFields,
	V extends NodeClass = NodeClass,
> extends SourceBase< P, M, Fs > {
	kind: 'stream';
	subscribe: ( params: NoInfer< P > ) => string;
	viewClass: V;
	mode: 'history' | 'follow';
	browse?: boolean;
	cadence?: string;
	clearOnOpen?: boolean;
	count?: ( stats: LogRowStats ) => string;
	rate?: ( lps: number ) => string;
	placeholder?: string;
	empty?: string;
	columnsKey?: string;
}

/** A model made from the models of other sources. */
export interface DerivedSource< P = SourceParams, M = unknown, Fs = AnyFields >
	extends SourceBase< P, M, Fs > {
	kind: 'derived';
	from: string[];
	/** Takes the `from` sources' models, in `from` order; each narrows them. */
	derive: ( models: unknown[], params: NoInfer< P > ) => NoInfer< M >;
}

/** Each kind of source, its fields `Fs`. */
type Kinds< P, M, Fs, V extends NodeClass = NodeClass > =
	| PollSource< P, M, Fs >
	| CommandSource< P, M, Fs >
	| StreamSource< P, M, Fs, V >
	| DerivedSource< P, M, Fs >;

/** Any source's fields, by key, whatever each declarer typed. */
type AnyFields = Record< string, Stored< SourceField > >;

/**
 * What a source name declares, read with params `P`, making a model `M` and
 * showing fields whose figures derive `F`, a stream's log columns reading
 * the rows its view class `V` serves; `registerSource()` describes each
 * kind.
 */
export type SourceDeclaration<
	P = SourceParams,
	M = unknown,
	F = Record< string, unknown >,
	V extends NodeClass = NodeClass,
> = Kinds< P, M, SourceFields< M, F, RowOf< V > >, V >;

/** A declaration as the bundle keeps it: any params, any model. */
export type DeclaredSource = Stored<
	Kinds< SourceParams, unknown, AnyFields >
>;

/**
 * @param decl A declaration.
 * @param kind A kind.
 * @return Whether it declares that kind.
 */
export function isKind< K extends DeclaredSource[ 'kind' ] >(
	decl: DeclaredSource,
	kind: K
): decl is Extract< DeclaredSource, { kind: K } > {
	return kind === decl.kind;
}

/**
 * The page-state keys a source is read with.
 *
 * @param decl Its declaration.
 * @return The keys, in declared order.
 */
export const paramKeys = ( decl: DeclaredSource ): string[] =>
	Object.keys( decl.params );

/** This bundle's declarations, by name, each as its declarer gave it. */
const declared = new Map< string, DeclaredSource >();

/** One live source: a declaration read under one set of params. */
export interface Entry {
	/** Name and stable params, its identity. */
	key: string;
	/** The source. */
	name: string;
	/** What its name declares. */
	decl: DeclaredSource;
	/** What it was asked with. */
	params: SourceParams;
	/** Names its nodes, unique on the page. */
	prefix: string;
	/** The provider's sources it lives among. */
	sources: Sources;
	/** The readers holding it. */
	holders: number;
	/** Its last published state. */
	state: SourceState | null;
}

/** One provider's live sources and the listeners told of every change. */
export interface Sources {
	/** Live sources by key. */
	entries: Map< string, Entry >;
	/** Told after every change. */
	listeners: Set< () => void >;
	/**
	 * Moves when a source gains its first reader or loses its last, or a hold
	 * starts or ends.
	 */
	version: number;
	/**
	 * Each group's holds, keeping its sources alone still; an ungrouped
	 * source looks up `undefined`, which every hold leaves unset.
	 */
	groupHolds: Map< string | undefined, number >;
	/** The holds keeping every source still, as a row drag does. */
	holds: number;
}

/** The kinds a field may declare: a figure, a series map, a line, a column. */
const FIELD_KINDS = [ 'value', 'series', 'line', 'rows' ] as const;

/** One of `FIELD_KINDS`. */
export type FieldKind = ( typeof FIELD_KINDS )[ number ];

/**
 * Whether two declarations name the same values: each nested record key by
 * key, and every other value by identity.
 *
 * @param a One value.
 * @param b The other.
 * @return Whether they do.
 */
const alike = ( a: unknown, b: unknown ): boolean =>
	Object.is( a, b ) ||
	( isRecord( a ) && isRecord( b ) && sameEntries( a, b, alike ) );

/**
 * Declare a source under a name this bundle's blocks read it by.
 *
 * The same declaration again is taken, and the first stands; a different
 * one under a name already declared throws, because two readers of one name
 * would each get the other's data.
 *
 * Any kind may add `fields`, `{ key: { label, kind, format?, formatFor? } }`,
 * the fields of its model a block shows, each by its label. A field's
 * `kind` names the blocks that show it: `value`, a figure a stat tile shows;
 * `series`, a series map a time chart draws; `line`, a list of numbers a
 * sparkline draws; `rows`, a column of the rows a table or a log stream
 * lists. `format( value )` answers what a block shows, and a chart field's
 * `formatFor( peak )` the axis formatter for the peak drawn and `axis` the
 * words its axis is titled with, its label when it declares none.
 * `value( model )` derives a field the model does not hold, once per model
 * (`fieldValue()`), a figure's `modifier( value )` names the
 * `nodes-card--<modifier>` its tile wears, its `icon` a dashicon slug its
 * tile draws before the label and its `description` a muted line beneath,
 * and its `shown( value )` answering false leaves its tile out; a figure's
 * `format`, `modifier` and `shown` read the value its `value` derives, or
 * the model's own key, typed `F` by whichever names its type. A `rows` field
 * a log stream lists may declare `cell( row )`, its cell's content, typed
 * by the row its `viewClass` serves through `lineAt()` with no check of its
 * own, `width`, its column's grid track, and `tooltip`, its header's hover
 * text.
 * A source's `caption( model )` names
 * what a stats row shows, as the row's hover title, and its `rowKey` the
 * field a table keys each row by, as a string, else `id`. `params` maps
 * each page-state key a block reads its params from, each param named as its
 * key, to the guard of its value, which types `P`, so `args`, `scope`,
 * `subscribe`, `transform` and `derive` take the params typed; a reader
 * handing params a guard refuses reads an error and asks nothing. `label`
 * names the words a block's inspector names the source by, its name when it
 * declares none. `model` is the guard of the model `M`, which `derive`
 * makes and `caption` and each field's `value` read; a poll's `transform`
 * answers what its guard then reads, so a transform never narrows. The
 * source's host reads each model once before any part reads it, and a model
 * it refuses, a poll's null answer included, reads as the source's error,
 * its own error first, never as the model before it.
 * Two fields of one kind may not share a label, because a block's inspector
 * finds a field by its label.
 *
 * @param  name A name, `/` namespacing it.
 * @param  decl `{ kind: 'poll', group, ci, command, args?, transform?,
 *              viewClass?, transformClass?, intervalMs, cadence?, retry?,
 *              scope? }`, `{ kind: 'command', group, ci, command, args,
 *              retry?, scope? }`, `{ kind: 'stream', subscribe, viewClass,
 *              mode, group?, browse?, cadence?, clearOnOpen?, count?, rate?,
 *              placeholder?, empty?, columnsKey? }` or `{ kind: 'derived',
 *              from, derive }`; `args` and `subscribe` read the params. A
 *              poll naming a `viewClass` shows that view's model, with a
 *              `transformClass` node on the edge before it, and one naming a
 *              `cadence` page-state key asks at the milliseconds that key
 *              holds, outside its params, so a new cadence re-arms the same
 *              fetch, and one declaring `retry: false` asks once however long
 *              its answer takes, as a command declaring it does. While a new
 *              key of a poll, a command or a derived source loads, a reader
 *              sees the model it last showed under the declaration, as stale,
 *              when `scope( params )` answers the same for both keys, a
 *              derived source declaring none reading its inputs' scopes, so a
 *              new subject never shows another's model; `args` answering null
 *              asks nothing; a derived source shows `derive( models, params )`
 *              over the models of the sources `from` names. A stream declaring
 *              `browse` browses its glob's partitions through the `raw-logs`
 *              CI under its `group`; one naming a `cadence` key sends its view
 *              a `snapshot` control at that key's milliseconds; `clearOnOpen`
 *              empties its view before each open; and its log stream's chrome
 *              reads `count( stats )`, `rate( lps )`, `placeholder`, `empty`
 *              and the `columnsKey` a reader's columns are kept under.
 * @throws {TypeError} On an empty name, one declared otherwise, params not
 *                     declared as `{ key: guard }`, a model not declared as
 *                     a guard, a field declaring no kind it knows, or two
 *                     fields of one kind sharing a label.
 */
export function registerSource<
	P extends SourceParams,
	M,
	F,
	V extends NodeClass = NodeClass,
>( name: string, decl: SourceDeclaration< P, M, F, V > ): void {
	if ( 'string' !== typeof name || '' === name ) {
		throw new TypeError( `a source is named by a string: '${ name }'` );
	}
	if ( ! recordOf( isGuard )( decl.params ) ) {
		throw new TypeError(
			`source '${ name }' declares its params as { key: guard }, {} for none`
		);
	}
	if ( ! isGuard( decl.model ) ) {
		throw new TypeError(
			`source '${ name }' declares its model as a guard`
		);
	}
	if ( decl.fields ) {
		refuseFields( name, decl.fields );
	}
	const prior = declared.get( name );
	if ( prior && ! sameEntries( prior, decl, alike ) ) {
		throw new TypeError( `source '${ name }' is already declared` );
	}
	declared.set( name, prior ?? decl );
}

/**
 * @param value A declared part.
 * @return Whether it is a function, as a guard is.
 */
const isGuard = ( value: unknown ): value is Guard< unknown > =>
	'function' === typeof value;

/**
 * Refuse fields a block could not tell apart or show.
 *
 * @param  name   The source.
 * @param  fields Its fields.
 * @throws {TypeError} On a field declaring no kind it knows, or two fields of
 *                     one kind sharing a label.
 */
function refuseFields< M, F, R >(
	name: string,
	fields: SourceFields< M, F, R >
) {
	const labelled = new Map< string, string >();
	for ( const key in fields ) {
		if ( ! Object.hasOwn( fields, key ) ) {
			continue;
		}
		const { kind, label } = fields[ key ];
		const twin = labelled.get( `${ kind } ${ label }` );
		if ( twin ) {
			throw new TypeError(
				`${ name } fields '${ twin }' and '${ key }' are both labelled '${ label }'`
			);
		}
		labelled.set( `${ kind } ${ label }`, key );
		if ( ! FIELD_KINDS.includes( kind ) ) {
			throw new TypeError(
				`${ name } field '${ key }' declares no kind of ${ FIELD_KINDS.slice(
					0,
					-1
				).join( ', ' ) } or ${ FIELD_KINDS.at( -1 ) }`
			);
		}
	}
}

/**
 * @param name The source.
 * @return The refusal of params its declared guards do not read.
 */
export const refusedParams = ( name: string ): string =>
	`source '${ name }' is read with params its declaration refuses`;

/**
 * Every source this bundle declares, as `[ name, declaration ]`.
 *
 * @return They, in declared order.
 */
export const declaredSources = (): Array< [ string, DeclaredSource ] > => [
	...declared,
];

/**
 * What this bundle declares under `name`.
 *
 * @param  name A source.
 * @return Its declaration.
 * @throws {TypeError} When this bundle declares no `name`.
 */
export function sourceDeclaration( name: string ): DeclaredSource {
	const decl = declared.get( name );
	if ( ! decl ) {
		throw new TypeError( `no source is declared as '${ name }'` );
	}
	return decl;
}

/**
 * JSON with every object's keys sorted, so equal params spell one key.
 *
 * @param value The params, or any part of them.
 * @return The JSON.
 */
export function stableJson( value: unknown ): string {
	if ( Array.isArray( value ) ) {
		return `[${ value.map( stableJson ).join( ',' ) }]`;
	}
	if ( value && 'object' === typeof value ) {
		const record: Record< string, unknown > = { ...value };
		return `{${ Object.keys( record )
			.sort()
			.map(
				( key ) =>
					`${ JSON.stringify( key ) }:${ stableJson(
						record[ key ]
					) }`
			)
			.join( ',' ) }}`;
	}
	return JSON.stringify( value ) ?? 'null';
}

/**
 * The key a source read under `params` is held by.
 *
 * @param name   The source.
 * @param params What it is read with.
 * @return The key.
 */
export const sourceKey = ( name: string, params: SourceParams ): string =>
	`${ name } ${ stableJson( params ) }`;

/**
 * The next prefix on the graph `Core` holds now, unique across every
 * provider and bundle on the page.
 *
 * @param name The source.
 * @return `<name>:<n>`, each `/` read as `:`.
 */
function nextPrefix( name: string ): string {
	const host = window as OrdinalsWindow;
	host[ ORDINALS_KEY ] ??= new WeakMap();
	const ordinals = host[ ORDINALS_KEY ];
	const made = ( ordinals.get( Core.registry ) ?? 0 ) + 1;
	ordinals.set( Core.registry, made );
	return `${ name.replaceAll( '/', ':' ) }:${ made }`;
}

/**
 * A provider's live sources, none yet.
 *
 * @return They.
 */
export const createSources = (): Sources => ( {
	entries: new Map(),
	listeners: new Set(),
	version: 0,
	holds: 0,
	groupHolds: new Map(),
} );

/**
 * Mark which sources hold a reader as moved, and say so.
 *
 * @param sources The provider's sources.
 */
function moved( sources: Sources ): void {
	sources.version += 1;
	announce( sources );
}

/**
 * Start or end one hold on the sources of a provider in `groups`, or on
 * every source when it names none: while one stands over a source, a poll
 * asks nothing and the source shows nothing new.
 *
 * @param sources The provider's sources.
 * @param on      Start one, or end one.
 * @param groups  The groups it holds; null holds them all.
 */
export function hold(
	sources: Sources,
	on: boolean,
	groups: string[] | null = null
): void {
	const step = on ? 1 : -1;
	let changed = false;
	if ( null === groups ) {
		changed = 0 === sources.holds || 0 === sources.holds + step;
		sources.holds += step;
	} else {
		for ( const group of groups ) {
			const count = sources.groupHolds.get( group ) ?? 0;
			changed ||= 0 === count || 0 === count + step;
			sources.groupHolds.set( group, count + step );
		}
	}
	if ( changed ) {
		moved( sources );
	}
}

/**
 * Whether a hold stands over a live source: one on every source, or one on
 * its group.
 *
 * @param entry The live source.
 * @return Whether it is held.
 */
export const isHeld = ( entry: Entry ): boolean =>
	0 < entry.sources.holds ||
	0 < ( entry.sources.groupHolds.get( entry.decl.group ) ?? 0 );

/**
 * Hold the live source of `name` read under `params`, making it on the
 * first hold.
 *
 * @param  sources The provider's sources.
 * @param  name    A source this bundle declared.
 * @param  params  What it is read with.
 * @return The live source.
 * @throws {TypeError} When this bundle declares no `name`.
 */
export function acquire(
	sources: Sources,
	name: string,
	params: SourceParams
): Entry {
	const decl = sourceDeclaration( name );
	const key = sourceKey( name, params );
	let entry = sources.entries.get( key );
	if ( ! entry ) {
		entry = {
			key,
			name,
			decl,
			params,
			prefix: nextPrefix( name ),
			sources,
			holders: 0,
			state: null,
		};
		sources.entries.set( key, entry );
	}
	entry.holders += 1;
	if ( 1 === entry.holders ) {
		moved( entry.sources );
	}
	return entry;
}

/**
 * Let go of a live source. The last release only marks it unheld, so a
 * reader remounting in the same commit holds it again; `settle()` removes
 * it once its host has gone.
 *
 * @param entry The live source.
 */
export function release( entry: Entry ): void {
	entry.holders -= 1;
	if ( 0 === entry.holders ) {
		moved( entry.sources );
	}
}

/**
 * Its host has unmounted: forget a source every reader released, or ask for a
 * host again for one a reader took back meanwhile.
 *
 * @param entry The live source.
 */
export function settle( entry: Entry ): void {
	if ( 0 < entry.holders ) {
		moved( entry.sources );
		return;
	}
	if ( entry.sources.entries.get( entry.key ) === entry ) {
		entry.sources.entries.delete( entry.key );
	}
}

/**
 * The sources a reader holds, each wanting a host.
 *
 * @param sources The provider's sources.
 * @return They.
 */
export const heldSources = ( sources: Sources ) =>
	[ ...sources.entries.values() ].filter( ( entry ) => 0 < entry.holders );

/**
 * Record what a live source now shows and tell its readers.
 *
 * @param entry The live source.
 * @param state What it shows now.
 */
export function publish( entry: Entry, state: SourceState ): void {
	entry.state = state;
	announce( entry.sources );
}

/**
 * Listen for any change to a provider's sources.
 *
 * @param sources  The provider's sources.
 * @param listener Told after each.
 * @return Stops it.
 */
export function subscribe(
	sources: Sources,
	listener: () => void
): () => void {
	sources.listeners.add( listener );
	return () => sources.listeners.delete( listener );
}
