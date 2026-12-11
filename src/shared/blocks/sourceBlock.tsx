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
import type { ComponentType, ReactElement } from 'react';
import { usePageStateValue } from '../composition/page/pageState';
import type {
	AttributeSchema,
	BlockAttributes,
	StoredBlockView,
	ControlsProps,
	ViewProps,
} from '../composition/CompositionView';
import { declaredSources, sourceDeclaration, useSource } from '../sources';
import { paramKeys } from '../sources/registry';
import type {
	DeclaredSource,
	FieldKind,
	SourceField,
} from '../sources/registry';
import type { StreamControls } from '../sources/useSource';
import Skeleton from '../components/Skeleton';
import Unread from '../components/Unread';
import { arrayOf, isRecord, isString } from '../../runtime/guards';
import type { Guard } from '../../runtime/guards';

/**
 * A source's model as a block reads it: its values by key, a `rows` source's
 * row list, or none yet.
 */
type Model = Readonly< Record< string, unknown > > | readonly unknown[] | null;

/**
 * @param value What a source answered.
 * @return Whether it is a model a block reads.
 */
const isModel = ( value: unknown ): value is NonNullable< Model > =>
	isRecord( value );

/**
 * @param model A model.
 * @return Whether it is a `rows` source's row list.
 */
function isRows( model: Model ): model is readonly unknown[] {
	return Array.isArray( model );
}

/**
 * One field a block shows, as its source declares it; `K`, the kind of
 * block showing it, picks its parts.
 */
export type BlockField< K extends FieldKind = FieldKind > = {
	/** The model's key. */
	key: string;
} & Extract< SourceField, { kind: K } >;

/**
 * @param field A declared field.
 * @param kind  A kind.
 * @return Whether the field is of that kind.
 */
const isOfKind = < K extends FieldKind >(
	field: SourceField,
	kind: K
): field is Extract< SourceField, { kind: K } > => kind === field.kind;

/** The attributes every source block reads: the source it names. */
type SourceAttributes = BlockAttributes & { source: string };

/** How a block built by `sourceBlock()` reads its attributes `A`. */
interface BlockShape< K extends FieldKind, A extends SourceAttributes > {
	/** The kind of field it shows. */
	kind: K;
	/** The attribute naming its fields: a list, or one name. */
	list: string;
	/** Its other attributes the inspector edits. */
	settings?: string[];
	/** Whether attributes are the ones it reads. */
	attributes: Guard< A >;
}

/** What a source block's `Render` is handed. */
export interface BlockRenderProps<
	K extends FieldKind = FieldKind,
	A extends SourceAttributes = SourceAttributes,
> {
	/** The block's attributes, as its guard reads them. */
	attributes: A;
	/** The source's model. */
	model: Model;
	/** The fields it names, as the source declares them. */
	fields: BlockField< K >[];
	/** A stream's view and controls. */
	stream?: StreamControls;
}

/** Setting => the words its control is labelled with. */
type SettingLabels = Partial< Record< string, string > >;

/** Setting => each of its fixed values => the words that value reads as. */
type SettingChoices = Partial<
	Record< string, Partial< Record< string, string > > >
>;

/** The words each setting a source block's inspector edits is labelled with. */
const SETTING_LABELS: SettingLabels = {
	title: __( 'Title', 'newspack-nodes' ),
	columns: __( 'Tiles per row', 'newspack-nodes' ),
	perPage: __( 'Rows per page', 'newspack-nodes' ),
	stacked: __( 'Stack the series', 'newspack-nodes' ),
	toolbar: __( 'Toolbar', 'newspack-nodes' ),
};

/** The words each choice of a setting with a fixed set of values reads as. */
const SETTING_CHOICES: SettingChoices = {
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

/** Whether a block's list attribute names its fields as a list. */
const isNames = arrayOf( isString );

/**
 * The fields a block names, from its list attribute: a list, one name, or
 * none for a block without the attribute or naming nothing.
 *
 * @param  attributes The block's attributes.
 * @param  list       The attribute naming its fields.
 * @return The names.
 * @throws {TypeError} When `list` holds something other than field names.
 */
function namesOf( attributes: BlockAttributes, list: string ): string[] {
	const named = attributes[ list ];
	if ( isNames( named ) ) {
		return named;
	}
	if ( 'string' !== typeof named && undefined !== named ) {
		throw new TypeError( `sourceBlock: ${ list } missing` );
	}
	return named ? [ named ] : [];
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
		const field = fields[ key ];
		if ( ! isOfKind( field, kind ) ) {
			throw new Error(
				`${ source } field '${ key }' is a ${ field.kind }, not a ${ kind }`
			);
		}
		return { key, ...field };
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
	'value' !== field.kind ||
	( field.shown?.( fieldValue( field, model ) ) ?? true );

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
export function fieldValue( field: BlockField, model: Model ): unknown {
	if ( ! model ) {
		return undefined;
	}
	if ( ! field.value ) {
		return isRows( model ) ? undefined : model[ field.key ];
	}
	let made = derived.get( model );
	if ( ! made ) {
		made = new Map();
		derived.set( model, made );
	}
	if ( ! made.has( field.value ) ) {
		made.set( field.value, field.value( model ) );
	}
	return made.get( field.value );
}

/**
 * A value as its field shows it: what its `format` makes of it, else its
 * text.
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
		params[ key ] = usePageStateValue( key );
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
 * @param props The settings named, their words, the block's attributes and
 *              their schemas.
 * @return The controls.
 */
function SettingControls( {
	names,
	labels,
	choices,
	attributes,
	setAttributes,
	schema,
}: Required< ControlsProps > & {
	names: string[];
	labels: SettingLabels;
	choices: SettingChoices;
} ): ReactElement[] {
	return names.map( ( name ) => {
		const declared = schema[ name ];
		const label = labels[ name ];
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
						label: choices[ name ]?.[ value ] ?? value,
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
 * A block's inspector Controls: a control for each setting `labels` names,
 * in its words, each fixed value in the words `choices` gives it.
 *
 * @param labels  Setting => the words its control is labelled with.
 * @param choices Setting => each of its fixed values => the words it reads as.
 * @return The Controls.
 */
export const settingControls =
	( labels: Record< string, string >, choices: SettingChoices = {} ) =>
	( props: ControlsProps ): ReactElement => (
		<>
			<SettingControls
				names={ Object.keys( labels ) }
				labels={ labels }
				choices={ choices }
				{ ...props }
			/>
		</>
	);

/**
 * The fields of one kind a declaration holds, by key.
 *
 * @param decl A source's declaration.
 * @param kind The kind.
 * @return `[ key, field ]` pairs.
 */
const fieldsOfKind = ( decl: DeclaredSource, kind: string ) =>
	Object.entries( decl.fields ?? {} ).filter(
		( [ , field ] ) => kind === field.kind
	);

/**
 * Build a block's View and inspector Controls over the source its
 * attributes name.
 *
 * @param Render Shows the model.
 * @param shape  How the block reads its attributes.
 * @return The View, held to the guard here, and the Controls, which edit
 *   attributes by their declared schemas, as a views map keeps them.
 */
export function sourceBlock< K extends FieldKind, A extends SourceAttributes >(
	Render: ComponentType< BlockRenderProps< K, A > >,
	{ kind, list, settings = [], attributes: guard }: BlockShape< K, A >
): StoredBlockView {
	/**
	 * @param props The block's attributes.
	 * @return The block.
	 */
	function Read( { attributes }: Pick< ViewProps< A >, 'attributes' > ) {
		const { source } = attributes;
		const names = namesOf( attributes, list );
		const keys = paramKeys( sourceDeclaration( source ) );
		const { model, error, loading, stream } = useSource(
			source,
			usePageParams( keys ),
			isModel
		);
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
	function View( { attributes }: ViewProps< A > ): ReactElement {
		const { source } = attributes;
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
		const picked =
			'string' === typeof attributes.source ? attributes.source : '';
		const names = namesOf( attributes, list );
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
					labels={ SETTING_LABELS }
					choices={ SETTING_CHOICES }
					attributes={ attributes }
					setAttributes={ setAttributes }
					schema={ schema }
				/>
			</>
		);
	}

	return { attributes: guard, View, Controls };
}
