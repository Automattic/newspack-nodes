<?php
/**
 * Canonical WordPress test shims for the Newspack Nodes substrate.
 *
 * Every definition is wrapped in a function_exists()/class_exists() guard so
 * first-definition wins: sibling plugins (event-logger-nodes, intelligence,
 * cache-cozy) require this file from their own tests/bootstrap.php AFTER any
 * deliberately-divergent local shim, making this the ONE shared shim set.
 *
 * @package Newspack_Nodes
 */

// WordPress defines this in wp_initial_constants(), which tests never load.
if ( ! defined( 'DAY_IN_SECONDS' ) ) {
	define( 'DAY_IN_SECONDS', 86400 );
}

// Minimal WP stubs needed for the plugin file.
if ( ! function_exists( 'plugin_dir_path' ) ) {
	function plugin_dir_path( string $file ): string {
		return \dirname( $file ) . '/';
	}
}

if ( ! function_exists( 'wp_doing_cron' ) ) {
	function wp_doing_cron(): bool {
		return \defined( 'DOING_CRON' ) && \DOING_CRON;
	}
}

// Tests drive these via $GLOBALS['_wp_test_is_multisite'] / '_wp_test_is_main_site'.
if ( ! function_exists( 'is_multisite' ) ) {
	function is_multisite(): bool {
		return (bool) ( $GLOBALS['_wp_test_is_multisite'] ?? false );
	}
}
if ( ! function_exists( 'is_main_site' ) ) {
	function is_main_site(): bool {
		return (bool) ( $GLOBALS['_wp_test_is_main_site'] ?? true );
	}
}

if ( ! function_exists( 'did_action' ) ) {
	/**
	 * How often an action ran; the suite runs WordPress's own actions never.
	 *
	 * @param string $hook The action.
	 * @return int Always 0.
	 */
	function did_action( string $hook ): int {
		return 0;
	}
}

if ( ! function_exists( 'do_action' ) ) {
	$GLOBALS['_wp_actions']              = [];
	$GLOBALS['_wp_action_registrations'] = [];

	function do_action( string $hook, ...$args ): void {
		foreach ( $GLOBALS['_wp_actions'][ $hook ] ?? [] as $cb ) {
			$cb( ...$args );
		}
	}
	function add_action( string $hook, mixed $cb, int $priority = 10, int $accepted_args = 1 ): void {
		$GLOBALS['_wp_actions'][ $hook ][] = $cb;
		// Registration metadata is only recorded during plugin load (the
		// snapshot below); per-test registrations skip the bookkeeping.
		if ( ! empty( $GLOBALS['_wp_record_registrations'] ) ) {
			$GLOBALS['_wp_action_registrations'][ $hook ][] = [
				'callback'      => $cb,
				'priority'      => $priority,
				'accepted_args' => $accepted_args,
			];
		}
	}
	function apply_filters( string $hook, mixed $value, ...$args ): mixed {
		foreach ( $GLOBALS['_wp_actions'][ $hook ] ?? [] as $cb ) {
			$value = $cb( $value, ...$args );
		}
		return $value;
	}
	function add_filter( string $hook, mixed $cb, int $priority = 10, int $accepted_args = 1 ): void {
		add_action( $hook, $cb, $priority, $accepted_args );
	}
	function remove_action( string $hook, callable $cb, int $priority = 10 ): bool {
		$list  = $GLOBALS['_wp_actions'][ $hook ] ?? [];
		$keep  = [];
		$found = false;
		foreach ( $list as $registered ) {
			if ( $registered === $cb ) {
				$found = true;
				continue;
			}
			$keep[] = $registered;
		}
		$GLOBALS['_wp_actions'][ $hook ] = $keep;
		return $found;
	}
}

if ( ! function_exists( 'current_filter' ) ) {
	// Tests drive this via $GLOBALS['_wp_test_current_filter'].
	function current_filter(): string {
		return (string) ( $GLOBALS['_wp_test_current_filter'] ?? '' );
	}
}

// ── WordPress REST API Stubs ────────────────────────────────────────────────────

$GLOBALS['_wp_test_registered_routes'] = [];

if ( ! function_exists( 'register_rest_route' ) ) {
	function register_rest_route( $namespace, $route, $args = [] ) {
		$GLOBALS['_wp_test_registered_routes'][] = [
			'namespace' => $namespace,
			'route'     => $route,
			'args'      => $args,
		];
		return true;
	}
}

if ( ! function_exists( 'rest_url' ) ) {
	// Tests set $GLOBALS['_wp_test_rest_base'] to control the request's base.
	function rest_url( $path = '', $scheme = null ) {
		$base = $GLOBALS['_wp_test_rest_base'] ?? 'http://localhost/wp-json/';
		if ( 'https' === $scheme ) {
			$base = (string) preg_replace( '#^\w+:#', 'https:', $base );
		}
		// Filtered as core filters it, so a test can rewrite or blank the URL.
		return apply_filters( 'rest_url', $base . ltrim( $path, '/' ), $path, null, $scheme );
	}
}

if ( ! function_exists( 'wp_remote_post' ) ) {
	function wp_remote_post( $url, $args = [] ) {
		// Capture for tests; the final positional arg permits inspection.
		$GLOBALS['_test_outbound_posts'][] = [ 'url' => $url, 'args' => $args ];
		// Tests can short-circuit the response by setting this global.
		// Useful for exercising is_wp_error() branches in callers.
		if ( isset( $GLOBALS['_wp_test_remote_post_response'] ) ) {
			$resp = $GLOBALS['_wp_test_remote_post_response'];
			return is_callable( $resp ) ? $resp( $url, $args ) : $resp;
		}
		return [ 'response' => [ 'code' => 200 ] ];
	}
}

if ( ! function_exists( 'wp_remote_retrieve_response_code' ) ) {
	function wp_remote_retrieve_response_code( $response ) {
		return is_array( $response ) ? ( $response['response']['code'] ?? 0 ) : 0;
	}
}

if ( ! function_exists( 'wp_remote_retrieve_body' ) ) {
	function wp_remote_retrieve_body( $response ) {
		return is_array( $response ) ? ( $response['body'] ?? '' ) : '';
	}
}

if ( ! function_exists( 'wp_next_scheduled' ) ) {
	function wp_next_scheduled( $hook, $args = [] ) {
		return $GLOBALS['_wp_test_next_scheduled'] ?? false;
	}
}

if ( ! function_exists( 'wp_schedule_event' ) ) {
	function wp_schedule_event( $timestamp, $recurrence, $hook, $args = [], $wp_error = false ) {
		if ( isset( $GLOBALS['_wp_test_schedule_event_response'] ) ) {
			$resp = $GLOBALS['_wp_test_schedule_event_response'];
			return is_callable( $resp ) ? $resp( $timestamp, $recurrence, $hook, $args, $wp_error ) : $resp;
		}
		$GLOBALS['_wp_test_scheduled_events'][] = [
			'timestamp'  => $timestamp,
			'recurrence' => $recurrence,
			'hook'       => $hook,
			'args'       => $args,
		];
		return true;
	}
}

if ( ! function_exists( 'wp_clear_scheduled_hook' ) ) {
	function wp_clear_scheduled_hook( $hook, $args = [] ) {
		return true;
	}
}

if ( ! function_exists( 'wp_unschedule_event' ) ) {
	function wp_unschedule_event( $timestamp, $hook, $args = [] ) {
		$GLOBALS['_wp_test_unscheduled_events'][] = [
			'timestamp' => $timestamp,
			'hook'      => $hook,
			'args'      => $args,
		];
		return true;
	}
}

// ── Auth / capability stubs ───────────────────────────────────────────────────

if ( ! function_exists( 'current_user_can' ) ) {
	// A user with a row in $GLOBALS['_wp_test_user_caps'] holds those caps alone.
	function current_user_can( $cap ) {
		$own = $GLOBALS['_wp_test_user_caps'][ get_current_user_id() ] ?? null;
		return null !== $own ? ( $own[ $cap ] ?? false ) : ( $GLOBALS['_wp_test_current_user_can'][ $cap ] ?? false );
	}
}

// Roles live in $GLOBALS['_wp_test_roles'] as [ slug => [name, capabilities] ].
if ( ! class_exists( 'WP_Role' ) ) {
	class WP_Role {
		public $name;
		public $capabilities;
		public function __construct( $slug ) {
			$this->name         = $slug;
			$this->capabilities = $GLOBALS['_wp_test_roles'][ $slug ]['capabilities'] ?? [];
		}
		public function add_cap( $cap, $grant = true ) {
			$GLOBALS['_wp_test_roles'][ $this->name ]['capabilities'][ $cap ] = $grant;
			$this->capabilities[ $cap ] = $grant;
		}
		public function remove_cap( $cap ) {
			unset( $GLOBALS['_wp_test_roles'][ $this->name ]['capabilities'][ $cap ], $this->capabilities[ $cap ] );
		}
		public function has_cap( $cap ) {
			return ! empty( $this->capabilities[ $cap ] );
		}
	}
}

// $GLOBALS['wp_roles'] mirrors the same store, so Roles::current_map() can
// enumerate what already holds manage_options.
if ( ! class_exists( 'WP_Roles_Stub' ) ) {
	class WP_Roles_Stub {
		public function __get( $name ) {
			return 'roles' === $name ? ( $GLOBALS['_wp_test_roles'] ?? [] ) : null;
		}
		// Real WP_Roles has a plain public $roles; without __isset the
		// production `isset( $roles->roles )` is false for a magic getter.
		public function __isset( $name ) {
			return 'roles' === $name;
		}
	}
	$GLOBALS['wp_roles'] = new WP_Roles_Stub();
}

if ( ! function_exists( 'get_role' ) ) {
	function get_role( $slug ) {
		return isset( $GLOBALS['_wp_test_roles'][ $slug ] ) ? new WP_Role( $slug ) : null;
	}
}

if ( ! function_exists( 'add_role' ) ) {
	function add_role( $slug, $display, $caps = [] ) {
		// A managed host enforces its role set: a new role is reverted.
		if ( ! empty( $GLOBALS['_wp_test_managed_roles'] ) ) {
			return null;
		}
		if ( isset( $GLOBALS['_wp_test_roles'][ $slug ] ) ) {
			return null;
		}
		$GLOBALS['_wp_test_roles'][ $slug ] = [ 'name' => $display, 'capabilities' => $caps ];
		return new WP_Role( $slug );
	}
}

if ( ! function_exists( 'remove_role' ) ) {
	function remove_role( $slug ) {
		unset( $GLOBALS['_wp_test_roles'][ $slug ] );
	}
}

if ( ! function_exists( 'wp_verify_nonce' ) ) {
	function wp_verify_nonce( $nonce, $action ) {
		return ( $GLOBALS['_wp_test_valid_nonces'][ $action ] ?? null ) === $nonce ? 1 : false;
	}
}

if ( ! function_exists( 'get_current_user_id' ) ) {
	function get_current_user_id() {
		return $GLOBALS['_wp_test_current_user_id'] ?? 0;
	}
}

if ( ! function_exists( 'wp_set_current_user' ) ) {
	function wp_set_current_user( $id, $name = '' ) {
		$GLOBALS['_wp_test_current_user_id'] = (int) $id;
		return (object) [ 'ID' => (int) $id ];
	}
}

if ( ! function_exists( 'is_ssl' ) ) {
	// Core's own test: the HTTPS server variable, else port 443.
	function is_ssl(): bool {
		$https = \strtolower( (string) ( $_SERVER['HTTPS'] ?? '' ) );
		return 'on' === $https || '1' === $https || '443' === (string) ( $_SERVER['SERVER_PORT'] ?? '' );
	}
}

if ( ! class_exists( 'WP' ) ) {
	class WP {
		public $request = '';
	}
}

if ( ! function_exists( 'wp_get_current_user' ) ) {
	// A user with a row in $GLOBALS['_wp_test_user_logins'] signs in under it.
	function wp_get_current_user() {
		$id = get_current_user_id();
		return (object) [
			'ID'         => $id,
			'user_login' => $GLOBALS['_wp_test_user_logins'][ $id ] ?? $GLOBALS['_wp_test_current_user_login'] ?? '',
		];
	}
}

if ( ! function_exists( 'is_wp_error' ) ) {
	function is_wp_error( $thing ) {
		return $thing instanceof \WP_Error;
	}
}

// ── Transient + cache stubs ───────────────────────────────────────────────────

if ( ! function_exists( 'get_transient' ) ) {
	function get_transient( $key ) {
		$store = $GLOBALS['_wp_test_transients'] ?? [];
		if ( ! isset( $store[ $key ] ) ) {
			return false;
		}
		[ $value, $expires_at ] = $store[ $key ];
		if ( 0 !== $expires_at && time() >= $expires_at ) {
			unset( $GLOBALS['_wp_test_transients'][ $key ] );
			return false;
		}
		return $value;
	}
}

if ( ! function_exists( 'add_settings_error' ) ) {
	function add_settings_error( $setting, $code, $message, $type = 'error' ) {
		$GLOBALS['wp_settings_errors'][] = [
			'setting' => $setting,
			'code'    => $code,
			'message' => $message,
			'type'    => $type,
		];
	}
}

if ( ! function_exists( 'get_settings_errors' ) ) {
	function get_settings_errors( $setting = '', $sanitize = false ) {
		return $GLOBALS['wp_settings_errors'] ?? [];
	}
}

if ( ! function_exists( 'set_transient' ) ) {
	function set_transient( $key, $value, $expiration = 0 ) {
		$expires_at                              = $expiration > 0 ? time() + $expiration : 0;
		$GLOBALS['_wp_test_transients'][ $key ]  = [ $value, $expires_at ];
		return true;
	}
}

// ── User meta: one store per test, reset by TestCase::setUp() ─────────────────

if ( ! function_exists( 'get_user_meta' ) ) {
	function get_user_meta( $user_id, $key = '', $single = false ) {
		return $GLOBALS['_wp_user_meta'][ $user_id ][ $key ] ?? ( $single ? '' : [] );
	}
}
if ( ! function_exists( 'update_user_meta' ) ) {
	function update_user_meta( $user_id, $key, $value ) {
		$GLOBALS['_wp_user_meta'][ $user_id ][ $key ] = $value;
		return true;
	}
}
if ( ! function_exists( 'delete_user_meta' ) ) {
	function delete_user_meta( $user_id, $key ) {
		unset( $GLOBALS['_wp_user_meta'][ $user_id ][ $key ] );
		return true;
	}
}

// Each flush records `runtime` or its group; see wp-object-cache-stub.
if ( ! function_exists( 'wp_using_ext_object_cache' ) ) {
	function wp_using_ext_object_cache(): bool {
		return $GLOBALS['_wp_using_ext_object_cache'] ?? true;
	}
}
if ( ! function_exists( 'wp_cache_flush_runtime' ) ) {
	function wp_cache_flush_runtime(): bool {
		$GLOBALS['_wp_cache_flushes'][] = 'runtime';
		if ( isset( $GLOBALS['_wp_option_cache'] ) ) {
			$GLOBALS['_wp_option_cache'] = [];
			// Core's own cache has no shared tier: this IS wp_cache_flush().
			if ( ! wp_using_ext_object_cache() ) {
				$GLOBALS['_wp_option_shared'] = [];
			}
		}
		return true;
	}
}
if ( ! function_exists( 'wp_cache_flush_group' ) ) {
	function wp_cache_flush_group( string $group ): bool {
		$GLOBALS['_wp_cache_flushes'][] = $group;
		if ( 'options' === $group && isset( $GLOBALS['_wp_option_cache'] ) ) {
			$GLOBALS['_wp_option_cache']  = [];
			$GLOBALS['_wp_option_shared'] = [];
		}
		return true;
	}
}

// Note: wp_cache_set / wp_cache_get are intentionally NOT stubbed here.
// Spawn_Coordinator falls back to set_transient/get_transient when the object
// cache API is unavailable, and the cross-process persistence test exercises
// that fallback path. Tests can opt into object-cache simulation by defining
// these in their own setUp via runkit (not currently used).

// ── REST helpers ──────────────────────────────────────────────────────────────

if ( ! function_exists( 'rest_authorization_required_code' ) ) {
	function rest_authorization_required_code() {
		return 401;
	}
}

if ( ! function_exists( 'rest_sanitize_boolean' ) ) {
	// Body kept in lockstep with WP core: every string but 'false' and '0' is true.
	function rest_sanitize_boolean( mixed $value ): bool {
		if ( is_string( $value ) ) {
			$value = \strtolower( $value );
			if ( in_array( $value, [ 'false', '0' ], true ) ) {
				$value = false;
			}
		}
		return (bool) $value;
	}
}

if ( ! function_exists( 'sanitize_text_field' ) ) {
	/**
	 * Core's `_sanitize_text_fields( $str, false )`, step for step
	 * (wp-includes/formatting.php:5708-5747): invalid UTF-8 empties the value
	 * (`wp_check_invalid_utf8()`, :1127), a lone `<` is escaped
	 * (`wp_pre_kses_less_than()`, :5263) and tags with script and style bodies
	 * are stripped (`wp_strip_all_tags()`, :5600), `[\r\n\t ]+` folds to one
	 * space, then percent octets go. Every other control character, ESC and
	 * C1 included, is kept, because core keeps it.
	 *
	 * @param mixed $str The value.
	 * @return string The value as core sanitizes it, without the filter.
	 */
	function sanitize_text_field( mixed $str ): string {
		if ( \is_object( $str ) || \is_array( $str ) ) {
			return '';
		}
		$filtered = (string) $str;
		if ( ! \mb_check_encoding( $filtered, 'UTF-8' ) ) {
			return '';
		}
		if ( \str_contains( $filtered, '<' ) ) {
			$filtered = \preg_replace_callback(
				'%<[^>]*?((?=<)|>|$)%',
				static fn ( array $m ): string => \str_contains( $m[0], '>' ) ? $m[0] : \esc_html( $m[0] ),
				$filtered
			) ?? '';
			$filtered = \preg_replace( '@<(script|style)[^>]*?>.*?</\\1>@si', '', $filtered ) ?? '';
			$filtered = \trim( \strip_tags( $filtered ) );
			$filtered = \str_replace( "<\n", "&lt;\n", $filtered );
		}
		$filtered = \trim( \preg_replace( '/[\r\n\t ]+/', ' ', $filtered ) ?? '' );
		$found    = false;
		while ( \preg_match( '/%[a-f0-9]{2}/i', $filtered, $match ) ) {
			$filtered = \str_replace( $match[0], '', $filtered );
			$found    = true;
		}
		return $found ? \trim( \preg_replace( '/ +/', ' ', $filtered ) ?? '' ) : $filtered;
	}
}

if ( ! function_exists( 'ignore_user_abort' ) && ! function_exists( '\\ignore_user_abort' ) ) {
	// Built-in PHP function — no need to stub. Kept for symmetry.
}

if ( ! function_exists( 'register_activation_hook' ) ) {
	function register_activation_hook( $file, $callback ) {
		$GLOBALS['_wp_test_activation_hooks'][] = [ 'file' => $file, 'callback' => $callback ];
	}
}

if ( ! function_exists( 'register_deactivation_hook' ) ) {
	function register_deactivation_hook( $file, $callback ) {
		$GLOBALS['_wp_test_deactivation_hooks'][] = [ 'file' => $file, 'callback' => $callback ];
	}
}

if ( ! class_exists( 'WP_REST_Server' ) ) {
	class WP_REST_Server {
		const READABLE   = 'GET';
		const CREATABLE  = 'POST';
		const EDITABLE   = 'PUT, PATCH';
		const DELETABLE  = 'DELETE';
		const ALLMETHODS = 'GET, POST, PUT, PATCH, DELETE';
	}
}

if ( ! class_exists( 'WP_HTTP_Response' ) ) {
	class WP_HTTP_Response {
		public $data;
		public $status;
		public $headers = [];
		public function __construct( $data = null, $status = 200, $headers = [] ) {
			$this->data    = $data;
			$this->status  = $status;
			$this->headers = $headers;
		}
		public function get_data() {
			return $this->data;
		}
		public function get_status() {
			return $this->status;
		}
		public function get_headers() {
			return $this->headers;
		}
		public function header( $key, $value, $replace = true ) {
			$this->headers[ $key ] = $value;
		}
	}
}

if ( ! class_exists( 'WP_REST_Response' ) ) {
	class WP_REST_Response extends WP_HTTP_Response {
		public function set_status( $code ) {
			$this->status = $code;
		}
		public function set_data( $data ) {
			$this->data = $data;
		}
	}
}

if ( ! class_exists( 'WP_REST_Request' ) ) {
	class WP_REST_Request {
		private $params       = [];
		private $url_params   = [];
		private $query_params = [];
		private $body_params  = [];
		private $headers      = [];
		private $body         = '';
		private $method       = 'GET';
		private $route        = '';
		public function __construct( $method = 'GET', $route = '' ) {
			$this->method = $method;
			$this->route  = $route;
		}
		public function get_route() {
			return $this->route;
		}
		public function set_route( $route ) {
			$this->route = $route;
		}
		public function get_param( $key ) {
			return $this->get_params()[ $key ] ?? $this->url_params[ $key ] ?? null;
		}
		public function set_param( $key, $value ) {
			$this->params[ $key ] = $value;
		}
		// As core merges them: the query string loses to the body, JSON wins.
		public function get_params() {
			return \array_merge( $this->query_params, $this->body_params, $this->get_json_params() ?? [], $this->params );
		}
		public function set_query_params( array $params ): void {
			$this->query_params = $params;
		}
		public function get_query_params() {
			return $this->query_params;
		}
		public function set_body_params( array $params ): void {
			$this->body_params = $params;
		}
		public function get_body_params() {
			return $this->body_params;
		}
		// A JSON content type alone, as core reads the body.
		public function get_json_params() {
			if ( ! \str_contains( (string) ( $this->headers['content_type'] ?? '' ), 'json' ) ) {
				return null;
			}
			$json = \json_decode( $this->body, true );
			return \is_array( $json ) ? $json : null;
		}
		public function get_method() {
			return $this->method;
		}
		public function set_url_params( array $params ): void {
			$this->url_params = $params;
		}
		public function set_body( string $body ): void {
			$this->body = $body;
		}
		public function get_body(): string {
			return $this->body;
		}
		public function set_header( string $name, string $value ): void {
			// Real WP_REST_Request normalizes header keys to underscored
			// lowercase for get_header() lookup ('X-WP-Nonce' → 'x_wp_nonce').
			$this->headers[ \strtolower( \str_replace( '-', '_', $name ) ) ] = $value;
		}
		public function get_header( string $name ): ?string {
			return $this->headers[ \strtolower( \str_replace( '-', '_', $name ) ) ] ?? null;
		}
	}
}

if ( ! class_exists( 'WP_Error' ) ) {
	class WP_Error {
		private $code;
		private $message;
		private $error_data;
		public function __construct( $code = '', $message = '', $data = '' ) {
			$this->code       = $code;
			$this->message    = $message;
			$this->error_data = $data;
		}
		public function get_error_code() {
			return $this->code;
		}
		public function get_error_message() {
			return $this->message;
		}
		public function get_error_data() {
			return $this->error_data;
		}
	}
}

if ( ! function_exists( 'status_header' ) ) {
	// Track every status_header() emission so tests can assert on the
	// IPC-202 path of HTTP_In's dispatch(), which writes
	// `status_header(202)` directly, NOT through the status-header seam.
	$GLOBALS['_wp_test_status_headers'] = [];
	function status_header( int $code ): void {
		$GLOBALS['_wp_test_status_headers'][] = $code;
	}
}

// ── WP option / esc helpers — Config tests require these. ──────────────────

if ( ! function_exists( 'get_option' ) ) {
	// The `options` cache model comes from wp-object-cache-stub.php; see its docblock.
	$GLOBALS['_wp_options'] = [];
	function get_option( string $key, mixed $default = false ): mixed {
		// Test seam: lets a test simulate the production wpdb->query → query-filter
		// → Core::hook_start chain that real get_option triggers when alloptions
		// isn't cached. The hook fires before the option lookup, mirroring the
		// real recursion window.
		if ( isset( $GLOBALS['_test_get_option_hook'] ) ) {
			( $GLOBALS['_test_get_option_hook'] )( $key );
		}
		if ( ! isset( $GLOBALS['_wp_option_cache'] ) ) {
			return $GLOBALS['_wp_options'][ $key ] ?? $default;
		}
		$notoptions = wp_test_cache_read( 'notoptions' ) ?? [];
		if ( isset( $notoptions[ $key ] ) ) {
			return $default;
		}
		$alloptions = wp_test_cache_read( 'alloptions' );
		if ( null === $alloptions ) {
			$alloptions = \array_filter( $GLOBALS['_wp_options'], 'wp_test_option_autoloads', ARRAY_FILTER_USE_KEY );
			wp_test_cache_write( 'alloptions', $alloptions );
		}
		if ( \array_key_exists( $key, $alloptions ) ) {
			return $alloptions[ $key ];
		}
		$value = wp_test_cache_read( $key );
		if ( null !== $value ) {
			return $value;
		}
		if ( ! \array_key_exists( $key, $GLOBALS['_wp_options'] ) ) {
			$notoptions[ $key ] = true;
			wp_test_cache_write( 'notoptions', $notoptions );
			return $default;
		}
		wp_test_cache_write( $key, $GLOBALS['_wp_options'][ $key ] );
		return $GLOBALS['_wp_options'][ $key ];
	}
	// One cache entry: the runtime copy, else the shared tier copied down.
	function wp_test_cache_read( string $entry ): mixed {
		if ( \array_key_exists( $entry, $GLOBALS['_wp_option_cache'] ) ) {
			return $GLOBALS['_wp_option_cache'][ $entry ];
		}
		if ( \array_key_exists( $entry, $GLOBALS['_wp_option_shared'] ) ) {
			return $GLOBALS['_wp_option_cache'][ $entry ] = $GLOBALS['_wp_option_shared'][ $entry ];
		}
		return null;
	}
	// Store one cache entry in both tiers, as this process's own write does.
	function wp_test_cache_write( string $entry, mixed $value ): void {
		$GLOBALS['_wp_option_cache'][ $entry ]  = $value;
		$GLOBALS['_wp_option_shared'][ $entry ] = $value;
	}
	// Whether a row is autoloaded: core's default for a new row, unless written off.
	function wp_test_option_autoloads( string $key ): bool {
		return ! \in_array( $GLOBALS['_wp_option_autoload'][ $key ] ?? null, [ false, 'no', 'off', 'auto-off' ], true );
	}
	// Record a row and its flag, then land it in each named tier as core does.
	// `null` keeps an existing row's flag, as core does.
	function wp_test_store_option( array $tiers, string $key, mixed $value, $autoload ): void {
		$GLOBALS['_wp_options'][ $key ] = $value;
		if ( null !== $autoload || ! \array_key_exists( $key, $GLOBALS['_wp_option_autoload'] ) ) {
			$GLOBALS['_wp_option_autoload'][ $key ] = $autoload;
		}
		foreach ( $tiers as $tier ) {
			$cache = &$GLOBALS[ $tier ];
			unset( $cache['notoptions'][ $key ] );
			if ( wp_test_option_autoloads( $key ) ) {
				unset( $cache[ $key ] );
				if ( isset( $cache['alloptions'] ) ) {
					$cache['alloptions'][ $key ] = $value;
				}
			} else {
				unset( $cache['alloptions'][ $key ] );
				$cache[ $key ] = $value;
			}
			unset( $cache );
		}
	}
	// The tiers this process's own write lands in: none until the model is on.
	function wp_test_own_tiers(): array {
		return isset( $GLOBALS['_wp_option_cache'] ) ? [ '_wp_option_cache', '_wp_option_shared' ] : [];
	}
	// Another process's `update_option()`: the database and the shared tier.
	function wp_test_write_elsewhere( string $key, mixed $value, $autoload = null ): void {
		wp_test_store_option( [ '_wp_option_shared' ], $key, $value, $autoload );
	}
	// Drop a row, then its entries from each named tier as core does.
	function wp_test_unstore_option( array $tiers, string $key ): void {
		unset( $GLOBALS['_wp_options'][ $key ], $GLOBALS['_wp_option_autoload'][ $key ] );
		foreach ( $tiers as $tier ) {
			unset( $GLOBALS[ $tier ]['alloptions'][ $key ], $GLOBALS[ $tier ][ $key ] );
		}
	}
	// Another process's `delete_option()`: the database and the shared tier.
	function wp_test_delete_elsewhere( string $key ): void {
		wp_test_unstore_option( [ '_wp_option_shared' ], $key );
	}
	$GLOBALS['_wp_option_autoload'] = [];
	function update_option( string $key, mixed $value, $autoload = null ): bool {
		// Test seam: a key listed here is refused, as a failed DB write is.
		if ( isset( $GLOBALS['_test_refused_option_writes'][ $key ] ) ) {
			return false;
		}
		$existed = \array_key_exists( $key, $GLOBALS['_wp_options'] );
		$old     = $GLOBALS['_wp_options'][ $key ] ?? false;
		wp_test_store_option( wp_test_own_tiers(), $key, $value, $autoload );
		// Opt-in seam: real WP fires add_option/update_option on a write so the
		// Settings_Event_Writer watcher runs. Off by default (other tests rely
		// on the silent shim); a test sets the flag to exercise the watcher path.
		if ( ! empty( $GLOBALS['_test_fire_option_actions'] ) ) {
			if ( $existed ) {
				do_action( 'update_option', $key, $old, $value );
			} else {
				do_action( 'add_option', $key, $value );
			}
		}
		return true;
	}
	// Core's add_option(): a row that already exists is left alone.
	function add_option( string $key, mixed $value = '', string $deprecated = '', $autoload = null ): bool {
		if ( \array_key_exists( $key, $GLOBALS['_wp_options'] ) ) {
			return false;
		}
		return update_option( $key, $value, $autoload );
	}
	function delete_option( string $key ): bool {
		$existed = \array_key_exists( $key, $GLOBALS['_wp_options'] );
		wp_test_unstore_option( wp_test_own_tiers(), $key );
		if ( $existed && ! empty( $GLOBALS['_test_fire_option_actions'] ) ) {
			do_action( 'delete_option', $key );
		}
		return true;
	}
	// WP 6.4+ bulk option-cache primer. Records the primed option names so tests
	// can assert the overlay batches its reads into one call (a no-op for the
	// array-backed get_option stub above — it just records intent).
	$GLOBALS['_wp_primed_options'] = [];
	function wp_prime_option_caches( array $options ): void {
		$GLOBALS['_wp_primed_options'] = array_merge( $GLOBALS['_wp_primed_options'], $options );
	}
}

if ( ! function_exists( 'home_url' ) ) {
	function home_url( string $path = '' ): string {
		return ( $GLOBALS['_wp_test_home_url'] ?? 'https://test.example' ) . $path;
	}
}

if ( ! function_exists( 'wp_parse_url' ) ) {
	function wp_parse_url( string $url, int $component = -1 ) {
		return parse_url( $url, $component );
	}
}

if ( ! function_exists( 'wp_salt' ) ) {
	function wp_salt( string $scheme = 'auth' ): string {
		return 'TEST_SALT_FOR_' . $scheme;
	}
}

if ( ! function_exists( 'esc_url_raw' ) ) {
	function esc_url_raw( string $url ): string {
		return \filter_var( $url, FILTER_SANITIZE_URL ) ?: '';
	}
}

if ( ! function_exists( 'esc_html' ) ) {
	function esc_html( string $value ): string {
		return \htmlspecialchars( $value, ENT_QUOTES, 'UTF-8' );
	}
}

// i18n passthrough — matches production, where `__` is always present when a
// plugin file runs; guards any test code that reaches `__` outside its own stub.
if ( ! function_exists( '__' ) ) {
	function __( string $text, string $domain = 'default' ): string {
		return $text;
	}
}

if ( ! function_exists( 'wp_unslash' ) ) {
	function wp_unslash( mixed $value ): mixed {
		if ( \is_string( $value ) ) {
			return \stripslashes( $value );
		}
		return $value;
	}
}

// The bundled example plugin file gates its admin-hook registration on
// is_admin() at file scope, and its enqueue site builds asset URLs via
// plugins_url(); stub both so the Examples suite can load + drive them.
if ( ! function_exists( 'is_admin' ) ) {
	function is_admin(): bool {
		return true;
	}
}
if ( ! function_exists( 'plugins_url' ) ) {
	function plugins_url( string $path = '', string $plugin = '' ): string {
		return 'http://example.test/wp-content/plugins/' . \basename( \dirname( $plugin ) ) . '/' . \ltrim( $path, '/' );
	}
}

if ( ! function_exists( 'wp_json_encode' ) ) {
	function wp_json_encode( $data, $options = 0, $depth = 512 ) {
		return \json_encode( $data, $options, $depth );
	}
}

// WP Settings-API / admin-form / escaping / i18n stubs shared by every suite.
// The recorder stubs write their arguments into globals; assertions read those
// globals. Per-file stub copies are forbidden going forward — a local copy hides
// a missing-stub failure from sibling suites (a suite run in isolation would
// fatal on a stub that only another file happened to define).
if ( ! function_exists( 'register_setting' ) ) {
	function register_setting( string $group, string $option, array $args = [] ): void {
		$GLOBALS['_registered_settings'][ $option ] = [
			'group' => $group,
			'args'  => $args,
		];
	}
}
if ( ! function_exists( 'add_settings_section' ) ) {
	function add_settings_section( string $id, string $title, callable $cb, string $page ): void {
		$GLOBALS['_registered_sections'][ $id ] = [
			'title'    => $title,
			'callback' => $cb,
			'page'     => $page,
		];
	}
}
if ( ! function_exists( 'add_settings_field' ) ) {
	function add_settings_field( string $id, string $title, callable $cb, string $page, string $section ): void {
		$GLOBALS['_registered_fields'][ $id ] = [
			'title'    => $title,
			'callback' => $cb,
			'page'     => $page,
			'section'  => $section,
		];
	}
}
if ( ! function_exists( 'settings_fields' ) ) {
	function settings_fields( string $group ): void {
		echo '<input type="hidden" name="option_page" value="' . \htmlspecialchars( $group, ENT_QUOTES ) . '" />';
	}
}
if ( ! function_exists( 'do_settings_sections' ) ) {
	function do_settings_sections( string $page ): void {
		echo '<!-- do_settings_sections:' . \htmlspecialchars( $page, ENT_QUOTES ) . ' -->';
	}
}
if ( ! function_exists( 'submit_button' ) ) {
	function submit_button( string $text = 'Save', string $type = 'primary', string $name = 'submit', bool $wrap = true ): void {
		echo '<input type="submit" />';
	}
}
if ( ! function_exists( 'wp_nonce_field' ) ) {
	function wp_nonce_field( string $action, string $name ): void {
		echo '<input type="hidden" name="' . \htmlspecialchars( $name, ENT_QUOTES ) . '" value="' . \htmlspecialchars( ( $GLOBALS['_wp_test_valid_nonces'][ $action ] ?? '' ), ENT_QUOTES ) . '" />';
	}
}
if ( ! function_exists( 'admin_url' ) ) {
	function admin_url( string $path = '' ): string {
		return 'http://localhost/wp-admin/' . \ltrim( $path, '/' );
	}
}
if ( ! function_exists( 'add_query_arg' ) ) {
	function add_query_arg( array $args, string $url ): string {
		$sep = false === \strpos( $url, '?' ) ? '?' : '&';
		$kv  = [];
		foreach ( $args as $k => $v ) {
			$kv[] = \rawurlencode( (string) $k ) . '=' . \rawurlencode( (string) $v );
		}
		return $url . $sep . \implode( '&', $kv );
	}
}
if ( ! function_exists( 'wp_safe_redirect' ) ) {
	// Redirect-then-exit short-circuits the test runner. Throw a sentinel
	// exception instead so each test can catch it explicitly.
	function wp_safe_redirect( string $url ): void {
		$GLOBALS['_last_redirect'] = $url;
		throw new \Newspack_Nodes\Tests\Helpers\RedirectException( $url );
	}
}
if ( ! function_exists( 'wp_redirect' ) ) {
	// The same sentinel as wp_safe_redirect(), for a redirect to any host.
	function wp_redirect( string $location, int $status = 302 ): bool {
		$GLOBALS['_last_redirect'] = $location;
		throw new \Newspack_Nodes\Tests\Helpers\RedirectException( $location );
	}
}
if ( ! function_exists( 'wp_sanitize_redirect' ) ) {
	// Core's: spaces and UTF-8 percent-encoded, every other unlisted byte dropped.
	function wp_sanitize_redirect( string $location ): string {
		$location = \str_replace( ' ', '%20', $location );
		$utf8     = '/((?:[\xC2-\xDF][\x80-\xBF]|\xE0[\xA0-\xBF][\x80-\xBF]|[\xE1-\xEC][\x80-\xBF]{2}|\xED[\x80-\x9F][\x80-\xBF]|[\xEE-\xEF][\x80-\xBF]{2}|\xF0[\x90-\xBF][\x80-\xBF]{2}|[\xF1-\xF3][\x80-\xBF]{3}|\xF4[\x80-\x8F][\x80-\xBF]{2}){1,40})/';
		$location = (string) \preg_replace_callback( $utf8, static fn ( array $m ): string => \urlencode( $m[0] ), $location );
		$location = (string) \preg_replace( '|[^a-z0-9-~+_.?#=&;,/:%!*\[\]()@]|i', '', $location );
		$location = (string) \preg_replace( '/[\x00-\x08\x0B\x0C\x0E-\x1F]/', '', $location );
		$location = (string) \preg_replace( '/\\\\+0+/', '', $location );
		do {
			$before   = $location;
			$location = \str_replace( [ '%0d', '%0a', '%0D', '%0A' ], '', $location );
		} while ( $before !== $location );
		return $location;
	}
}
if ( ! function_exists( 'get_bloginfo' ) ) {
	function get_bloginfo( string $show = '' ): string {
		return 'name' === $show ? (string) ( $GLOBALS['_wp_test_blogname'] ?? 'Test Site' ) : '';
	}
}
if ( ! function_exists( 'wp_die' ) ) {
	function wp_die( string $message ): void {
		throw new \RuntimeException( 'wp_die: ' . $message );
	}
}
if ( ! function_exists( 'add_options_page' ) ) {
	function add_options_page( string $page_title, string $menu_title, string $cap, string $slug, callable $cb ): string {
		$GLOBALS['_options_pages'][ $slug ] = [
			'page_title' => $page_title,
			'menu_title' => $menu_title,
			'capability' => $cap,
			'callback'   => $cb,
		];
		return 'settings_page_' . $slug;
	}
}
if ( ! function_exists( 'add_menu_page' ) ) {
	function add_menu_page(
		string $page_title,
		string $menu_title,
		string $cap,
		string $slug,
		callable $cb,
		string $icon = '',
		?int $position = null
	): string {
		$GLOBALS['_admin_menu_pages'][ $slug ] = [
			'page_title' => $page_title,
			'menu_title' => $menu_title,
			'capability' => $cap,
			'callback'   => $cb,
			'icon'       => $icon,
			'position'   => $position,
		];
		return 'toplevel_page_' . $slug;
	}
}
if ( ! function_exists( 'add_submenu_page' ) ) {
	function add_submenu_page(
		string $parent_slug,
		string $page_title,
		string $menu_title,
		string $cap,
		string $slug,
		callable $cb
	): string {
		$GLOBALS['_admin_submenu_pages'][ $slug ] = [
			'parent_slug' => $parent_slug,
			'page_title'  => $page_title,
			'menu_title'  => $menu_title,
			'capability'  => $cap,
			'callback'    => $cb,
		];
		return $parent_slug . '_page_' . $slug;
	}
}
if ( ! function_exists( 'wp_enqueue_script' ) ) {
	function wp_enqueue_script(
		string $handle,
		string $src = '',
		array $deps = [],
		$ver = false,
		bool $in_footer = false
	): void {
		$GLOBALS['_enqueued_scripts'][ $handle ] = [
			'src'       => $src,
			'deps'      => $deps,
			'version'   => $ver,
			'in_footer' => $in_footer,
		];
	}
}
if ( ! function_exists( 'wp_register_script' ) ) {
	function wp_register_script( string $handle, $src = '', array $deps = [], $ver = false, $args = [] ): bool {
		$GLOBALS['_registered_scripts'][ $handle ] = [
			'src'     => $src,
			'deps'    => $deps,
			'version' => $ver,
		];
		return true;
	}
}
if ( ! function_exists( 'wp_script_is' ) ) {
	// `registered` reads wp_register_script(); any other list reads the handles
	// a test marks in $GLOBALS['_wp_test_enqueued_handles'].
	function wp_script_is( string $handle, string $list = 'enqueued' ): bool {
		if ( 'registered' === $list ) {
			return isset( $GLOBALS['_registered_scripts'][ $handle ] );
		}
		return ! empty( $GLOBALS['_wp_test_enqueued_handles'][ $handle ] );
	}
}
if ( ! function_exists( 'wp_enqueue_style' ) ) {
	function wp_enqueue_style(
		string $handle,
		string $src = '',
		array $deps = [],
		$ver = false
	): void {
		$GLOBALS['_enqueued_styles'][ $handle ] = [
			'src'     => $src,
			'deps'    => $deps,
			'version' => $ver,
		];
	}
}
if ( ! function_exists( 'wp_register_style' ) ) {
	function wp_register_style(
		string $handle,
		string $src = '',
		array $deps = [],
		$ver = false
	): bool {
		$GLOBALS['_registered_styles'][ $handle ] = [
			'src'     => $src,
			'deps'    => $deps,
			'version' => $ver,
		];
		$GLOBALS['_wp_register_style_calls'][ $handle ] =
			( $GLOBALS['_wp_register_style_calls'][ $handle ] ?? 0 ) + 1;
		return true;
	}
}
if ( ! function_exists( 'wp_style_is' ) ) {
	function wp_style_is( string $handle, string $status = 'enqueued' ): bool {
		if ( 'registered' === $status ) {
			return isset( $GLOBALS['_registered_styles'][ $handle ] );
		}
		return isset( $GLOBALS['_enqueued_styles'][ $handle ] );
	}
}
if ( ! function_exists( 'wp_shim_localized' ) ) {
	/**
	 * The data as `WP_Scripts::localize()` hands it to the browser: every
	 * top-level scalar a string, its HTML entities decoded; arrays untouched.
	 * Every `wp_localize_script()` double records through it.
	 *
	 * @param array<string,mixed> $l10n The data a caller localized.
	 * @return array<string,mixed>
	 */
	function wp_shim_localized( array $l10n ): array {
		foreach ( $l10n as $key => $value ) {
			if ( is_scalar( $value ) ) {
				$l10n[ $key ] = html_entity_decode( (string) $value, ENT_QUOTES, 'UTF-8' );
			}
		}
		return $l10n;
	}
}
if ( ! function_exists( 'wp_localize_script' ) ) {
	function wp_localize_script( string $handle, string $object_name, array $data ): bool {
		$GLOBALS['_localized_scripts'][ $handle ] = [
			'object_name' => $object_name,
			'data'        => wp_shim_localized( $data ),
		];
		return true;
	}
}
if ( ! function_exists( 'wp_style_add_data' ) ) {
	function wp_style_add_data( string $handle, string $key, $value ): bool {
		$GLOBALS['_style_data'][ $handle ][ $key ] = $value;
		return true;
	}
}
// @longform The block-editor half of the WP API, for `Block_Editor_Bootstrap`.
// Each recorder writes a global that `wp_shim_reset_block_editor()` clears;
// `wp_add_inline_script()` keeps every call as `[ handle, data, position ]`.
if ( ! function_exists( '__return_true' ) ) {
	function __return_true(): bool {
		return true;
	}
}
if ( ! function_exists( 'wp_add_inline_script' ) ) {
	function wp_add_inline_script( string $handle, string $data, string $position = 'after' ): bool {
		$GLOBALS['_inline_scripts'][] = [ $handle, $data, $position ];
		return true;
	}
}
if ( ! class_exists( 'WP_Block_Editor_Context' ) ) {
	class WP_Block_Editor_Context {
		public string $name;

		public function __construct( array $settings = [] ) {
			$this->name = $settings['name'];
		}
	}
}
if ( ! function_exists( 'get_block_categories' ) ) {
	// As core: the categories pass through `block_categories_all`.
	function get_block_categories( WP_Block_Editor_Context $context ): array {
		return apply_filters( 'block_categories_all', [ [ 'slug' => 'for-' . $context->name ] ], $context );
	}
}
if ( ! function_exists( 'get_block_editor_server_block_settings' ) ) {
	function get_block_editor_server_block_settings(): array {
		return $GLOBALS['_wp_test_server_block_settings'];
	}
}
if ( ! function_exists( 'wp_tinymce_inline_scripts' ) ) {
	// As core: `wpEditorL10n`, inline before `wp-block-library`.
	function wp_tinymce_inline_scripts(): void {
		wp_add_inline_script( 'wp-block-library', 'window.wpEditorL10n = {};', 'before' );
	}
}
if ( ! function_exists( 'wp_editor' ) ) {
	// @longform As core: it loads `_WP_Editors` itself and marks `dashicons`
	// done. It throws what a test seeds.
	function wp_editor( string $content, string $editor_id, array $settings = [] ): void {
		if ( ! class_exists( '_WP_Editors', false ) ) {
			// phpcs:ignore Generic.Files.OneObjectStructurePerFile
			class _WP_Editors {
				public static function enqueue_default_editor(): void {
					$GLOBALS['_wp_test_default_editor'] = true;
				}
			}
		}
		$GLOBALS['_wp_test_wp_editor'][] = $editor_id;
		$GLOBALS['wp_styles']->done[]    = 'dashicons';
		echo '<textarea id="' . $editor_id . '"></textarea>';
		if ( null !== $GLOBALS['_wp_test_wp_editor_throws'] ) {
			throw $GLOBALS['_wp_test_wp_editor_throws'];
		}
	}
}
if ( ! class_exists( 'WP_Styles' ) ) {
	class WP_Styles {
		/** @var string[] */
		public $done = [];
	}
}
if ( ! class_exists( 'WP_Block_Type_Registry' ) ) {
	class WP_Block_Type_Registry {
		public static function get_instance(): self {
			return new self();
		}

		public function get_all_registered(): array {
			return $GLOBALS['_wp_test_block_types'];
		}
	}
}
if ( ! function_exists( 'wp_shim_reset_block_editor' ) ) {
	/**
	 * Clear every block-editor recorder: no inline scripts, no `wp_editor()`
	 * call or seeded throw, no server block settings or block types, and a
	 * fresh `$wp_styles` with nothing done.
	 */
	function wp_shim_reset_block_editor(): void {
		$GLOBALS['_inline_scripts']                 = [];
		$GLOBALS['_wp_test_wp_editor']              = [];
		$GLOBALS['_wp_test_wp_editor_throws']       = null;
		$GLOBALS['_wp_test_default_editor']         = false;
		$GLOBALS['_wp_test_server_block_settings']  = [];
		$GLOBALS['_wp_test_block_types']            = [];
		$GLOBALS['wp_styles']                       = new WP_Styles();
	}
}
wp_shim_reset_block_editor();

if ( ! function_exists( 'wp_create_nonce' ) ) {
	function wp_create_nonce( string $action ): string {
		return 'nonce_' . \substr( \md5( $action ), 0, 10 );
	}
}
if ( ! function_exists( 'esc_textarea' ) ) {
	function esc_textarea( $v ): string {
		return \htmlspecialchars( (string) $v, ENT_QUOTES, 'UTF-8' );
	}
}
if ( ! function_exists( 'esc_attr' ) ) {
	// As core: an entity is not encoded twice, and invalid UTF-8 escapes to ''.
	function esc_attr( $v ): string {
		return \htmlspecialchars( (string) $v, ENT_QUOTES, 'UTF-8', false );
	}
}
if ( ! function_exists( 'esc_html__' ) ) {
	function esc_html__( string $v, string $domain = '' ): string {
		return \htmlspecialchars( $v, ENT_QUOTES, 'UTF-8' );
	}
}
if ( ! function_exists( 'esc_html_e' ) ) {
	function esc_html_e( string $v, string $domain = '' ): void {
		echo \htmlspecialchars( $v, ENT_QUOTES, 'UTF-8' );
	}
}
if ( ! function_exists( 'esc_attr__' ) ) {
	function esc_attr__( string $v, string $domain = '' ): string {
		return \htmlspecialchars( $v, ENT_QUOTES, 'UTF-8' );
	}
}
if ( ! function_exists( 'esc_attr_e' ) ) {
	function esc_attr_e( string $v, string $domain = '' ): void {
		echo \htmlspecialchars( $v, ENT_QUOTES, 'UTF-8' );
	}
}
if ( ! function_exists( 'esc_url' ) ) {
	function esc_url( string $v ): string {
		return $v;
	}
}
if ( ! function_exists( 'esc_js' ) ) {
	function esc_js( string $v ): string {
		return \str_replace( [ "'", '"', '<', '>' ], [ "\\'", '\\"', '\\u003c', '\\u003e' ], $v );
	}
}
if ( ! function_exists( 'checked' ) ) {
	function checked( $checked, $current = true ): string {
		$out = (string) $checked === (string) $current ? ' checked="checked"' : '';
		echo $out;
		return $out;
	}
}
if ( ! function_exists( 'absint' ) ) {
	function absint( $v ): int {
		return \abs( (int) $v );
	}
}

// @longform The user half of the WP API, for `wp nodes hub-user`: a store of
// users keyed by login, a `set_role()` that REPLACES rather than adds (the
// command's least-privilege claim rests on that), and an application-password
// issuer that hands back a plaintext password exactly once, as the real one
// does. Tests read `$GLOBALS['_wp_test_users']` to assert what was created.
if ( ! class_exists( 'WP_User_Stub' ) ) {
	class WP_User_Stub {
		public int $ID;
		public string $user_login;

		public function __construct( int $id, string $login ) {
			$this->ID         = $id;
			$this->user_login = $login;
		}

		/**
		 * Sole role, as `set_role()` is in WordPress: it replaces the whole
		 * capability map. `WP_User::get_role_caps()` then derives `roles` by
		 * filtering that map through `WP_Roles::is_role()`, so a role the host
		 * does not carry leaves the user with no roles and no capabilities.
		 */
		public function set_role( string $role ): void {
			$user          = &$GLOBALS['_wp_test_users'][ $this->user_login ];
			$user['caps']  = [];
			$user['roles'] = null === \get_role( $role ) ? [] : [ $role ];
		}

		/** A user capability: this user's own meta, never a WP_Roles lookup. */
		public function add_cap( string $cap, bool $grant = true ): void {
			$GLOBALS['_wp_test_users'][ $this->user_login ]['caps'][ $cap ] = $grant;
		}
	}
}

if ( ! function_exists( 'wp_insert_user' ) ) {
	function wp_insert_user( array $args ) {
		if ( ! empty( $GLOBALS['_wp_test_insert_user_error'] ) ) {
			return new WP_Error( 'user_login_invalid', 'Sorry, that username is not allowed.' );
		}
		$login = (string) ( $args['user_login'] ?? '' );
		if ( '' === $login ) {
			return new WP_Error( 'empty_user_login', 'Cannot create a user with an empty login name.' );
		}
		if ( isset( $GLOBALS['_wp_test_users'][ $login ] ) ) {
			return new WP_Error( 'existing_user_login', 'Sorry, that username already exists!' );
		}
		$id   = 1 + \count( $GLOBALS['_wp_test_users'] ?? [] );
		$role = (string) ( $args['role'] ?? '' );
		$GLOBALS['_wp_test_users'][ $login ] = [
			'ID'    => $id,
			'email' => (string) ( $args['user_email'] ?? '' ),
			'caps'  => [],
			'roles' => null === \get_role( $role ) ? [] : [ $role ],
		];
		return $id;
	}
}

if ( ! function_exists( 'get_user_by' ) ) {
	function get_user_by( string $field, $value ) {
		// A user created and then unreadable is the branch a caller cannot
		// provoke but must still handle; this is how a test provokes it.
		if ( ! empty( $GLOBALS['_wp_test_unreadable_user'] ) && 'id' === $field ) {
			return false;
		}
		foreach ( $GLOBALS['_wp_test_users'] ?? [] as $login => $user ) {
			$hit = 'id' === $field ? $user['ID'] === (int) $value : $login === $value;
			if ( $hit ) {
				return new WP_User_Stub( $user['ID'], $login );
			}
		}
		return false;
	}
}

if ( ! function_exists( 'wp_generate_password' ) ) {
	function wp_generate_password( int $length = 12, bool $special = true, bool $extra = false ): string {
		return \str_repeat( 'x', $length );
	}
}

if ( ! class_exists( 'WP_Application_Passwords' ) ) {
	class WP_Application_Passwords {
		/** @return array{0:string,1:array<string,mixed>}|WP_Error */
		public static function create_new_application_password( int $user_id, array $args ) {
			if ( ! empty( $GLOBALS['_wp_test_app_password_error'] ) ) {
				return new WP_Error( 'application_passwords_disabled', 'Application passwords are not available.' );
			}
			$GLOBALS['_wp_test_app_passwords'][] = [ 'user' => $user_id, 'name' => (string) ( $args['name'] ?? '' ) ];
			return [ 'shown-once-password', [ 'name' => (string) ( $args['name'] ?? '' ) ] ];
		}
	}
}
