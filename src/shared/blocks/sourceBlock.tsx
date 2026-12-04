/**
 * The one shape every substrate block that reads a source takes: its View
 * reads the source its `source` attribute names, with the page state that
 * source declares as its params, and shows it through the block's own
 * `Render` once the source answers, a null answer included, the read error
 * or a loading line before.
 * Its Controls pick the source by its label, the fields by theirs and the
 * block's own settings by their declared schemas, in the block inspector,
 * writing the fields' keys. A stream renders at once, because its rows
 * arrive in its view node rather than its model. A block with no source
 * asks for one.
 *
 * A source declares its `params` as page-state keys and its `fields` as
 * `{ key: { label, kind, format?, formatFor? } }`, so a block names no
 * consumer, labels each field as the source does, and shows only the fields
 * of its own kind.
 */

import {
	FormTokenField,
	SelectControl,
	TextControl,
	ToggleControl,
} from '@wordpress/components';
import { useMemo } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { AxisFormatter } from '../utils/axis-ticks';
import { isRecord, isStringList } from '../../runtime/message';
import { usePageState } from '../composition/page/pageState';
import type {
	AttributeSchema,
	BlockAttributes,
	CompositionBlockView,
	ControlsProps,
	ViewProps,
} from '../composition/CompositionView';
import { declaredSources, sourceDeclaration, useSource } from '../sources';
import type { FieldKind, SourceDeclaration } from '../sources/registry';
import type { StreamControls } from '../sources/useSource';
import Skeleton from '../components/Skeleton';
import Unread from '../components/Unread';

/**
 * A source's model as a block reads it: its values by key, a `rows` source's
 * row list, or none yet.
 */
type Model = Readonly< Record< string, unknown > > | readonly unknown[] | null;

/**
 * @param value What a source answered.
 * @return Whether it is a model a block reads.
 */
function isModel( value: unknown ): value is Model {
	return null === value || isRecord( value );
}

/**
 * @param model A model.
 * @return Whether it is a `rows` source's row list.
 */
function isRows( model: Model ): model is readonly unknown[] {
	return Array.isArray( model );
}

/**
 * A field's formatter: a chart field's prints axis ticks, any other field's
 * may draw an element.
 */
type FieldFormat< K extends FieldKind > = K extends 'series' | 'line'
	? AxisFormatter
	: ( value: unknown ) => ReactNode;

/**
 * One field a block shows, as its source declares it; `K`, the kind of
 * block showing it, picks its formatter.
 */
export interface BlockField< K extends FieldKind = FieldKind > {
	/** The model's key. */
	key: string;
	/** The declared label. */
	label: string;
	/** The declared kind. */
	kind: FieldKind;
	/** The declared formatter. */
	format?: FieldFormat< K >;
	/** A chart field's axis formatter for a peak. */
	formatFor?: ( peak: number ) => AxisFormatter;
	/** A chart field's axis title. */
	axis?: string;
	/** Derives the field from the model. */
	value?: ( model: Model ) => unknown;
	/** Names a tile's `nodes-card--<modifier>`. */
	modifier?: ( value: unknown ) => string;
	/** A figure's dashicon slug, before its label. */
	icon?: string;
	/** A figure's muted line, beneath its label. */
	description?: string;
	/** False leaves the figure out. */
	shown?: ( value: unknown ) => boolean;
	/** A log column's whole cell. */
	cell?: ( row: unknown ) => ReactNode;
	/** A log column's grid track. */
	width?: string;
	/** A log column's header hover text. */
	tooltip?: string;
}

/** How a block built by `sourceBlock()` reads its attributes. */
interface BlockShape< K extends FieldKind > {
	/** The kind of field it shows. */
	kind: K;
	/** The attribute naming its fields: a list, or one name. */
	list: string;
	/** Its other attributes the inspector edits. */
	settings?: string[];
}

/** What a source block's `Render` is handed. */
export interface BlockRenderProps< K extends FieldKind = FieldKind > {
	/** The block's attributes. */
	attributes: BlockAttributes;
	/** The source's model. */
	model: Model;
	/** The fields it names, as the source declares them. */
	fields: BlockField< K >[];
	/** A stream's view and controls. */
	stream?: StreamControls;
}

/** The words each setting a block's inspector edits is labelled with. */
const SETTING_LABELS: Partial< Record< string, string > > = {
	title: __( 'Title', 'newspack-nodes' ),
	description: __( 'Description', 'newspack-nodes' ),
	columns: __( 'Tiles per row', 'newspack-nodes' ),
	perPage: __( 'Rows per page', 'newspack-nodes' ),
	stacked: __( 'Stack the series', 'newspack-nodes' ),
	toolbar: __( 'Toolbar', 'newspack-nodes' ),
};

/** The words each choice of a setting with a fixed set of values reads as. */
const SETTING_CHOICES: Partial<
	Record< string, Partial< Record< string, string > > >
> = {
	toolbar: {
		inline: __( 'In the block', 'newspack-nodes' ),
		header: __( 'In the page header', 'newspack-nodes' ),
	},
};

/** What every control in a block's inspector takes. */
const CONTROL = {
	__next40pxDefaultSize: true,
	__nextHasNoMarginBottom: true,
};

/**
 * The fields a block names, as a list whether its attribute holds a list or
 * one name.
 *
 * @param named The attribute's value.
 * @return The names.
 */
const namesOf = ( named: string | string[] ): string[] => {
	if ( Array.isArray( named ) ) {
		return named;
	}
	return named ? [ named ] : [];
};

/**
 * The source a block reads and the fields it names, from its attributes.
 *
 * @param  attributes The block's attributes.
 * @param  list       The attribute naming its fields.
 * @return The source, '' for none, and the field names, none when the
 *         block declares no `list` attribute.
 * @throws {TypeError} When `source` is not text, or `list` is present and
 *                     holds something other than field names.
 */
function sourceOf(
	attributes: BlockAttributes,
	list: string
): { source: string; names: string[] } {
	const { source } = attributes;
	const named = attributes[ list ];
	if ( 'string' === typeof source && undefined === named ) {
		return { source, names: [] };
	}
	if (
		'string' !== typeof source ||
		! ( 'string' === typeof named || isStringList( named ) )
	) {
		throw new TypeError( `sourceBlock: source or ${ list } missing` );
	}
	return { source, names: namesOf( named ) };
}

/**
 * A setting's value, of the type its schema declares, or none.
 *
 * @param  attributes The block's attributes.
 * @param  name       The setting.
 * @param  type       The type its schema declares.
 * @return Its value.
 * @throws {TypeError} When it holds another type.
 */
function settingOf(
	attributes: BlockAttributes,
	name: string,
	type: 'boolean'
): boolean | undefined;
function settingOf(
	attributes: BlockAttributes,
	name: string,
	type: 'string'
): string | undefined;
function settingOf(
	attributes: BlockAttributes,
	name: string,
	type: 'number'
): number | undefined;
function settingOf(
	attributes: BlockAttributes,
	name: string,
	type: 'boolean' | 'string' | 'number'
): boolean | string | number | undefined {
	const value = attributes[ name ];
	if ( undefined === value ) {
		return undefined;
	}
	if (
		type === typeof value &&
		( 'boolean' === typeof value ||
			'string' === typeof value ||
			'number' === typeof value )
	) {
		return value;
	}
	throw new TypeError( `sourceBlock: ${ name } missing` );
}

/**
 * The fields a block names, in its order, each as the source declares it;
 * every declared field of the block's kind, in declared order, when it names
 * none. Given a model, a field whose `shown` answers false for its value
 * there is left out.
 *
 * @param  source The source.
 * @param  names  The fields named.
 * @param  kind   The kind the block shows.
 * @param  model  The model the fields are shown for.
 * @return The fields; at least one unless a model is given.
 * @throws {Error} Naming a field the source does not declare, one of another
 *                 kind, or a source with no field to show.
 */
export function namedFields< K extends FieldKind >(
	source: string,
	names: string[],
	kind: K,
	model: Model = null
): BlockField< K >[] {
	const decl = sourceDeclaration( source );
	const fields = decl.fields ?? {};
	const keys = names.length
		? names
		: fieldsOfKind( decl, kind ).map( ( [ key ] ) => key );
	const named = keys.map( ( key ) => {
		if ( ! Object.hasOwn( fields, key ) ) {
			throw new Error( `${ source } declares no field '${ key }'` );
		}
		if ( kind !== fields[ key ].kind ) {
			throw new Error(
				`${ source } field '${ key }' is a ${ fields[ key ].kind }, not a ${ kind }`
			);
		}
		return { key, ...fields[ key ] };
	} );
	if ( 0 === named.length ) {
		throw new Error( `${ source } declares no field to show` );
	}
	return null === model
		? named
		: named.filter( ( field ) => isShown( field, model ) );
}

/**
 * Whether a field shows for a model: unless its `shown` answers false for
 * its value there.
 *
 * @param field The field.
 * @param model The model.
 * @return Whether it shows.
 */
const isShown = ( field: BlockField, model: Model ): boolean =>
	! field.shown || field.shown( fieldValue( field, model ) );

/**
 * Each model's derived values, by the function deriving them, so a field is
 * derived once a model however many blocks show it, and two declarations
 * sharing a key never share a value.
 */
const derived = new WeakMap< object, Map< Function, unknown > >();

/**
 * A field's value in a model: what its `value( model )` derives, once per
 * model, or the model's own key; nothing for no model.
 *
 * @param field The field.
 * @param model The source's model.
 * @return The value.
 */
export function fieldValue( field: BlockField, model: Model ) {
	if ( ! model ) {
		return undefined;
	}
	if ( ! field.value ) {
		return isRows( model ) ? undefined : model[ field.key ];
	}
	let values = derived.get( model );
	if ( ! values ) {
		values = new Map();
		derived.set( model, values );
	}
	if ( ! values.has( field.value ) ) {
		values.set( field.value, field.value( model ) );
	}
	return values.get( field.value );
}

/**
 * A value as its field shows it.
 *
 * @param field The field.
 * @param value The value.
 * @return What the block shows.
 */
export const display = (
	field: BlockField< 'value' | 'rows' >,
	value: unknown
) => ( field.format ? field.format( value ) : String( value ?? '' ) );

/**
 * The params a source is read with: each page-state key it declares, by its
 * value now. The keys are fixed for a source, and a block remounts when its
 * source changes, so the hooks run in one order for the block's life.
 *
 * @param keys The page-state keys.
 * @return Key => value.
 */
function usePageParams( keys: string[] ): Record< string, unknown > {
	const params: Record< string, unknown > = {};
	for ( const key of keys ) {
		// eslint-disable-next-line react-hooks/rules-of-hooks -- keys fixed per mount
		params[ key ] = usePageState( key )[ 0 ];
	}
	return params;
}

/**
 * A number a box holds, held to its schema's bounds, or null for a box
 * holding none.
 *
 * @param typed  What the box holds.
 * @param schema The attribute's schema.
 * @return The number.
 */
function boundedNumber(
	typed: string,
	schema: AttributeSchema
): number | null {
	const number = Number.parseInt( typed, 10 );
	if ( Number.isNaN( number ) ) {
		return null;
	}
	return Math.min(
		schema.maximum ?? Infinity,
		Math.max( schema.minimum ?? -Infinity, number )
	);
}

/**
 * A control for each setting named, by the type its declared schema names:
 * a toggle for a boolean, a select of its choices for an enum, a number box
 * held to its bounds for an integer, a text box otherwise.
 *
 * @param props The settings named, the block's attributes and their schemas.
 * @return The controls.
 */
export function SettingControls( {
	names,
	attributes,
	setAttributes,
	schema,
}: Required< ControlsProps > & {
	names: string[];
} ): ReactElement[] {
	return names.map( ( name ) => {
		const declared = schema[ name ];
		const label = SETTING_LABELS[ name ];
		if ( 'boolean' === declared.type ) {
			return (
				<ToggleControl
					key={ name }
					__nextHasNoMarginBottom
					label={ label }
					checked={ settingOf( attributes, name, 'boolean' ) }
					onChange={ ( next ) => setAttributes( { [ name ]: next } ) }
				/>
			);
		}
		if ( declared.enum ) {
			return (
				<SelectControl
					key={ name }
					{ ...CONTROL }
					label={ label }
					value={ settingOf( attributes, name, 'string' ) }
					options={ declared.enum.map( ( value ) => ( {
						label: SETTING_CHOICES[ name ]?.[ value ] ?? value,
						value,
					} ) ) }
					onChange={ ( next ) => setAttributes( { [ name ]: next } ) }
				/>
			);
		}
		if ( 'integer' === declared.type ) {
			return (
				<TextControl
					key={ name }
					{ ...CONTROL }
					type="number"
					label={ label }
					value={ settingOf( attributes, name, 'number' ) ?? '' }
					min={ declared.minimum }
					max={ declared.maximum }
					onChange={ ( typed ) => {
						const next = boundedNumber( typed, declared );
						if ( null !== next ) {
							setAttributes( { [ name ]: next } );
						}
					} }
				/>
			);
		}
		return (
			<TextControl
				key={ name }
				{ ...CONTROL }
				label={ label }
				value={ settingOf( attributes, name, 'string' ) ?? '' }
				onChange={ ( next ) => setAttributes( { [ name ]: next } ) }
			/>
		);
	} );
}

/**
 * The fields of one kind a declaration holds, by key.
 *
 * @param decl A source's declaration.
 * @param kind The kind.
 * @return `[ key, field ]` pairs.
 */
const fieldsOfKind = ( decl: SourceDeclaration, kind: string ) =>
	Object.entries( decl.fields ?? {} ).filter(
		( [ , field ] ) => kind === field.kind
	);

/**
 * Build a block's View and inspector Controls over the source its
 * attributes name.
 *
 * @param Render Shows the model.
 * @param shape  How the block reads its attributes.
 * @return The View and Controls.
 */
export function sourceBlock< K extends FieldKind >(
	Render: ComponentType< BlockRenderProps< K > >,
	{ kind, list, settings = [] }: BlockShape< K >
): CompositionBlockView {
	/**
	 * @param props The block's attributes.
	 * @return The block.
	 */
	function Read( { attributes }: Pick< ViewProps, 'attributes' > ) {
		const { source, names } = sourceOf( attributes, list );
		const { params = [] } = sourceDeclaration( source );
		const answer = useSource( source, usePageParams( params ) );
		const { error, loading, stream } = answer;
		if ( ! isModel( answer.model ) ) {
			throw new TypeError( `sourceBlock: ${ source } model missing` );
		}
		const { model } = answer;
		const fields = useMemo(
			() => namedFields( source, names, kind, model ),
			// eslint-disable-next-line react-hooks/exhaustive-deps -- the joined names key the list
			[ source, names.join( ',' ), kind, model ]
		);
		if ( error ) {
			return <Unread error={ error } />;
		}
		if ( loading && null === model && ! stream ) {
			return <Skeleton shape="line" count={ 1 } />;
		}
		return (
			<Render
				attributes={ attributes }
				model={ model }
				fields={ fields }
				stream={ stream }
			/>
		);
	}

	/**
	 * @param props The block's attributes.
	 * @return The block, read afresh for a new source.
	 */
	function View( { attributes }: ViewProps ): ReactElement {
		const { source } = sourceOf( attributes, list );
		if ( ! source ) {
			return (
				<p className="newspack-nodes-empty-state">
					{ __(
						'Choose a source in the block settings.',
						'newspack-nodes'
					) }
				</p>
			);
		}
		return <Read key={ source } attributes={ attributes } />;
	}

	/**
	 * @param props The block's attributes and their schemas.
	 * @return The controls.
	 */
	function Controls( {
		attributes,
		setAttributes,
		schema,
	}: ControlsProps ): ReactElement {
		const sources = declaredSources().filter(
			( [ , decl ] ) => fieldsOfKind( decl, kind ).length
		);
		const { source: picked, names } = sourceOf( attributes, list );
		const decl = new Map( sources ).get( picked );
		const offered = decl ? fieldsOfKind( decl, kind ) : [];
		const labels = Object.fromEntries(
			offered.map( ( [ key, field ] ) => [ key, field.label ] )
		);
		const keys = Object.fromEntries(
			offered.map( ( [ key, field ] ) => [ field.label, key ] )
		);
		const many = Array.isArray( attributes[ list ] );
		return (
			<>
				<SelectControl
					{ ...CONTROL }
					label={ __( 'Source', 'newspack-nodes' ) }
					value={ picked }
					options={ [
						{
							label: __( 'Choose a source', 'newspack-nodes' ),
							value: '',
						},
						...sources.map( ( [ name, source ] ) => ( {
							label: source.label ?? name,
							value: name,
						} ) ),
					] }
					onChange={ ( source ) =>
						setAttributes( { source, [ list ]: many ? [] : '' } )
					}
				/>
				{ decl && many && (
					<FormTokenField
						{ ...CONTROL }
						label={ __( 'Fields', 'newspack-nodes' ) }
						value={ names.map( ( key ) => labels[ key ] ?? key ) }
						suggestions={ Object.keys( keys ) }
						__experimentalExpandOnFocus
						__experimentalValidateInput={ ( label ) =>
							Object.hasOwn( keys, label )
						}
						onChange={ ( tokens ) =>
							setAttributes( {
								[ list ]: tokens.map( ( token ) => {
									const label =
										'string' === typeof token
											? token
											: token.value;
									return keys[ label ] ?? label;
								} ),
							} )
						}
					/>
				) }
				{ decl && ! many && (
					<SelectControl
						{ ...CONTROL }
						label={ __( 'Field', 'newspack-nodes' ) }
						value={ names[ 0 ] ?? '' }
						options={ [
							{
								label: sprintf(
									// translators: %s: the first field's label.
									__( 'The first: %s', 'newspack-nodes' ),
									offered[ 0 ]?.[ 1 ].label ?? ''
								),
								value: '',
							},
							...offered.map( ( [ key, field ] ) => ( {
								label: field.label,
								value: key,
							} ) ),
						] }
						onChange={ ( field ) =>
							setAttributes( { [ list ]: field } )
						}
					/>
				) }
				<SettingControls
					names={ settings }
					attributes={ attributes }
					setAttributes={ setAttributes }
					schema={ schema }
				/>
			</>
		);
	}

	return { View, Controls };
}
