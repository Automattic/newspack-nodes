<?php
/**
 * CompositionStoreTest: a context's layout in its option, read, saved,
 * restored and seeded, against the fictional consumer `acme-desk`.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes\Tests\Unit;

use Newspack_Nodes\Capabilities;
use Newspack_Nodes\Composition;
use Newspack_Nodes\Composition_Store;
use Newspack_Nodes\Core;
use Newspack_Nodes\Worker_Should_Stop;
use Newspack_Nodes\Tests\Helpers\Composes_Acme_Desk;
use Newspack_Nodes\Tests\TestCase;
use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\DataProvider;

#[CoversClass( Composition_Store::class )]
final class CompositionStoreTest extends TestCase {

	use Composes_Acme_Desk;

	private const BOARD  = 'acme-desk/board';
	private const DIGEST = 'acme-desk/digest';

	/** The clock every write in these tests is stamped with. */
	private const NOW = 1789000123.5;

	private float $saved_now;

	protected function setUp(): void {
		parent::setUp();
		$this->declare_acme_desk();
		$this->saved_now                       = Core::$now;
		Core::$now                             = self::NOW;
		$GLOBALS['_wp_test_current_user_id']   = 31;
		$GLOBALS['_wp_test_user_logins'][31]   = 'lakeside-editor';
	}

	protected function tearDown(): void {
		Core::$now = $this->saved_now;
		$this->forget_declarations();
		parent::tearDown();
	}

	/** The board's stored record, or false for none. */
	private static function stored( string $context = self::BOARD ): mixed {
		return \get_option( Composition_Store::OPTION_PREFIX . $context, false );
	}

	public function test_a_layout_never_saved_reads_as_the_default(): void {
		$read = Composition_Store::read( self::BOARD );

		$this->assertSame( 'default', $read['source'] );
		$this->assertSame( self::BOARD, $read['context'] );
		$this->assertSame( [ 'acme-desk/tally', 'acme-desk/queue' ], \array_column( $read['blocks'], 'name' ) );
		$this->assertSame( 'Desk backlog', $read['blocks'][0]['attributes']['heading'] );
		$this->assertNull( $read['saved_ts'] );
		$this->assertNull( $read['actor'] );
	}

	public function test_a_saved_layout_replaces_the_default(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );

		$this->assertSame(
			[
				'context'  => self::BOARD,
				'source'   => 'saved',
				'blocks'   => [
					[
						'name'       => 'acme-desk/lens',
						'attributes' => [ 'lens' => 'desk-q2' ],
						'inner'      => [],
					],
				],
				'saved_ts' => self::NOW,
				'actor'    => 'lakeside-editor',
			],
			Composition_Store::read( self::BOARD )
		);
	}

	public function test_a_request_that_never_ticked_stamps_the_live_clock(): void {
		Core::$now   = 0.0;
		Core::$clock = static fn (): float => 1789000999.75;

		try {
			Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/queue /-->' );
		} finally {
			Core::$clock = null;
		}

		$this->assertSame( 1789000999.75, Composition_Store::read( self::BOARD )['saved_ts'] );
	}

	public function test_a_saved_layout_holds_a_shared_block_its_context_admits(): void {
		$this->declare_acme_desk(
			static function ( array $map ): array {
				$map['acme-desk']['contexts'][ self::BOARD ]['admits'] = [ 'kea-7710/strip' ];
				$map['kea-7710']                                       = [
					'blocks'   => [
						'kea-7710/strip' => [
							'title'      => 'Strip',
							'shared'     => true,
							'attributes' => [ 'hue' => [ 'type' => 'string', 'default' => 'teal' ] ],
						],
					],
					'contexts' => [],
				];
				return $map;
			}
		);

		$saved = Composition_Store::save( self::BOARD, '<!-- wp:kea-7710/strip {"hue":"plum"} /-->' );
		$read  = Composition_Store::read( self::BOARD );

		$this->assertSame( [ 'kea-7710/strip' ], \array_column( $read['blocks'], 'name' ) );
		$this->assertSame( [ 'hue' => 'plum' ], $read['blocks'][0]['attributes'] );
		$this->assertSame( $saved, $read );
		$this->assertSame( '<!-- wp:kea-7710/strip {"hue":"plum"} /-->', self::stored()['markup'] );
		$this->assertContains( 'kea-7710/strip', $this->checked );
	}

	public function test_save_answers_what_read_answers(): void {
		$saved = Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );

		$this->assertSame( Composition_Store::read( self::BOARD ), $saved );
	}

	public function test_a_session_names_the_actor_where_no_user_is_logged_in(): void {
		unset( $GLOBALS['_wp_test_current_user_id'] );
		Capabilities::$session_label = 'desk-relay';

		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/queue /-->' );

		$this->assertSame( 'desk-relay', Composition_Store::read( self::BOARD )['actor'] );
	}

	public function test_save_stores_the_serialized_tree(): void {
		Composition_Store::save(
			self::BOARD,
			"\n  <!-- wp:acme-desk/tally {\"heading\":\"Open tickets\",\"limit\":7} /-->\n\n<!-- wp:acme-desk/rail -->\n  <!-- wp:acme-desk/lens {\"lens\":\"desk-q2\"} /-->\n<!-- /wp:acme-desk/rail -->\n"
		);

		$this->assertSame(
			'<!-- wp:acme-desk/tally {"heading":"Open tickets","limit":7,"open":true} /-->'
				. '<!-- wp:acme-desk/rail --><!-- wp:acme-desk/lens {"lens":"desk-q2"} /--><!-- /wp:acme-desk/rail -->',
			self::stored()['markup']
		);
	}

	/** A lens of `<` under the cap, which the delimiter escapes past it at six bytes each. */
	private static function escaped_past_the_cap(): string {
		return '<!-- wp:acme-desk/lens {"lens":"' . \str_repeat( '<', \intdiv( Composition::MAX_MARKUP_BYTES, 5 ) ) . '"} /-->';
	}

	public function test_save_holds_the_stored_markup_to_the_byte_cap(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$before = self::stored();

		try {
			Composition_Store::save( self::BOARD, self::escaped_past_the_cap() );
			$this->fail( 'a layout past the cap stored' );
		} catch ( \RuntimeException $refused ) {
			$this->assertStringContainsString( (string) Composition::MAX_MARKUP_BYTES, $refused->getMessage() );
		}
		$this->assertSame( $before, self::stored() );
	}

	public function test_seed_holds_the_stored_markup_to_the_byte_cap(): void {
		try {
			Composition_Store::seed( self::BOARD, self::escaped_past_the_cap() );
			$this->fail( 'a seed past the cap stored' );
		} catch ( \RuntimeException $refused ) {
			$this->assertStringContainsString( (string) Composition::MAX_MARKUP_BYTES, $refused->getMessage() );
		}
		$this->assertFalse( self::stored() );
	}

	public function test_a_curated_value_keeps_its_place_when_the_default_moves(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/tally {"limit":10} /-->' );
		$this->declare_acme_desk(
			static function ( array $map ): array {
				$map['acme-desk']['blocks']['acme-desk/tally']['attributes']['limit']['default'] = 25;
				return $map;
			}
		);

		$this->assertSame( 10, Composition_Store::read( self::BOARD )['blocks'][0]['attributes']['limit'] );
	}

	public function test_a_write_the_options_table_refuses_is_refused(): void {
		$GLOBALS['_test_refused_option_writes'][ Composition_Store::OPTION_PREFIX . self::BOARD ] = true;

		try {
			foreach ( [ static fn () => Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/queue /-->' ), static fn () => Composition_Store::restore( self::BOARD ) ] as $write ) {
				try {
					$write();
					$this->fail( 'a refused write was answered as stored' );
				} catch ( \RuntimeException $refused ) {
					$this->assertStringContainsString( 'did not store', $refused->getMessage() );
				}
			}
		} finally {
			unset( $GLOBALS['_test_refused_option_writes'] );
		}
		$this->assertFalse( self::stored() );
	}

	public function test_a_check_refusal_refuses_the_save(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$before = self::stored();

		try {
			Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q3"} /-->' );
			$this->fail( 'the check\'s refusal was not raised' );
		} catch ( \RuntimeException $refused ) {
			$this->assertSame( 'no lens: desk-q3', $refused->getMessage() );
		}
		$this->assertSame( $before, self::stored() );
	}

	public function test_restore_answers_the_default_and_leaves_a_tombstone(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		Core::$now = self::NOW + 60;

		$restored = Composition_Store::restore( self::BOARD );

		$this->assertSame(
			[
				'removed' => true,
				'actor'   => 'lakeside-editor',
				'ts'      => self::NOW + 60,
			],
			self::stored()
		);
		$this->assertSame( 'default', $restored['source'] );
		$this->assertSame( [ 'acme-desk/tally', 'acme-desk/queue' ], \array_column( $restored['blocks'], 'name' ) );
		$this->assertSame( self::NOW + 60, $restored['saved_ts'] );
		$this->assertSame( $restored, Composition_Store::read( self::BOARD ) );
	}

	public function test_seed_writes_only_a_context_never_named(): void {
		$this->assertTrue( Composition_Store::seed( self::DIGEST, '<!-- wp:acme-desk/summary {"tone":"terse"} /-->' ) );
		$this->assertSame( 'saved', Composition_Store::read( self::DIGEST )['source'] );
		$this->assertSame( 'terse', Composition_Store::read( self::DIGEST )['blocks'][0]['attributes']['tone'] );

		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$saved = self::stored();
		$this->assertFalse( Composition_Store::seed( self::BOARD, '<!-- wp:acme-desk/queue /-->' ) );
		$this->assertSame( $saved, self::stored() );

		Composition_Store::restore( self::BOARD );
		$tombstone = self::stored();
		$this->assertFalse( Composition_Store::seed( self::BOARD, '<!-- wp:acme-desk/queue /-->' ) );
		$this->assertSame( $tombstone, self::stored() );
	}

	public function test_seed_checks_the_shape_and_never_the_check(): void {
		$this->assertTrue( Composition_Store::seed( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q3"} /-->' ) );
		$this->assertSame( [], $this->checked );

		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'acme-desk/ghost' );
		Composition_Store::seed( self::DIGEST, '<!-- wp:acme-desk/ghost /-->' );
	}

	/**
	 * A stored layout this version no longer parses reads as the default,
	 * restored under the reader and the clock, and the refusal is reported.
	 */
	public function test_a_stored_layout_that_no_longer_parses_reads_as_the_default_restored(): void {
		$this->store_a_retired_lens();
		$lines     = $this->capture_stderr();
		Core::$now = self::NOW + 60;

		$read = Composition_Store::read( self::BOARD );

		$this->assertSame( 'default', $read['source'] );
		$this->assertSame( [ 'acme-desk/tally', 'acme-desk/queue' ], \array_column( $read['blocks'], 'name' ) );
		$this->assertSame(
			[
				'removed' => true,
				'actor'   => 'lakeside-editor',
				'ts'      => self::NOW + 60,
			],
			self::stored()
		);
		$this->assertCount( 1, self::stderr_lines( $lines, 'composition: acme-desk/board: composition acme-desk/board: acme-desk/lens is not a declared block' ) );
	}

	/** A check's refusal on read does not make the layout stale: it stays stored. */
	public function test_a_check_refusal_on_read_keeps_the_stored_layout(): void {
		$this->store_a_refused_lens();
		$before = self::stored();

		$this->read_refusal();

		$this->assertSame( $before, self::stored() );
	}

	/**
	 * Records neither a save nor a restore writes.
	 *
	 * @return array<string,array{0:mixed}>
	 */
	public static function malformed_records(): array {
		$markup = '<!-- wp:acme-desk/queue /-->';
		return [
			'a record that is not a map' => [ 'desk-board' ],
			'a record with no clock'     => [ [ 'markup' => $markup, 'actor' => 'lakeside-editor' ] ],
			'a clock that is an int'     => [ [ 'markup' => $markup, 'actor' => 'lakeside-editor', 'ts' => 1789000123 ] ],
			'an actor that is a number'  => [ [ 'markup' => $markup, 'actor' => 31, 'ts' => self::NOW ] ],
			'no markup and no tombstone' => [ [ 'actor' => 'lakeside-editor', 'ts' => self::NOW ] ],
			'a tombstone that is a word' => [ [ 'removed' => 'yes', 'actor' => 'lakeside-editor', 'ts' => self::NOW ] ],
		];
	}

	#[DataProvider( 'malformed_records' )]
	public function test_a_malformed_record_reads_as_the_default_restored( mixed $record ): void {
		\update_option( Composition_Store::OPTION_PREFIX . self::BOARD, $record, false );
		$lines = $this->capture_stderr();

		$this->assertSame( 'default', Composition_Store::read( self::BOARD )['source'] );
		$this->assertTrue( self::stored()['removed'] );
		$this->assertCount( 1, self::stderr_lines( $lines, 'composition acme-desk/board: the stored layout is malformed' ) );
	}

	/** A reader's page holds the class word where the layout would, never the refusal's words. */
	public function test_page_data_answers_a_reader_the_class_word_in_place(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;

		$page = Composition_Store::page_data( [ self::BOARD, self::DIGEST ] );

		$this->assertSame( [ self::BOARD, self::DIGEST ], \array_keys( $page ) );
		$this->assertSame(
			[
				'context' => self::BOARD,
				'error'   => 'this layout could not be read',
			],
			$page[ self::BOARD ]
		);
		$this->assertStringNotContainsString( 'desk-q2', (string) \wp_json_encode( $page[ self::BOARD ] ) );
		$this->assertSame( Composition_Store::read( self::DIGEST ), $page[ self::DIGEST ] );
	}

	/** A composed page carries core's block styles, which its core blocks wear. */
	public function test_page_data_enqueues_the_core_block_styles(): void {
		unset( $GLOBALS['_enqueued_styles']['wp-block-library'] );

		Composition_Store::page_data( [ self::DIGEST ] );

		$this->assertArrayHasKey( 'wp-block-library', $GLOBALS['_enqueued_styles'] ?? [] );
	}

	/** An operator's page holds the refusal's own words. */
	public function test_page_data_answers_an_operator_the_refusal_in_place(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = true;

		$this->assertSame(
			[
				'context' => self::BOARD,
				'error'   => 'no lens: desk-q2',
			],
			Composition_Store::page_data( [ self::BOARD ] )[ self::BOARD ]
		);
	}

	/** A driver's message reaches an operator's page alone; a reader's page says it is logged. */
	public function test_page_data_answers_a_driver_error_to_an_operator_alone(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$this->declare_acme_desk(
			static function ( array $map ): array {
				$map['acme-desk']['contexts']['acme-desk/board']['check'] = static fn (): never => throw new \PDOException( 'SQLSTATE[HY000]: unable to open /srv/acme/desk.sqlite' );
				return $map;
			}
		);

		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$this->assertSame( "composition acme-desk/board: internal error; the reason is in the server's log", Composition_Store::page_data( [ self::BOARD ] )[ self::BOARD ]['error'] );

		$GLOBALS['_wp_test_current_user_can']['manage_options'] = true;
		$this->assertStringContainsString( '/srv/acme/desk.sqlite', Composition_Store::page_data( [ self::BOARD ] )[ self::BOARD ]['error'] );
	}

	/** A reader's `read()` refusal carries the class word, never the refusal's words. */
	public function test_read_refuses_a_reader_with_the_class_word(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;

		$this->assertSame( Composition_Store::UNREADABLE, $this->read_refusal()->getMessage() );
	}

	/**
	 * A reader's refusal chains the one it stands for, so `caller_message()`
	 * still logs a driver or engine error beneath it, while the reader reads
	 * only the class word.
	 */
	public function test_read_chains_the_refusal_a_reader_does_not_read(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;

		$refused = $this->read_refusal();
		$this->assertSame( 'no lens: desk-q2', $refused->getPrevious()?->getMessage() );
		$this->assertSame( Composition_Store::UNREADABLE, Core::caller_message( $refused, 'composition acme-desk/board' ) );
	}

	/** A logged-in operator's `read()` refusal reads as thrown. */
	public function test_read_refuses_an_operator_as_thrown(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = true;

		$this->assertSame( 'no lens: desk-q2', $this->read_refusal()->getMessage() );
	}

	/** A worker under a manage session speaks for the operator, with no user logged in. */
	public function test_read_refuses_a_manage_worker_as_thrown(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_id'] = 0;
		Core::$var['topology']               = 'kestrel-3318';
		Capabilities::$session_scope         = Capabilities::MANAGE;

		$this->assertSame( 'no lens: desk-q2', $this->read_refusal()->getMessage() );

		Capabilities::$session_scope = Capabilities::READ;
		$this->assertSame( Composition_Store::UNREADABLE, $this->read_refusal()->getMessage() );
	}

	/** A cooperative stop raised under `read()` reaches its caller as thrown. */
	public function test_read_passes_a_stop_through(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$stop = new Worker_Should_Stop( 'harrier-6640 stopping' );
		$this->declare_acme_desk(
			static function ( array $map ) use ( $stop ): array {
				$map['acme-desk']['contexts']['acme-desk/board']['check'] = static fn (): never => throw $stop;
				return $map;
			}
		);
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;

		$this->assertSame( $stop, $this->read_refusal() );
	}

	/** A manage worker's page holds the refusal's own words. */
	public function test_page_data_answers_a_manage_worker_the_refusal_in_place(): void {
		$this->store_a_refused_lens();
		$GLOBALS['_wp_test_current_user_id'] = 0;
		Core::$var['topology']               = 'kestrel-3318';
		Capabilities::$session_scope         = Capabilities::MANAGE;

		$this->assertSame(
			'no lens: desk-q2',
			Composition_Store::page_data( [ self::BOARD ] )[ self::BOARD ]['error']
		);
	}

	/**
	 * A refused declaration set is every context's refusal, in place, and
	 * one report line, so the page around the layouts still loads.
	 */
	public function test_page_data_answers_a_refused_declaration_set_in_place(): void {
		$this->declare_acme_desk(
			static function ( array $map ): array {
				$map['acme-desk']['contexts']['acme-desk/board']['admits'] = [ 'newspack-nodes/aside' ];
				return $map;
			}
		);
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$stderr = $this->capture_stderr();
		$why    = 'composition declaration acme-desk: acme-desk/board admits newspack-nodes/aside, which is not a shared block';

		$page = Composition_Store::page_data( [ self::BOARD, self::DIGEST ] );

		$this->assertSame(
			[
				self::BOARD  => [ 'context' => self::BOARD, 'error' => $why, 'declaration' => true ],
				self::DIGEST => [ 'context' => self::DIGEST, 'error' => $why, 'declaration' => true ],
			],
			$page
		);
		$lines = self::stderr_lines( $stderr, $why );
		$this->assertCount( 1, $lines );
		$this->assertStringContainsString( "composition: declarations: {$why} (", $lines[0] );
	}

	/** An undeclared context is its own refusal, in place. */
	public function test_page_data_answers_an_undeclared_context_in_place(): void {
		$page = Composition_Store::page_data( [ 'acme-desk/ledger-4471', self::DIGEST ] );

		$this->assertSame(
			[
				'context'     => 'acme-desk/ledger-4471',
				'error'       => 'composition context acme-desk/ledger-4471 is not declared',
				'declaration' => true,
			],
			$page['acme-desk/ledger-4471']
		);
		$this->assertSame( Composition_Store::read( self::DIGEST ), $page[ self::DIGEST ] );
	}

	/** What the board's `read()` threw. */
	private function read_refusal(): \RuntimeException {
		try {
			Composition_Store::read( self::BOARD );
		} catch ( \RuntimeException $refused ) {
			return $refused;
		}
		$this->fail( 'read() answered a layout' );
	}

	/** Save a lens block, then refuse its lens in the board's check. */
	private function store_a_refused_lens(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$this->declare_acme_desk(
			static function ( array $map ): array {
				$map['acme-desk']['contexts']['acme-desk/board']['check'] = static function ( string $block ): void {
					if ( 'acme-desk/lens' === $block ) {
						throw new \RuntimeException( 'no lens: desk-q2' );
					}
				};
				return $map;
			}
		);
	}

	/** Save a lens block, then retire the block, so the stored layout no longer parses. */
	private function store_a_retired_lens(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/lens {"lens":"desk-q2"} /-->' );
		$this->declare_acme_desk(
			static function ( array $map ): array {
				unset( $map['acme-desk']['blocks']['acme-desk/lens'] );
				return $map;
			}
		);
	}

	public function test_the_option_is_not_autoloaded(): void {
		Composition_Store::save( self::BOARD, '<!-- wp:acme-desk/queue /-->' );
		Composition_Store::seed( self::DIGEST, '<!-- wp:acme-desk/summary /-->' );
		$this->assertFalse( \wp_test_option_autoloads( Composition_Store::OPTION_PREFIX . self::BOARD ) );
		$this->assertFalse( \wp_test_option_autoloads( Composition_Store::OPTION_PREFIX . self::DIGEST ) );

		Composition_Store::restore( self::BOARD );
		$this->assertFalse( \wp_test_option_autoloads( Composition_Store::OPTION_PREFIX . self::BOARD ) );
	}

	public function test_an_undeclared_context_is_refused(): void {
		$this->expectException( \LogicException::class );
		Composition_Store::save( 'acme-desk/archive', '<!-- wp:acme-desk/queue /-->' );
	}

	public function test_an_undeclared_context_reads_no_option(): void {
		$read = [];
		$GLOBALS['_test_get_option_hook'] = static function ( string $key ) use ( &$read ): void {
			$read[] = $key;
		};

		try {
			Composition_Store::read( 'acme-desk/archive' );
			$this->fail( 'an undeclared context was read' );
		} catch ( \LogicException $refused ) {
			$this->assertStringContainsString( 'acme-desk/archive', $refused->getMessage() );
		} finally {
			unset( $GLOBALS['_test_get_option_hook'] );
		}
		$this->assertNotContains( Composition_Store::OPTION_PREFIX . 'acme-desk/archive', $read );
	}

	public function test_the_default_validates_against_the_declarations(): void {
		$this->assertSame( Composition::validate( self::BOARD, Composition::default_markup( self::BOARD ) ), Composition_Store::read( self::BOARD )['blocks'] );
	}
}
