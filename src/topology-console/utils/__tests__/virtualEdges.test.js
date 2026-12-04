import { augmentWithVirtualEdges } from '../virtualEdges';
import { CONFIG_TOKEN_RE } from '../consoleGraph';

// Re-derives edges from 'node_name' command args a document doesn't emit.
const CLASSES = [
	{
		shell_name: 'Request_Builder',
		commands: [
			{ name: 'set_errors_target', args: [ { type: 'node_name' } ] },
			{ name: 'set_inflight_interval', args: [ { type: 'int' } ] },
		],
	},
];

describe( 'augmentWithVirtualEdges', () => {
	it( 'derives a virtual edge from a node_name command arg', () => {
		const graph = {
			nodes: [
				{
					id: 'request-builder',
					class: 'Request_Builder',
					commandInvocations: [
						{
							verb: 'set_errors_target',
							args: [ 'errors:partition' ],
						},
					],
				},
			],
			edges: [],
		};

		const out = augmentWithVirtualEdges( graph, CLASSES );

		expect( out.edges ).toContainEqual( {
			from: 'request-builder',
			to: 'errors:partition',
			virtual: true,
		} );
	} );

	it( 'treats a config token resolved to empty as a cleared virtual target', () => {
		const graph = {
			nodes: [
				{
					id: 'request-builder',
					class: 'Request_Builder',
					commandInvocations: [
						{
							verb: 'set_errors_target',
							args: [ '<wombat:disabled_errors_sink>' ],
						},
					],
				},
			],
			edges: [],
			resolvedConfigEdges: [],
		};

		expect( augmentWithVirtualEdges( graph, CLASSES ) ).toBe( graph );
	} );

	it( 'reads a resolved edge as a config token only where CONFIG_TOKEN_RE does', () => {
		const accepted = '<_heron9:_slot_7>';
		const refused = '<9heron:slot>';
		const graphOf = ( arg ) => ( {
			nodes: [
				{
					id: 'request-builder',
					class: 'Request_Builder',
					commandInvocations: [
						{ verb: 'set_errors_target', args: [ arg ] },
					],
				},
			],
			edges: [],
			resolvedConfigEdges: [
				{
					from: 'request-builder',
					to: 'heron-sink',
					config_slots: [ 'set_errors_target' ],
				},
			],
		} );

		expect( CONFIG_TOKEN_RE.test( accepted ) ).toBe( true );
		expect( CONFIG_TOKEN_RE.test( refused ) ).toBe( false );
		expect(
			augmentWithVirtualEdges( graphOf( accepted ), CLASSES ).edges
		).toEqual( [
			{ from: 'request-builder', to: 'heron-sink', virtual: true },
		] );
		expect(
			augmentWithVirtualEdges( graphOf( refused ), CLASSES ).edges
		).toEqual( [
			{ from: 'request-builder', to: refused, virtual: true },
		] );
	} );

	it( 'reads a resolved edge slot list only when it is an array', () => {
		const graph = {
			nodes: [
				{
					id: 'request-builder',
					class: 'Request_Builder',
					commandInvocations: [
						{
							verb: 'set_errors_target',
							args: [ '<kestrel:errors_sink>' ],
						},
					],
				},
			],
			edges: [],
			resolvedConfigEdges: [
				{
					from: 'request-builder',
					to: 'kestrel-sink',
					config_slots: 'set_errors_target_legacy',
				},
			],
		};

		expect( augmentWithVirtualEdges( graph, CLASSES ) ).toBe( graph );
	} );

	it( 'preserves existing (physical) edges', () => {
		const graph = {
			nodes: [
				{
					id: 'request-builder',
					class: 'Request_Builder',
					commandInvocations: [
						{
							verb: 'set_errors_target',
							args: [ 'errors:partition' ],
						},
					],
				},
			],
			edges: [ { from: 'request-builder', to: 'requests:partition' } ],
		};

		const out = augmentWithVirtualEdges( graph, CLASSES );

		expect( out.edges ).toContainEqual( {
			from: 'request-builder',
			to: 'requests:partition',
		} );
		expect( out.edges ).toHaveLength( 2 );
	} );

	it( 'ignores command args that are not node_name (no edge for an int arg)', () => {
		const graph = {
			nodes: [
				{
					id: 'request-builder',
					class: 'Request_Builder',
					commandInvocations: [
						{ verb: 'set_inflight_interval', args: [ '1000' ] },
					],
				},
			],
			edges: [],
		};

		const out = augmentWithVirtualEdges( graph, CLASSES );

		expect( out.edges ).toHaveLength( 0 );
	} );

	it( 'returns the same graph reference when there are no virtual edges to add', () => {
		const graph = {
			nodes: [ { id: 'plain', class: 'Echo', commandInvocations: [] } ],
			edges: [],
		};

		expect( augmentWithVirtualEdges( graph, CLASSES ) ).toBe( graph );
	} );

	it( 'preserves non-edge graph fields (pwd) when it appends a virtual edge', () => {
		const graph = {
			nodes: [
				{
					id: 'rb',
					class: 'Request_Builder',
					commandInvocations: [
						{ verb: 'set_errors_target', args: [ 'errors' ] },
					],
				},
				{ id: 'errors', class: 'Partition', commandInvocations: [] },
			],
			edges: [],
			pwd: '_repl/_output/_sse:c0ffee09c0ffee09c0ffee09c0ffee09/_output',
		};
		const out = augmentWithVirtualEdges( graph, CLASSES );
		expect( out.edges.length ).toBe( 1 );
		expect( out.pwd ).toBe(
			'_repl/_output/_sse:c0ffee09c0ffee09c0ffee09c0ffee09/_output'
		);
	} );
} );
