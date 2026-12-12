<?php
/**
 * LayoutsCITest: unit tests for Layouts_CI, the service interpreter for
 * topology layout persistence. Uses ClassesCITest's CommandHarness
 * pattern with a per-test filesystem fixture (use_base_dir() points
 * Config at a tmp directory; the command writes its .layout file under
 * `{base}/layouts/`).
 *
 * The interpreter returns raw payloads (decoded JSON), not
 * {code, message, status} envelopes. Errors bubble as RuntimeException;
 * CommandInterpreter::interpret() catches them and emits TM_COMMAND |
 * TM_ERROR. CommandHarness::fire() unwraps the success payload and
 * surfaces error payloads as plain strings, so tests assert "no
 * exception + decoded shape" on success and "RuntimeException +
 * message" on failure.
 *
 * @package Newspack_Nodes
 */

declare(strict_types=1);

namespace Newspack_Nodes\Tests\Unit;

use PHPUnit\Framework\Attributes\CoversClass;
use Newspack_Nodes\Rest\Layouts_CI_Node;
use Newspack_Nodes\Tests\Helpers\CommandHarness;
use Newspack_Nodes\Tests\TestCase;

#[CoversClass( Layouts_CI_Node::class )]
class LayoutsCITest extends TestCase {

	private string $base_dir;

	protected function setUp(): void {
		parent::setUp();
		$this->base_dir = $this->make_temp_dir( 'layouts-ci-' );
		$this->use_base_dir( $this->base_dir );
		// Commands gate on manage_options; allow it by default. Tests that
		// exercise the denial path override before firing.
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = true;
	}

	protected function tearDown(): void {
		CommandHarness::reset();
		$this->rmdir_recursive( $this->base_dir );
		$GLOBALS['_wp_test_current_user_can'] = [];
		parent::tearDown();
	}

	// ── schema + get command ──────────────────────────────────────────────

	public function test_node_schema_declares_its_commands(): void {
		$schema = Layouts_CI_Node::node_schema();
		$names  = \array_map( static fn ( array $v ): string => $v['name'], $schema['commands'] );
		\sort( $names );
		$this->assertSame( [ 'get', 'save' ], $names );
		$this->assertNotEmpty( $schema['description'] );
	}

	/** A missing file reads as one that says auto: the canvas lays itself out. */
	public function test_get_answers_auto_when_file_missing(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'never-saved'
		);

		$this->assertIsArray( $result );
		$this->assertSame( 'never-saved', $result['name'] );
		$this->assertSame( 'auto', $result['positions'] );
	}

	public function test_get_returns_saved_positions(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		// Non-whole floats survive json_encode/json_decode as floats.
		$payload = [ 'positions' => [ 'node_a' => [ 10.5, 20.25 ], 'node_b' => [ 0, 0 ] ] ];
		\file_put_contents(
			"{$this->base_dir}/layouts/saved.layout",
			(string) \json_encode( $payload )
		);

		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'saved'
		);

		$this->assertSame( 'saved', $result['name'] );
		$this->assertSame(
			[ 'node_a' => [ 10.5, 20.25 ], 'node_b' => [ 0, 0 ] ],
			$result['positions']
		);
	}

	public function test_get_answers_auto_when_file_is_garbage_json(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents( "{$this->base_dir}/layouts/garbage.layout", '{not json}' );

		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'garbage'
		);

		$this->assertSame( 'garbage', $result['name'] );
		$this->assertSame( 'auto', $result['positions'] );
	}

	public function test_get_answers_auto_when_positions_key_absent(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents(
			"{$this->base_dir}/layouts/no-positions.layout",
			(string) \json_encode( [ 'something_else' => true ] )
		);

		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'no-positions'
		);

		$this->assertSame( 'auto', $result['positions'] );
	}

	public function test_get_strips_extra_top_level_keys(): void {
		// Even if the saved file has extra top-level keys, the response only
		// surfaces `positions`.
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents(
			"{$this->base_dir}/layouts/extra.layout",
			(string) \json_encode(
				[
					'positions' => [ 'n' => [ 1, 2 ] ],
					'secret'    => 'leaked?',
				]
			)
		);

		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'extra'
		);

		$this->assertArrayHasKey( 'positions', $result );
		$this->assertArrayNotHasKey( 'secret', $result );
	}

	public function test_get_rejects_invalid_name(): void {
		// Substrate interpreter contract: a command throws RuntimeException →
		// CommandInterpreter::interpret() catches it and emits the
		// message string as a TM_COMMAND|TM_ERROR payload. CommandHarness
		// returns the raw string (the message isn't valid JSON).
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			[ 'bad name!' ]
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'invalid name', $result );
	}

	public function test_get_rejects_name_with_slash(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'a/b'
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'invalid name', $result );
	}

	public function test_get_rejects_without_manage_options(): void {
		$GLOBALS['_wp_test_current_user_can'] = [];
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'anything'
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'permission denied', $result );
	}

	// ── save command ──────────────────────────────────────────────────────

	public function test_save_writes_clean_positions_and_returns_payload(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'happy ' . (string) \json_encode( [
				'node_a' => [ 10.5, 20.5 ],
				'node_b' => [ -3, 7.25 ],
			] )
		);

		$this->assertSame( 'happy', $result['name'] );
		$this->assertSame( "{$this->base_dir}/layouts/happy.layout", $result['path'] );
		// Whole floats are JSON-normalized to ints in transit through
		// the command's wp_json_encode + the harness's json_decode — so
		// -3.0 round-trips as int -3. Non-whole floats survive.
		$this->assertEquals(
			[
				'node_a' => [ 10.5, 20.5 ],
				'node_b' => [ -3, 7.25 ],
			],
			$result['positions']
		);

		// File on disk holds the same JSON shape.
		$on_disk = \json_decode( (string) \file_get_contents( $result['path'] ), true );
		$this->assertEquals(
			[ 'node_a' => [ 10.5, 20.5 ], 'node_b' => [ -3, 7.25 ] ],
			$on_disk['positions']
		);
	}

	public function test_save_creates_layouts_dir_if_missing(): void {
		$this->assertDirectoryDoesNotExist( "{$this->base_dir}/layouts" );

		CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'first ' . (string) \json_encode( [ 'n' => [ 1, 2 ] ] )
		);

		$this->assertDirectoryExists( "{$this->base_dir}/layouts" );
	}

	public function test_save_then_get_round_trips_positions(): void {
		$interpreter = new Layouts_CI_Node();
		CommandHarness::fire(
			$interpreter,
			'layouts',
			'save',
			'roundtrip ' . (string) \json_encode( [
				'alpha' => [ 100.5, 200.25 ],
				'beta'  => [ -50.5, 75.25 ],
			] )
		);
		CommandHarness::reset();

		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'get',
			'roundtrip'
		);

		$this->assertSame(
			[ 'alpha' => [ 100.5, 200.25 ], 'beta' => [ -50.5, 75.25 ] ],
			$result['positions']
		);
	}

	/** PHP decodes the key "7319" to an integer; the node keeps its position. */
	public function test_a_digit_named_nodes_position_survives_save_and_get(): void {
		$positions = '{"7319":[1.5,2.5],"kea-7320":[3.5,4.5]}';

		$saved = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'digits-7319', $positions ] );
		CommandHarness::reset();
		$read = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'get', 'digits-7319' );

		$this->assertSame( [ 7319 => [ 1.5, 2.5 ], 'kea-7320' => [ 3.5, 4.5 ] ], $saved['positions'] );
		$this->assertSame( [ 7319 => [ 1.5, 2.5 ], 'kea-7320' => [ 3.5, 4.5 ] ], $read['positions'] );
	}

	/** A map whose only node is `0` is a map, and reaches the wire as an object. */
	public function test_a_layout_whose_only_node_is_0_saves_and_reads_as_an_object(): void {
		$saved = Layouts_CI_Node::cmd_save( [ 'name' => 'zero-7321', 'positions' => '{"0":[5.5,6.5]}' ] );
		$read  = Layouts_CI_Node::cmd_get( [ 'name' => 'zero-7321' ] );

		$this->assertSame( '{"0":[5.5,6.5]}', \json_encode( $saved['positions'] ) );
		$this->assertSame( '{"0":[5.5,6.5]}', \json_encode( $read['positions'] ) );
		$this->assertSame( '{"positions":{"0":[5.5,6.5]}}', \file_get_contents( $saved['path'] ) );
	}

	public function test_save_drops_invalid_position_entries(): void {
		// Mix valid + invalid in a single call: id-with-disallowed-chars,
		// non-array value, too-few-coords, and non-finite coordinates. The
		// valid entry must survive; the invalid ones must be dropped silently.
		$positions = [
			'keep_me'   => [ 1, 2 ],
			'bad node!' => [ 3, 4 ],
			'also/bad'  => [ 5, 6 ],
			'bad_val'   => 'not-an-array',
			'too_short' => [ 1 ],
			'bad_inf'   => [ '1e500', 2 ],
		];

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'mixed', (string) \json_encode( $positions ) ] );

		$clean = $result['positions'];
		$this->assertArrayHasKey( 'keep_me', $clean );
		$this->assertArrayNotHasKey( 'bad node!', $clean );
		$this->assertArrayNotHasKey( 'also/bad', $clean );
		$this->assertArrayNotHasKey( 'bad_val', $clean );
		$this->assertArrayNotHasKey( 'too_short', $clean );
		$this->assertArrayNotHasKey( 'bad_inf', $clean );
	}

	public function test_save_accepts_dotted_and_colon_node_ids(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'compound ' . (string) \json_encode( [
				'requests:partition:config' => [ 1, 2 ],
				'firehose.in'               => [ 3, 4 ],
				'node-with-dash'            => [ 5, 6 ],
				'node_with_underscore'      => [ 7, 8 ],
			] )
		);

		$this->assertCount( 4, $result['positions'] );
	}

	/** A map that does not place any node is auto: saving one removes the file. */
	public function test_save_of_an_empty_map_removes_the_layout(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents( "{$this->base_dir}/layouts/empty-3309.layout", '{"positions":{"kea":[1.5,2.5]}}' );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'empty-3309', '{}' ] );

		$this->assertSame( 'auto', $result['positions'] );
		$this->assertFileDoesNotExist( "{$this->base_dir}/layouts/empty-3309.layout" );
	}

	/** A map whose every entry fails validation does not place any node either. */
	public function test_save_of_a_map_left_empty_by_validation_removes_the_layout(): void {
		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'dropped-3310', '{"bad node!":[1,2]}' ] );

		$this->assertSame( 'auto', $result['positions'] );
		$this->assertFileDoesNotExist( "{$this->base_dir}/layouts/dropped-3310.layout" );
	}

	/** Saving auto removes the file, so the layout reads auto again. */
	public function test_save_auto_unlinks_the_saved_layout(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents( "{$this->base_dir}/layouts/spokes-4412.layout", '{"positions":{"kea":[3.5,7.25]}}' );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'spokes-4412', '"auto"' ] );

		$this->assertSame( 'auto', $result['positions'] );
		$this->assertFileDoesNotExist( "{$this->base_dir}/layouts/spokes-4412.layout" );
		$this->assertSame( 'auto', Layouts_CI_Node::cmd_get( [ 'name' => 'spokes-4412' ] )['positions'] );
	}

	/** The shell strips a typed `"auto"` to the bare word, which saves auto too. */
	public function test_save_of_the_bare_word_auto_unlinks_the_saved_layout(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents( "{$this->base_dir}/layouts/repl-5521.layout", '{"positions":{"tui":[4.5,9.75]}}' );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'repl-5521', 'auto' ] );

		$this->assertSame( 'auto', $result['positions'] );
		$this->assertFileDoesNotExist( "{$this->base_dir}/layouts/repl-5521.layout" );
	}

	/** Saving auto where nothing is saved writes nothing, and succeeds. */
	public function test_save_auto_with_nothing_saved_writes_nothing(): void {
		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'hub-7708', '"auto"' ] );

		$this->assertSame( 'auto', $result['positions'] );
		$this->assertFileDoesNotExist( "{$this->base_dir}/layouts/hub-7708.layout" );
	}

	/**
	 * A file whose `positions` is not a map is malformed, and reads auto like
	 * any other.
	 *
	 * @param string $body Raw layout file contents.
	 */
	#[\PHPUnit\Framework\Attributes\DataProvider( 'malformed_positions_files' )]
	public function test_get_answers_auto_for_a_positions_value_that_is_not_a_map( string $body ): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		\file_put_contents( "{$this->base_dir}/layouts/odd.layout", $body );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'get', 'odd' );

		$this->assertSame( 'auto', $result['positions'] );
	}

	/**
	 * @return array<string,array{0:string}>
	 */
	public static function malformed_positions_files(): array {
		return [
			'a string'           => [ '{"positions":"auto"}' ],
			'an empty map'       => [ '{"positions":{}}' ],
			'number'             => [ '{"positions":7}' ],
			'list of pairs'      => [ '{"positions":[[31,47],[59,83]]}' ],
		];
	}

	/**
	 * Only the exact marker spelling, bare or JSON-quoted, is accepted;
	 * anything else that is not an object is refused and writes nothing.
	 *
	 * @param string $positions The positions JSON token.
	 */
	#[\PHPUnit\Framework\Attributes\DataProvider( 'not_a_map_or_auto' )]
	public function test_save_refuses_positions_neither_object_nor_auto( string $positions ): void {
		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'refused', $positions ] );

		$this->assertIsString( $result );
		$this->assertSame( 'invalid arguments: positions must be an object or "auto"', \trim( $result ) );
		$this->assertFileDoesNotExist( "{$this->base_dir}/layouts/refused.layout" );
	}

	/**
	 * @return array<string,array{0:string}>
	 */
	public static function not_a_map_or_auto(): array {
		return [
			'capitalised'    => [ '"Auto"' ],
			'trailing space' => [ '"auto "' ],
			'number'         => [ '1' ],
			'bare capital'   => [ 'Auto' ],
			'list of pairs'  => [ '[[31,47],[59,83]]' ],
		];
	}

	public function test_save_refusing_a_list_keeps_the_saved_layout(): void {
		\mkdir( "{$this->base_dir}/layouts", 0755, true );
		$saved = '{"positions":{"kept-6610":[13,29]}}';
		\file_put_contents( "{$this->base_dir}/layouts/kept.layout", $saved );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', [ 'kept', '[[31,47]]' ] );

		$this->assertSame( 'invalid arguments: positions must be an object or "auto"', \trim( (string) $result ) );
		$this->assertSame( $saved, (string) \file_get_contents( "{$this->base_dir}/layouts/kept.layout" ) );
	}

	public function test_save_rejects_invalid_name(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'bad! ' . (string) \json_encode( [] )
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'invalid name', $result );
	}

	public function test_save_rejects_missing_positions(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'foo'
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'positions', $result );
	}

	public function test_save_rejects_positions_not_array(): void {
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'foo ' . (string) \json_encode( 'oops' )
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'positions', $result );
	}

	public function test_save_rejects_body_too_large(): void {
		// Arguments just over 1 MiB. The size guard measures the whole packed
		// envelope, so a big positions blob trips it before name/JSON parsing.
		$args = 'big ' . (string) \json_encode( [ 'n' => [ 1, 2 ], '_pad' => \str_repeat( 'x', 1048577 ) ] );
		$this->assertGreaterThan( 1048576, \strlen( $args ) );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', $args );
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'too large', $result );
	}

	public function test_save_accepts_large_positions_under_one_mib(): void {
		// A captured graph's layout (thousands of node positions) exceeds the
		// old 64 KiB guard but stays under the 1 MiB cap — it must save.
		$positions = [];
		for ( $i = 0; $i < 6000; $i++ ) {
			$positions[ "node_$i" ] = [ $i * 1.5, $i * 2.0 ];
		}
		$args = 'big ' . (string) \json_encode( $positions );
		$this->assertGreaterThan( 65536, \strlen( $args ) );
		$this->assertLessThan( 1048576, \strlen( $args ) );

		$result = CommandHarness::fire( new Layouts_CI_Node(), 'layouts', 'save', $args );

		$this->assertIsArray( $result );
		$this->assertSame( 'big', $result['name'] );
		$this->assertCount( 6000, $result['positions'] );
	}

	public function test_save_rejects_without_manage_options(): void {
		$GLOBALS['_wp_test_current_user_can'] = [];
		$result = CommandHarness::fire(
			new Layouts_CI_Node(),
			'layouts',
			'save',
			'nope ' . (string) \json_encode( [] )
		);
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'permission denied', $result );
	}
}
