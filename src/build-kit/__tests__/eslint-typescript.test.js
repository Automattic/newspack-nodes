/* @jest-environment node */
// Node env (not jsdom): ESLint reads the config from disk.

/**
 * The TypeScript override `scripts/eslint-typescript.cjs` adds to the repo's
 * ESLint config refuses each escape hatch a `.ts` or `.tsx` source could take
 * past the type checker: an explicit `any`, a non-null `!`, a `@ts-*`
 * suppression and the double cast through `unknown`. It also refuses a
 * nested `@param` naming no member of its destructured parameter.
 */

const path = require( 'node:path' );
const { ESLint } = require( 'eslint' );

const ROOT = path.resolve( __dirname, '../../..' );

/**
 * One function, clean under every rule, with its body swapped in and each
 * parameter documented.
 *
 * @param {string} param The parameters' declaration.
 * @param {string} body  The function body's one statement.
 * @param {string} lead  Lines above the docblock.
 * @return {string} The module source.
 */
function source( param, body, lead = '' ) {
	const names = param
		.split( ',' )
		.map( ( one ) => one.split( ':' )[ 0 ].trim() );
	const width = Math.max( ...names.map( ( name ) => name.length ) );
	const params = names
		.map( ( name ) => ` * @param ${ name.padEnd( width ) } A value.\n` )
		.join( '' );
	return `${ lead }/**
 * The length of a list.
 *
${ params } * @return Its length.
 */
export function size( ${ param } ): number {
	${ body }
}
`;
}

/** The one linter every case reads, its config and plugins loaded once. */
const eslint = new ESLint( { cwd: ROOT } );

/**
 * The rules a source breaks, linted as a file at the given path.
 *
 * @param {string} text     The source.
 * @param {string} filePath The path, relative to the repo root.
 * @return {Promise<string[]>} Each message's rule id, sorted.
 */
async function rulesBroken( text, filePath = 'src/lint-probe-3391.ts' ) {
	const [ result ] = await eslint.lintText( text, {
		filePath: path.join( ROOT, filePath ),
	} );
	return result.messages.map( ( m ) => m.ruleId ?? m.message ).sort();
}

describe( 'the TypeScript ESLint override', () => {
	// The first lint of each kind loads its parser and plugins.
	beforeAll( async () => {
		await rulesBroken( '' );
		await rulesBroken( '', 'src/__tests__/probe-3391.test.js' );
	}, 30000 );

	it( 'passes a clean .ts source', async () => {
		expect(
			await rulesBroken(
				source( 'list: string[]', 'return list.length;' )
			)
		).toEqual( [] );
	} );

	it( 'passes an unused argument named with a leading _', async () => {
		expect(
			await rulesBroken(
				source(
					'list: string[], _spare: number',
					'return list.length;'
				)
			)
		).toEqual( [] );
	} );

	it( 'refuses any other unused argument', async () => {
		expect(
			await rulesBroken(
				source( 'list: string[], spare: number', 'return list.length;' )
			)
		).toEqual( [ '@typescript-eslint/no-unused-vars' ] );
	} );

	it( 'passes a destructured parameter documented by its root alone', async () => {
		expect(
			await rulesBroken( `type Patch = { reach: number; spread: number };

/**
 * The area of a heron's patch.
 *
 * @param patch The patch.
 * @return Its area.
 */
export function area( { reach, spread }: Patch ): number {
	return reach * spread;
}
` )
		).toEqual( [] );
	} );

	it( 'passes a single cast', async () => {
		expect(
			await rulesBroken(
				source( 'list: unknown', 'return ( list as string[] ).length;' )
			)
		).toEqual( [] );
	} );

	it.each( [
		[
			'a non-null assertion',
			source( 'list: string[] | null', 'return list!.length;' ),
			'@typescript-eslint/no-non-null-assertion',
		],
		[
			'a cast through unknown',
			source(
				'list: number',
				'return ( list as unknown as string[] ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'a cast through never',
			source(
				'list: number',
				'return ( list as never as string[] ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'an angle-bracket cast through unknown',
			source(
				'list: number',
				'return ( < string[] >( < unknown >list ) ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'an angle-bracket cast through never',
			source(
				'list: number',
				'return ( < string[] >( < never >list ) ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'an explicit any',
			source( 'list: any', 'return list.length;' ),
			'@typescript-eslint/no-explicit-any',
		],
		[
			'a @ts-ignore',
			source( 'list: string[]', '// @ts-ignore\n\treturn list.length;' ),
			'@typescript-eslint/ban-ts-comment',
		],
		[
			'a @ts-expect-error',
			source(
				'list: string[]',
				'// @ts-expect-error -- a described suppression\n\treturn list.length;'
			),
			'@typescript-eslint/ban-ts-comment',
		],
		[
			'a @ts-nocheck',
			source(
				'list: string[]',
				'return list.length;',
				'// @ts-nocheck\n'
			),
			'@typescript-eslint/ban-ts-comment',
		],
	] )( 'refuses %s', async ( _what, text, rule ) => {
		expect( await rulesBroken( text ) ).toEqual( [ rule ] );
	} );

	it( 'reaches a .tsx source', async () => {
		expect(
			await rulesBroken(
				source( 'list: string[] | null', 'return list!.length;' ),
				'src/lint-probe-3391.tsx'
			)
		).toEqual( [ '@typescript-eslint/no-non-null-assertion' ] );
	} );

	it.each( [ 'js', 'jsx', 'ts', 'tsx' ] )(
		'holds a .test.%s file to the unit-test rules',
		async ( extension ) => {
			expect(
				await rulesBroken(
					"it.only( 'runs alone', () => {\n\texpect( 1 ).toBe( 1 );\n} );\n",
					`src/__tests__/probe-3391.test.${ extension }`
				)
			).toEqual( [ 'jest/no-focused-tests' ] );
		}
	);

	describe( 'the nested @param check', () => {
		const STALE = 'local/nested-param-names';

		const staleGauge = `/**
 * Draws a gauge.
 *
 * @param gauge        The gauge's settings.
 * @param gauge.radius How round it is.
 * @param gauge.hue    Its color.
 * @return The radius.
 */
export function draw( { radius }: { radius: number } ): number {
	return radius;
}
`;

		const renamedKey = ( member ) => {
			const nested = `knob.${ member }`;
			return `/**
 * Turns a knob.
 *
 * @param ${ 'knob'.padEnd( nested.length ) } The knob.
 * @param ${ nested } The key the caller passes.
 * @return The angle.
 */
export function turn( { tilt: angle }: { tilt: number } ): number {
	return angle;
}
`;
		};

		const deeper = `/**
 * Sizes a pane.
 *
 * @param pane             The pane.
 * @param pane.frame       Its frame.
 * @param pane.frame.width How wide.
 * @param pane.frame.depth How deep.
 * @return The width.
 */
export function size( {
	frame: { width },
}: {
	frame: { width: number };
} ): number {
	return width;
}
`;

		it.each( [
			[
				'a renamed key by its local name',
				renamedKey( 'angle' ),
				'src/lint-probe-3391.ts',
			],
			[
				'an arrow function assigned to a const',
				`/**
 * A level meter.
 *
 * @param props       The meter's props.
 * @param props.level The level drawn.
 * @param props.peak  The peak it once drew.
 * @return The meter.
 */
export const Meter = ( { level }: { level: number } ) => <i>{ level }</i>;
`,
				'src/lint-probe-3391.tsx',
			],
			[
				'a class method',
				`/** A dial. */
export class Dial {
	/**
	 * Turns the dial.
	 *
	 * @param args       What to turn by.
	 * @param args.notch The notch to land on.
	 * @param args.click The sound it made.
	 * @return The notch.
	 */
	turn( { notch }: { notch: number } ): number {
		return notch;
	}
}
`,
				'src/lint-probe-3391.ts',
			],
			[
				'a second root matched by position, its default unwrapped',
				`/**
 * Spans a label.
 *
 * @param label        The label, a plain string.
 * @param bounds       Where it sits.
 * @param bounds.spine The spine it once had.
 * @return The span.
 */
export function span(
	label: string,
	{ reach }: { reach: number } = { reach: 2 }
): number {
	return label.length + reach;
}
`,
				'src/lint-probe-3391.ts',
			],
			[
				'a function owned by an object property',
				`export const api = {
	/**
	 * Shifts a gear.
	 *
	 * @param shift      The shift.
	 * @param shift.cog  The cog it moved.
	 * @param shift.gear The gear it lands in.
	 * @return The gear.
	 */
	run: ( { gear }: { gear: number } ): number => gear,
};
`,
				'src/lint-probe-3391.ts',
			],
			[
				'an arrow a call wraps, by the const that holds it',
				`/**
 * A heron's perch.
 *
 * @param props        The perch.
 * @param props.branch Gone from the pattern.
 * @return Its height.
 */
export const perch = memo( ( { height }: { height: number } ) => height );

/**
 * The function as given.
 *
 * @param fn The function.
 * @return It.
 */
function memo< T >( fn: T ): T {
	return fn;
}
`,
				'src/lint-probe-3391.ts',
			],
			[
				'a second tag on one docblock line',
				`/** @param dive A dive. @param dive.splash Gone from the pattern. */
export function plunge( { depth }: { depth: number } ): number {
	return depth;
}
`,
				'src/lint-probe-3391.ts',
			],
		] )( 'refuses %s', async ( _what, text, filePath ) => {
			expect( await rulesBroken( text, filePath ) ).toEqual( [ STALE ] );
		} );

		it.each( [
			[
				'an arrow a call invokes, against the const above it',
				`/**
 * A fantail's flit.
 *
 * @param flit       The flit.
 * @param flit.twist Not a member of the arrow's pattern.
 */
export const fantail = ( ( { span }: { span: number } ) => span )( {
	span: 4,
} );
`,
			],
			[
				'a key spelled past ASCII',
				`/**
 * A café's queue.
 *
 * @param o      The queue.
 * @param o.café Its café.
 * @return Its length.
 */
export function queue( { café }: { café: number } ): number {
	return café;
}
`,
			],
			[
				'declared names, optional ones included',
				`/**
 * Tilts a frame.
 *
 * @param [frame]        The frame's settings.
 * @param frame.tilt     How far it leans.
 * @param [frame.skew=3] How far it shears.
 * @return The tilt.
 */
export function lean( {
	tilt,
	skew = 3,
}: {
	tilt: number;
	skew?: number;
} ): number {
	return tilt + skew;
}
`,
			],
			[ 'a renamed key by the key it names', renamedKey( 'tilt' ) ],
			[
				'any name a rest element collects',
				`/**
 * Shades a lamp.
 *
 * @param lamp       The lamp.
 * @param lamp.shade Its shade.
 * @param lamp.glow  Collected by the rest element.
 * @return The shade.
 */
export function shade( {
	shade: s,
	...others
}: Record< string, number > ): number {
	return s + Object.keys( others ).length;
}
`,
			],
			[
				'a parameter that is not destructured',
				`/**
 * Reads a dial.
 *
 * @param dial       The dial, not destructured.
 * @param dial.ghost A member this rule does not check.
 * @return The dial's notch.
 */
export function read( dial: { notch: number } ): number {
	return dial.notch;
}
`,
			],
		] )( 'passes %s', async ( _what, text ) => {
			expect( await rulesBroken( text ) ).toEqual( [] );
		} );

		it( 'reports the stale @param line and names it', async () => {
			const lint = async ( text ) => {
				const [ result ] = await eslint.lintText( text, {
					filePath: path.join( ROOT, 'src/lint-probe-3391.ts' ),
				} );
				return result.messages.map(
					( m ) => `${ m.line }: ${ m.message }`
				);
			};
			expect( await lint( staleGauge ) ).toEqual( [
				'6: @param gauge.hue names no member of its destructured parameter',
			] );
			expect( await lint( deeper ) ).toEqual( [
				'7: @param pane.frame.depth names no member of its destructured parameter',
			] );
		} );

		it( 'leaves a .js file to check-param-names', async () => {
			expect(
				await rulesBroken(
					`/**
 * Draws a gauge.
 *
 * @param {Object} gauge        The gauge's settings.
 * @param {number} gauge.radius How round it is.
 * @param {string} gauge.hue    Its color.
 * @return {number} The radius.
 */
export function draw( { radius } ) {
	return radius;
}
`,
					'src/lint-probe-3391.js'
				)
			).toEqual( [ 'jsdoc/check-param-names' ] );
		} );
	} );
} );
