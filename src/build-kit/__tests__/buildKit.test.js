/* @jest-environment node */
// Node env (not jsdom): esbuild won't run under jsdom; tests pure exports.

describe( 'build-kit pure exports', () => {
	let kit;

	beforeAll( async () => {
		kit = await import( '../index.mjs' );
	} );

	test( 'WP_EXTERNALS maps @wordpress/element to the wp-element handle', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/element' ] ).toEqual( {
			global: 'window.wp.element',
			handle: 'wp-element',
		} );
	} );

	test( 'WP_EXTERNALS maps react/jsx-runtime to the jsx-runtime global', () => {
		expect( kit.WP_EXTERNALS[ 'react/jsx-runtime' ] ).toEqual( {
			global: 'window.ReactJSXRuntime',
			handle: 'react-jsx-runtime',
		} );
	} );

	test( 'WP_EXTERNALS maps @wordpress/blocks to the wp-blocks handle', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/blocks' ] ).toEqual( {
			global: 'window.wp.blocks',
			handle: 'wp-blocks',
		} );
	} );

	test( 'WP_EXTERNALS maps @wordpress/block-library to the wp-block-library handle', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/block-library' ] ).toEqual( {
			global: 'window.wp.blockLibrary',
			handle: 'wp-block-library',
		} );
	} );

	test( 'WP_EXTERNALS maps @wordpress/a11y to the wp-a11y handle', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/a11y' ] ).toEqual( {
			global: 'window.wp.a11y',
			handle: 'wp-a11y',
		} );
	} );

	test( 'WP_EXTERNALS maps @wordpress/block-editor to the wp-block-editor handle', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/block-editor' ] ).toEqual( {
			global: 'window.wp.blockEditor',
			handle: 'wp-block-editor',
		} );
	} );

	test.each( [
		[ '@wordpress/compose', 'window.wp.compose', 'wp-compose' ],
		[ '@wordpress/date', 'window.wp.date', 'wp-date' ],
		[ '@wordpress/deprecated', 'window.wp.deprecated', 'wp-deprecated' ],
		[ '@wordpress/keycodes', 'window.wp.keycodes', 'wp-keycodes' ],
		[ '@wordpress/primitives', 'window.wp.primitives', 'wp-primitives' ],
		[
			'@wordpress/private-apis',
			'window.wp.privateApis',
			'wp-private-apis',
		],
		[ '@wordpress/theme', 'window.wp.theme', 'wp-theme' ],
		[ '@wordpress/warning', 'window.wp.warning', 'wp-warning' ],
	] )(
		'WP_EXTERNALS maps %s, which DataViews reaches, to its WordPress global',
		( specifier, global, handle ) => {
			expect( kit.WP_EXTERNALS[ specifier ] ).toEqual( {
				global,
				handle,
			} );
		}
	);

	test.each( [
		[ '@wordpress/url', 'window.wp.url', 'wp-url' ],
		[ '@wordpress/hooks', 'window.wp.hooks', 'wp-hooks' ],
		[
			'@wordpress/html-entities',
			'window.wp.htmlEntities',
			'wp-html-entities',
		],
		[ '@wordpress/rich-text', 'window.wp.richText', 'wp-rich-text' ],
		[ '@wordpress/plugins', 'window.wp.plugins', 'wp-plugins' ],
		[ '@wordpress/editor', 'window.wp.editor', 'wp-editor' ],
		[
			'@wordpress/server-side-render',
			'window.wp.serverSideRender',
			'wp-server-side-render',
		],
	] )(
		'WP_EXTERNALS maps %s, which a block build reaches, to its WordPress global',
		( specifier, global, handle ) => {
			expect( kit.WP_EXTERNALS[ specifier ] ).toEqual( {
				global,
				handle,
			} );
		}
	);

	test( 'WP_EXTERNALS maps @wordpress/dataviews to the substrate handle', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/dataviews' ] ).toEqual( {
			global: 'window.newspackNodesDataViews',
			handle: 'newspack-nodes-dataviews',
		} );
	} );

	test( 'WP_EXTERNALS reads the self-contained /wp entry from the same global', () => {
		expect( kit.WP_EXTERNALS[ '@wordpress/dataviews/wp' ] ).toEqual(
			kit.WP_EXTERNALS[ '@wordpress/dataviews' ]
		);
	} );

	test( 'the DataViews handle is the one Admin::DATAVIEWS_HANDLE registers', () => {
		const php = require( 'node:fs' ).readFileSync(
			require( 'node:path' ).join(
				__dirname,
				'../../../includes/admin/class-admin.php'
			),
			'utf8'
		);
		const declared = php.match(
			/const DATAVIEWS_HANDLE = '([^']+)';/
		)?.[ 1 ];
		expect( declared ).toBe(
			kit.WP_EXTERNALS[ '@wordpress/dataviews' ].handle
		);
	} );

	test( 'emitAssetPhp emits a sorted, deduped, quoted dependency manifest', () => {
		const php = kit.emitAssetPhp(
			new Set( [ 'wp-element', 'wp-api-fetch', 'wp-element' ] ),
			'abc123'
		);
		expect( php ).toBe(
			"<?php return array('dependencies' => array('wp-api-fetch', 'wp-element'), 'version' => 'abc123');\n"
		);
	} );

	test( 'emitAssetPhp emits an empty dependency array when nothing was used', () => {
		expect( kit.emitAssetPhp( new Set(), 'deadbeef' ) ).toBe(
			"<?php return array('dependencies' => array(), 'version' => 'deadbeef');\n"
		);
	} );

	test( 'buildDashboards is an exported function', () => {
		expect( typeof kit.buildDashboards ).toBe( 'function' );
	} );

	// The hint names the ONE knob. A per-alias variable name is one
	// assertNoRetiredOverrides refuses, so naming one would send the operator
	// into a second, different failure.
	test( 'assertAliasPathsExist names the missing alias and NEWSPACK_NODES_SRC', () => {
		expect( () =>
			kit.assertAliasPathsExist( {
				'@newspack-nodes/debug-overlay':
					'/nonexistent-9317/DebugOverlay.js',
			} )
		).toThrow( /@newspack-nodes\/debug-overlay.*NEWSPACK_NODES_SRC/s );
	} );

	test( 'assertAliasPathsExist passes a real path silently', () => {
		expect( () =>
			kit.assertAliasPathsExist( { '@newspack-nodes/shared': __dirname } )
		).not.toThrow();
	} );

	test( 'assertAliasPathsExist passes an extensionless path a .ts file answers', () => {
		expect( () =>
			kit.assertAliasPathsExist( {
				'@newspack-nodes/runtime': require( 'node:path' ).join(
					__dirname,
					'fixtures/ts-entries/marker'
				),
			} )
		).not.toThrow();
	} );

	test( 'assertAliasPathsExist refuses an extensionless path no file answers', () => {
		expect( () =>
			kit.assertAliasPathsExist( {
				'@newspack-nodes/runtime': require( 'node:path' ).join(
					__dirname,
					'fixtures/ts-entries/absent-5108'
				),
			} )
		).toThrow( /@newspack-nodes\/runtime.*NEWSPACK_NODES_SRC/s );
	} );

	test( 'buildDashboards fails fast on a dead alias path, before esbuild', async () => {
		await expect(
			kit.buildDashboards( {
				esbuild: {},
				sass: {},
				rtlcss: {},
				root: '/tmp',
				entries: [],
				alias: { '@newspack-nodes/shared': '/nonexistent-4482' },
			} )
		).rejects.toThrow( /NEWSPACK_NODES_SRC/ );
	} );

	test( 'buildDashboards refuses two entries that build to one file, naming both', async () => {
		await expect(
			kit.buildDashboards( {
				esbuild: {},
				sass: {},
				rtlcss: {},
				root: '/tmp',
				entries: [
					{ entry: 'x/a.js', outDir: '/tmp/out-6153' },
					{ entry: 'x/a.ts', outDir: '/tmp/out-6153' },
				],
				alias: {},
			} )
		).rejects.toThrow( /x\/a\.js and x\/a\.ts both build to/ );
	} );

	test.each( [
		[
			'a relative and an absolute outDir naming one directory',
			[
				{ entry: 'x/a.js', outDir: '/tmp/out-7402' },
				{
					entry: 'x/a.ts',
					outDir: require( 'node:path' ).relative(
						process.cwd(),
						'/tmp/out-7402'
					),
				},
			],
		],
		[
			'names differing only in case',
			[
				{ entry: 'x/Foo.tsx', outDir: '/tmp/out-7402' },
				{ entry: 'x/foo.js', outDir: '/tmp/out-7402' },
			],
		],
	] )(
		'buildDashboards refuses entries with %s',
		async ( _label, entries ) => {
			await expect(
				kit.buildDashboards( {
					esbuild: {},
					sass: {},
					rtlcss: {},
					root: '/tmp',
					entries,
					alias: {},
				} )
			).rejects.toThrow( /both build to/ );
		}
	);

	test( 'a failed one-shot build still disposes every esbuild context', async () => {
		const disposed = [];
		const fakeEsbuild = {
			context: async ( { entryPoints } ) => ( {
				rebuild: async () => {
					if ( entryPoints[ 0 ].endsWith( 'kea-broken.js' ) ) {
						throw new Error( 'kea build failed 5521' );
					}
				},
				dispose: async () => {
					disposed.push( entryPoints[ 0 ] );
				},
			} ),
		};
		const outDir = `/tmp/newspack-build-kit-dispose-${ process.pid }`;

		await expect(
			kit.buildDashboards( {
				esbuild: fakeEsbuild,
				sass: {},
				rtlcss: {},
				root: '/tmp',
				entries: [
					{ entry: 'kea-broken.js', outDir },
					{ entry: 'wren-fine.js', outDir },
				],
				alias: {},
			} )
		).rejects.toThrow( 'kea build failed 5521' );
		expect( disposed.sort() ).toEqual( [
			'/tmp/kea-broken.js',
			'/tmp/wren-fine.js',
		] );
	} );

	test( 'the scss plugin hands esbuild every Sass partial to watch', async () => {
		const { pathToFileURL } = require( 'node:url' );
		const partial = '/tmp/kea-styles-7731/_tokens.scss';
		const entryScss = '/tmp/kea-styles-7731/style.scss';
		const stubSass = {
			compileAsync: async () => ( {
				css: '.kea{}',
				loadedUrls: [
					pathToFileURL( entryScss ),
					pathToFileURL( partial ),
					new URL( 'https://example.invalid/remote.scss' ),
				],
			} ),
		};
		let onLoad;
		const fakeEsbuild = {
			context: async ( { plugins } ) => {
				plugins
					.find( ( p ) => 'scss' === p.name )
					.setup( {
						onLoad: ( _opts, cb ) => {
							onLoad = cb;
						},
					} );
				return { rebuild: async () => {}, dispose: async () => {} };
			},
		};

		await kit.buildDashboards( {
			esbuild: fakeEsbuild,
			sass: stubSass,
			rtlcss: {},
			root: '/tmp',
			entries: [
				{
					entry: 'kea-entry.js',
					outDir: `/tmp/newspack-build-kit-watch-${ process.pid }`,
				},
			],
			alias: {},
		} );
		const result = await onLoad( { path: entryScss } );

		expect( result.watchFiles ).toEqual( [ entryScss, partial ] );
	} );

	test( 'substrateVersion reads the substrate package.json version', () => {
		// eslint-disable-next-line import/no-relative-packages
		const pkg = require( '../../../package.json' );
		expect( kit.substrateVersion() ).toBe( pkg.version );
	} );
} );

// Integration: drive buildDashboards end-to-end with real esbuild/sass/rtlcss.
describe( 'buildDashboards (integration, real esbuild)', () => {
	const fs = require( 'node:fs/promises' );
	const os = require( 'node:os' );
	const path = require( 'node:path' );

	let kit;
	let esbuild;
	let sass;
	let rtlcss;
	let root;
	let outDir;

	beforeAll( async () => {
		kit = await import( '../index.mjs' );
		esbuild = ( await import( 'esbuild' ) ).default;
		sass = await import( 'sass' );
		rtlcss = ( await import( 'rtlcss' ) ).default;

		root = await fs.mkdtemp( path.join( os.tmpdir(), 'buildkit-it-' ) );
		outDir = path.join( root, 'build/widget' );
		// Fixture entry: externalized WP package + a stylesheet (CSS+RTL).
		await fs.writeFile(
			path.join( root, 'style.scss' ),
			'.box { margin-left: 4px; }'
		);
		await fs.writeFile(
			path.join( root, 'entry.js' ),
			"import { createElement } from '@wordpress/element';\nimport './style.scss';\nexport const x = createElement;\n"
		);

		await kit.buildDashboards( {
			esbuild,
			sass,
			rtlcss,
			root,
			entries: [ { entry: 'entry.js', outDir } ],
			alias: {},
		} );
	}, 30000 );

	afterAll( async () => {
		await fs.rm( root, { recursive: true, force: true } );
	} );

	test( 'emits the base-named bundle (entry.js → entry.js, not index.js)', async () => {
		const js = await fs.readFile( path.join( outDir, 'entry.js' ), 'utf8' );
		expect( js.length ).toBeGreaterThan( 0 );
	} );

	test( 'bundle opens with the substrate semver banner', async () => {
		const js = await fs.readFile( path.join( outDir, 'entry.js' ), 'utf8' );
		expect(
			js.startsWith( `/* @newspack-nodes ${ kit.substrateVersion() } */` )
		).toBe( true );
	} );

	test( 'asset.php manifest lists the externalized WP handle + a version', async () => {
		const asset = await fs.readFile(
			path.join( outDir, 'entry.asset.php' ),
			'utf8'
		);
		expect( asset ).toContain( "'wp-element'" );
		expect( asset ).toMatch( /'version' => '[0-9a-f]{20}'/ );
	} );

	test( 'emits the CSS and its rtlcss companion', async () => {
		const css = await fs.readFile(
			path.join( outDir, 'entry.css' ),
			'utf8'
		);
		expect( css ).toContain( 'margin-left' );
		// rtlcss flips margin-left → margin-right.
		const rtl = await fs.readFile(
			path.join( outDir, 'entry-rtl.css' ),
			'utf8'
		);
		expect( rtl ).toContain( 'margin-right' );
	} );
} );

// A side-effect-free package's unused module drops out of the bundle, and the
// handle only it imported drops out of the manifest with it.
describe( 'buildDashboards tree-shaken externals (integration)', () => {
	const fs = require( 'node:fs/promises' );
	const os = require( 'node:os' );
	const path = require( 'node:path' );

	let root;
	let outDir;

	beforeAll( async () => {
		const kit = await import( '../index.mjs' );
		const esbuild = ( await import( 'esbuild' ) ).default;
		const sass = await import( 'sass' );
		const rtlcss = ( await import( 'rtlcss' ) ).default;

		root = await fs.mkdtemp( path.join( os.tmpdir(), 'buildkit-ts-' ) );
		const pkg = path.join( root, 'fake_modules/kea-icons' );
		await fs.mkdir( pkg, { recursive: true } );
		await fs.writeFile(
			path.join( pkg, 'package.json' ),
			'{ "name": "kea-icons", "main": "index.js", "sideEffects": false }'
		);
		await fs.writeFile(
			path.join( pkg, 'index.js' ),
			"export { Icon } from './icon.js';\nexport { marker } from './marker.js';\n"
		);
		await fs.writeFile(
			path.join( pkg, 'icon.js' ),
			"import { cloneElement } from '@wordpress/element';\nexport const Icon = ( i ) => cloneElement( i );\n"
		);
		await fs.writeFile(
			path.join( pkg, 'marker.js' ),
			"export const marker = 'kea-marker-6034';\n"
		);
		await fs.writeFile(
			path.join( root, 'entry.js' ),
			"import { marker } from 'kea-icons';\nimport { __ } from '@wordpress/i18n';\nwindow.kea = __( marker );\n"
		);
		outDir = path.join( root, 'build/shaken' );
		await kit.buildDashboards( {
			esbuild,
			sass,
			rtlcss,
			root,
			entries: [ { entry: 'entry.js', outDir } ],
			alias: {},
			nodePaths: [ path.join( root, 'fake_modules' ) ],
		} );
	}, 30000 );

	afterAll( async () => {
		await fs.rm( root, { recursive: true, force: true } );
	} );

	test( 'the manifest names only the handles the bundle reads', async () => {
		const js = await fs.readFile( path.join( outDir, 'entry.js' ), 'utf8' );
		expect( js ).toContain( 'kea-marker-6034' );
		expect( js ).not.toContain( 'window.wp.element' );
		expect(
			await fs.readFile( path.join( outDir, 'entry.asset.php' ), 'utf8' )
		).toContain( "array('wp-i18n')" );
	} );
} );

// A package the substrate ships as a global: every bundle reads the global,
// except the one bundle that `provides` it, which carries the code.
describe( 'buildDashboards substrate-provided globals (integration)', () => {
	const fs = require( 'node:fs/promises' );
	const os = require( 'node:os' );
	const path = require( 'node:path' );

	let root;
	let consumerDir;
	let providerDir;

	const read = ( dir, file ) => fs.readFile( path.join( dir, file ), 'utf8' );

	beforeAll( async () => {
		const kit = await import( '../index.mjs' );
		const esbuild = ( await import( 'esbuild' ) ).default;
		const sass = await import( 'sass' );
		const rtlcss = ( await import( 'rtlcss' ) ).default;

		root = await fs.mkdtemp( path.join( os.tmpdir(), 'buildkit-dv-' ) );
		const pkg = path.join( root, 'fake_modules/@wordpress/dataviews' );
		await fs.mkdir( pkg, { recursive: true } );
		await fs.writeFile(
			path.join( pkg, 'package.json' ),
			'{ "name": "@wordpress/dataviews", "main": "index.js" }'
		);
		await fs.writeFile(
			path.join( pkg, 'index.js' ),
			"export const DataViews = 'kea-dataviews-8812';\n"
		);
		await fs.writeFile(
			path.join( root, 'consumer.js' ),
			"import { DataViews } from '@wordpress/dataviews';\nexport const x = DataViews;\n"
		);
		await fs.writeFile(
			path.join( root, 'provider.js' ),
			"import * as dataviews from '@wordpress/dataviews';\nwindow.newspackNodesDataViews = dataviews;\n"
		);

		consumerDir = path.join( root, 'build/consumer' );
		providerDir = path.join( root, 'build/provider' );
		await kit.buildDashboards( {
			esbuild,
			sass,
			rtlcss,
			root,
			entries: [
				{ entry: 'consumer.js', outDir: consumerDir },
				{
					entry: 'provider.js',
					outDir: providerDir,
					provides: [ '@wordpress/dataviews' ],
				},
			],
			alias: {},
			nodePaths: [ path.join( root, 'fake_modules' ) ],
		} );
	}, 30000 );

	afterAll( async () => {
		await fs.rm( root, { recursive: true, force: true } );
	} );

	test( 'a consumer reads the global and depends on its handle', async () => {
		const js = await read( consumerDir, 'consumer.js' );
		expect( js ).toContain( 'window.newspackNodesDataViews' );
		expect( js ).not.toContain( 'kea-dataviews-8812' );
		expect( await read( consumerDir, 'consumer.asset.php' ) ).toContain(
			"'newspack-nodes-dataviews'"
		);
	} );

	test( 'the providing bundle carries the code and does not depend on itself', async () => {
		expect( await read( providerDir, 'provider.js' ) ).toContain(
			'kea-dataviews-8812'
		);
		expect( await read( providerDir, 'provider.asset.php' ) ).not.toContain(
			'newspack-nodes-dataviews'
		);
	} );
} );

// The Sass alias importer must hand Sass a file URL, not a hand-built string.
describe( 'buildDashboards Sass alias with URL-special path characters', () => {
	const fs = require( 'node:fs/promises' );
	const os = require( 'node:os' );
	const path = require( 'node:path' );

	let root;

	afterEach( async () => {
		await fs.rm( root, { recursive: true, force: true } );
	} );

	test( 'resolves an aliased @use under a dir holding #, % and a space', async () => {
		const kit = await import( '../index.mjs' );
		const esbuild = ( await import( 'esbuild' ) ).default;
		const sass = await import( 'sass' );
		const rtlcss = ( await import( 'rtlcss' ) ).default;

		root = await fs.mkdtemp( path.join( os.tmpdir(), 'buildkit-url-' ) );
		const shared = path.join( root, 'shared #7 50% dir' );
		await fs.mkdir( path.join( shared, 'styles' ), { recursive: true } );
		await fs.writeFile(
			path.join( shared, 'styles', '_marker.scss' ),
			'.marker-from-alias { padding-left: 13px; }'
		);
		await fs.writeFile(
			path.join( root, 'style.scss' ),
			"@use '@fixture-alias/styles/marker';"
		);
		await fs.writeFile(
			path.join( root, 'entry.js' ),
			"import './style.scss';\nexport const y = 1;\n"
		);
		const outDir = path.join( root, 'build/aliased' );

		await kit.buildDashboards( {
			esbuild,
			sass,
			rtlcss,
			root,
			entries: [ { entry: 'entry.js', outDir } ],
			alias: { '@fixture-alias': shared },
		} );

		const css = await fs.readFile(
			path.join( outDir, 'entry.css' ),
			'utf8'
		);
		expect( css ).toContain( '.marker-from-alias' );
		expect( css ).toContain( '13px' );
	}, 30000 );
} );

// A watch build rebuilds the SAME context; holding dispose back models that.
describe( 'buildDashboards rebuild (integration, real esbuild)', () => {
	const fs = require( 'node:fs/promises' );
	const os = require( 'node:os' );
	const path = require( 'node:path' );

	let kit;
	let esbuild;
	let sass;
	let rtlcss;
	let root;
	let outDir;
	let contexts;

	const writeEntry = ( lines ) =>
		fs.writeFile( path.join( root, 'entry.js' ), lines.join( '\n' ) );
	const exists = ( file ) =>
		fs.access( path.join( outDir, file ) ).then(
			() => true,
			() => false
		);
	const rebuild = () => Promise.all( contexts.map( ( c ) => c.rebuild() ) );

	beforeAll( async () => {
		kit = await import( '../index.mjs' );
		esbuild = ( await import( 'esbuild' ) ).default;
		sass = await import( 'sass' );
		rtlcss = ( await import( 'rtlcss' ) ).default;

		root = await fs.mkdtemp( path.join( os.tmpdir(), 'buildkit-re-' ) );
		outDir = path.join( root, 'build/rewidget' );
		await fs.writeFile(
			path.join( root, 'style.scss' ),
			'.box-6113 { padding-left: 7px; }'
		);
		await writeEntry( [
			"import { createElement } from '@wordpress/element';",
			"import { __ } from '@wordpress/i18n';",
			"import './style.scss';",
			'export const x = [ createElement, __ ];',
		] );

		contexts = [];
		const capturing = {
			context: async ( opts ) => {
				const ctx = await esbuild.context( opts );
				contexts.push( ctx );
				return {
					rebuild: () => ctx.rebuild(),
					dispose: async () => {},
				};
			},
		};
		await kit.buildDashboards( {
			esbuild: capturing,
			sass,
			rtlcss,
			root,
			entries: [ { entry: 'entry.js', outDir } ],
			alias: {},
		} );
	}, 30000 );

	afterAll( async () => {
		await Promise.all( contexts.map( ( c ) => c.dispose() ) );
		await fs.rm( root, { recursive: true, force: true } );
	} );

	test( 'the first build emits both stylesheets and both handles', async () => {
		expect( await exists( 'entry.css' ) ).toBe( true );
		expect( await exists( 'entry-rtl.css' ) ).toBe( true );
		const asset = await fs.readFile(
			path.join( outDir, 'entry.asset.php' ),
			'utf8'
		);
		expect( asset ).toContain( "'wp-i18n'" );
	} );

	test( 'a rebuild drops the handle of an import the entry removed', async () => {
		await writeEntry( [
			"import { createElement } from '@wordpress/element';",
			"import './style.scss';",
			'export const x = createElement;',
		] );
		await rebuild();
		const asset = await fs.readFile(
			path.join( outDir, 'entry.asset.php' ),
			'utf8'
		);
		expect( asset ).toContain( "'wp-element'" );
		expect( asset ).not.toContain( "'wp-i18n'" );
	} );

	test( 'a rebuild with no stylesheet left removes both CSS files', async () => {
		await writeEntry( [
			"import { createElement } from '@wordpress/element';",
			'export const x = createElement;',
		] );
		await rebuild();
		expect( await exists( 'entry.js' ) ).toBe( true );
		expect( await exists( 'entry.css' ) ).toBe( false );
		expect( await exists( 'entry-rtl.css' ) ).toBe( false );
	} );
} );

// TypeScript entries compile with JavaScript's class-field and import rules.
describe( 'buildDashboards TypeScript entries (integration, real esbuild)', () => {
	const fs = require( 'node:fs/promises' );
	const os = require( 'node:os' );
	const path = require( 'node:path' );
	const vm = require( 'node:vm' );

	const FIXTURES = path.join( __dirname, 'fixtures/ts-entries' );
	let root;
	let outDir;

	// Evaluate a built bundle in a fresh context; return that context's globals.
	const evaluate = async ( base ) => {
		const globals = {};
		vm.runInNewContext(
			await fs.readFile( path.join( outDir, `${ base }.js` ), 'utf8' ),
			globals
		);
		return globals;
	};

	beforeAll( async () => {
		const kit = await import( '../index.mjs' );
		root = await fs.mkdtemp( path.join( os.tmpdir(), 'buildkit-ts-' ) );
		outDir = path.join( root, 'build' );
		await kit.buildDashboards( {
			esbuild: ( await import( 'esbuild' ) ).default,
			sass: await import( 'sass' ),
			rtlcss: ( await import( 'rtlcss' ) ).default,
			root: FIXTURES,
			entries: [ 'index.tsx', 'class-fields.ts', 'side-effect.ts' ].map(
				( entry ) => ( { entry, outDir } )
			),
			alias: {},
		} );
	}, 30000 );

	afterAll( async () => {
		await fs.rm( root, { recursive: true, force: true } );
	} );

	test( 'an entry ending .tsx builds as <basename>.js beside its asset.php', async () => {
		expect( ( await fs.readdir( outDir ) ).sort() ).toEqual( [
			'class-fields.asset.php',
			'class-fields.js',
			'index.asset.php',
			'index.js',
			'side-effect.asset.php',
			'side-effect.js',
		] );
		expect( ( await evaluate( 'index' ) ).heron ).toBe( 5821 );
	} );

	test( 'an undeclared field redeclared in a subclass is a class field, as in JavaScript', async () => {
		expect(
			( await evaluate( 'class-fields' ) ).redeclaredX
		).toBeUndefined();
	} );

	test( 'an import nothing uses still runs its module', async () => {
		expect( ( await evaluate( 'side-effect' ) ).marked ).toBe( 3917 );
	} );
} );
