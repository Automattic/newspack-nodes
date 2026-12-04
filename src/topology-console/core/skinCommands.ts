/**
 * Helpers for the `set_skin` and `list_skins` REPL builtins: name-to-slug
 * resolution and list formatting against the shared THEMES registry, plus the
 * `shell.host` callback pair that the topology console and the debug overlay
 * each hand their Shell.
 *
 * The Shell acts on both builtins locally and mints no Message, so neither ever
 * reaches an interpreter command table and `help`, which lists that table, never
 * names them. The same locality is why the host side is a pair of plain
 * callbacks rather than a node: the stylesheet and the `localStorage` key
 * behind it belong to the browser host, and the Shell forwards the raw name
 * the user typed and nothing else.
 */

import type { THEMES } from '@newspack-nodes/shared/theme';

/** One entry of the THEMES registry. */
type Skin = ( typeof THEMES )[ number ];

/**
 * Resolve a user-typed skin name to a registered slug, case-insensitively.
 *
 * Four passes run in order: exact slug, exact label, label prefix, slug
 * prefix. The exact passes come first so `set_skin Newspack` lands on the
 * `newspack` slug rather than on the `newspack-brand` prefix match. The prefix
 * passes exist so the spaced label form the user reaches for ("CRT Phosphor")
 * resolves without spelling out "CRT Phosphor Terminal".
 *
 * @param    name  Raw name typed after `set_skin`.
 * @param    skins The THEMES registry.
 * @return The matched slug, or null when nothing matches.
 * @testonly Exported for its own unit tests; makeSkinHost is the caller.
 */
export function resolveSkin( name: string, skins: Skin[] ): string | null {
	const q = String( name || '' )
		.trim()
		.toLowerCase();
	if ( '' === q ) {
		return null;
	}
	const match =
		skins.find( ( s ) => s.slug.toLowerCase() === q ) ||
		skins.find( ( s ) => s.label.toLowerCase() === q ) ||
		skins.find( ( s ) => s.label.toLowerCase().startsWith( q ) ) ||
		skins.find( ( s ) => s.slug.toLowerCase().startsWith( q ) );
	return match ? match.slug : null;
}

/**
 * Format the skin registry for the `list_skins` transcript: one `slug — Label`
 * line per skin, the active slug marked with a leading `*` and every other
 * line indented by the same two columns, so the slugs stay aligned.
 *
 * @param    skins       The THEMES registry.
 * @param    currentSkin The active skin slug.
 * @return One transcript line per skin, in registry order.
 * @testonly Exported for its own unit tests; makeSkinHost is the caller.
 */
export function formatSkinList( skins: Skin[], currentSkin: string ) {
	return skins.map(
		( s ) =>
			`${ s.slug === currentSkin ? '* ' : '  ' }${ s.slug } — ${
				s.label
			}`
	);
}

/**
 * Build the `shell.host` skin pair both REPLs hand their Shell. `setSkin`
 * applies the resolved slug and echoes that skin's label; an unmatched name is
 * refused and the live skin is left alone. `listSkins` prints one registry
 * line per skin.
 *
 * Resolution and the reply lines live here rather than in the Shell because
 * the host owns the stylesheet and its storage, and knows the registry the
 * name has to resolve against.
 *
 * @param args The registry and the host's skin and print callbacks.
 * @return The host pair.
 */
export function makeSkinHost( {
	skins,
	currentSkin,
	applySkin,
	print,
}: {
	/** The THEMES registry. */
	skins: Skin[];
	/** Returns the active slug. */
	currentSkin: () => string;
	/** Applies a resolved slug. */
	applySkin: ( slug: string ) => void;
	/** Emits one line of REPL output. */
	print: ( text: string ) => void;
} ) {
	return {
		setSkin: ( name: string ) => {
			const slug = resolveSkin( name, skins );
			if ( null === slug ) {
				print(
					`set_skin: unknown skin '${ name }' (try list_skins)\n`
				);
				return;
			}
			applySkin( slug );
			const label = skins.find( ( s ) => s.slug === slug )?.label ?? slug;
			print( `skin: ${ label }\n` );
		},
		listSkins: () =>
			formatSkinList( skins, currentSkin() ).forEach( ( line ) =>
				print( `${ line }\n` )
			),
	};
}
