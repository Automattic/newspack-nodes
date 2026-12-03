#!/usr/bin/env bash
#
# test-make-pot.sh — tests for the TypeScript-aware make-pot wrapper.
#
# A fixture plugin under build/, which the container sees through /services,
# holds a translated string in a .ts file, a .tsx file and a .js file. Each
# TypeScript string sits below types that stripping removes, so it would move
# up without retainLines. The wrapper runs WP-CLI in the plugin's container,
# so the harness skips when that container is not running.

set -u
cd "$( dirname "$0" )" || exit 2
scripts="$( pwd )"

HOST="$( hostname -s )"
container="${HOST}-pyrobase1-1"
names="$( docker ps --format '{{.Names}}' 2>/dev/null )" || names=''
if ! grep -qxF "$container" <<<"$names"; then
	echo "- skipped: ${container} is not running, and make-pot needs its WP-CLI"
	exit 0
fi

# shellcheck disable=SC2016 # PUB_ID expands in the container.
user="$( docker exec "$container" sh -c 'printf %s "${PUB_ID:-}"' )"
slug="make-pot-fixture-q7"
mkdir -p ../build
fixture="$( cd "$( mktemp -d ../build/make-pot-test.XXXXXX )" && pwd )"
made=(
	"$fixture/scripts/pre-push.local"
	"$fixture/src/lantern.ts"
	"$fixture/src/heron.tsx"
	"$fixture/src/kiln.js"
	"$fixture/src/gate.ts"
	"$fixture/src/__tests__/moth.test.ts"
	"$fixture/src/__tests__/wren.test.js"
	"$fixture/src/__tests__/fixtures/wren/block.json"
	"$fixture/languages/${slug}.pot"
	"$fixture/out"
)
# shellcheck disable=SC2329 # The EXIT trap runs it.
cleanup() {
	local f
	for f in "${made[@]}"; do
		rm -f "$f"
	done
	rmdir "$fixture/src/__tests__/fixtures/wren" "$fixture/src/__tests__/fixtures" \
		"$fixture/src/__tests__" "$fixture/src" "$fixture/scripts" \
		"$fixture/languages" "$fixture/build" "$fixture" 2>/dev/null
}
trap cleanup EXIT
fail=0

mkdir -p "$fixture/scripts" "$fixture/src/__tests__/fixtures/wren"
cat > "$fixture/scripts/pre-push.local" <<LOCAL
# shellcheck shell=bash
# shellcheck disable=SC2034
{
	readonly PLUGIN_SLUG="${slug}"
	readonly CONTAINER="\${HOST}-pyrobase1-1"
}
LOCAL

cat > "$fixture/src/lantern.ts" <<'TS'
import { __ } from '@wordpress/i18n';

interface Lantern {
	wick: string;
	oil: number;
}

type Ember = Lantern & { glow: boolean };

export const label = ( lantern: Ember ): string =>
	lantern.wick + __( 'Quartz lantern ninety-one', 'make-pot-fixture-q7' );
TS

cat > "$fixture/src/heron.tsx" <<'TSX'
import { __ } from '@wordpress/i18n';

type Props = {
	tone: string;
	depth: number;
};

export function Heron( { tone }: Props ) {
	return (
		<p title={ tone }>
			{ __( 'Cobalt heron eleven', 'make-pot-fixture-q7' ) }
		</p>
	);
}
TSX

cat > "$fixture/src/kiln.js" <<'JS'
import { __ } from '@wordpress/i18n';

export const kiln = () => __( 'Saffron kiln seven', 'make-pot-fixture-q7' );

export const gate = () => __( 'Vermilion gate three', 'make-pot-fixture-q7' );
JS

cat > "$fixture/src/gate.ts" <<'TS'
import { __ } from '@wordpress/i18n';

type Hinge = { creak: number };

export const gate = ( hinge: Hinge ): string =>
	__( 'Vermilion gate three', 'make-pot-fixture-q7' ) + hinge.creak;
TS

cat > "$fixture/src/__tests__/moth.test.ts" <<'TS'
import { __ } from '@wordpress/i18n';

const moth: string = __( 'Umber moth forty', 'make-pot-fixture-q7' );
TS

cat > "$fixture/src/__tests__/wren.test.js" <<'JS'
import { __ } from '@wordpress/i18n';

export const wren = () => __( 'Ochre wren twelve', 'make-pot-fixture-q7' );
JS

cat > "$fixture/src/__tests__/fixtures/wren/block.json" <<'JSON'
{
	"apiVersion": 3,
	"name": "make-pot-fixture-q7/wren",
	"title": "Slate wren card",
	"textdomain": "make-pot-fixture-q7"
}
JSON

# check LABEL ACTUAL EXPECTED
check() {
	if [[ "$2" == "$3" ]]; then
		echo "✓ $1"
	else
		echo "✗ $1: expected '$3', got '$2'"
		fail=1
	fi
}

# refs MSGID — the references of the entry carrying MSGID, sorted, one line.
refs() {
	awk -v id="msgid \"$1\"" '
		/^#: / { for ( i = 2; i <= NF; i++ ) r = r $i "\n"; next }
		$0 == id { printf "%s", r; exit }
		/^$/ { r = "" }
	' "$fixture/languages/${slug}.pot" | sort | paste -sd ' ' -
}

# The container lists build/ once, so the staging dir appears after a listing.
mkdir -p "$fixture/build"
docker exec -u "$user" "$container" ls "/services/${fixture#*/services/}/build" >/dev/null

( cd "$fixture" && node "$scripts/make-pot.mjs" >"$fixture/out" 2>&1 )
status=$?
check "make-pot exits 0" "$status" 0
[[ "$status" -eq 0 ]] || sed 's/^/    /' "$fixture/out"

pot="$fixture/languages/${slug}.pot"
check "the .pot lands in languages/" "$( [[ -f "$pot" ]] && echo yes )" yes
check "a .ts string names its source path and line" \
	"$( refs 'Quartz lantern ninety-one' )" "src/lantern.ts:11"
check "a .tsx string names its source path and line" \
	"$( refs 'Cobalt heron eleven' )" "src/heron.tsx:11"
check "a .js string keeps the reference WP-CLI wrote" \
	"$( refs 'Saffron kiln seven' )" "src/kiln.js:3"
check "a string in a .ts and a .js file keeps both references" \
	"$( refs 'Vermilion gate three' )" "src/gate.ts:6 src/kiln.js:5"
check "a string under __tests__ stays out" \
	"$( grep -c 'Umber moth forty' "$pot" 2>/dev/null )" 0
check "a .js string under __tests__ stays out" \
	"$( grep -c 'Ochre wren twelve' "$pot" 2>/dev/null )" 0
check "a block.json under __tests__ stays out" \
	"$( grep -c 'Slate wren card' "$pot" 2>/dev/null )" 0
check "no reference names the staging tree" \
	"$( grep -c '^#: build/' "$pot" 2>/dev/null )" 0
check "the staging tree is removed" \
	"$( find "$fixture/build" -type f 2>/dev/null | wc -l | tr -d ' ' )" 0
check "the container's temporary file is removed" \
	"$( docker exec -u "$user" "$container" sh -c "ls /tmp | grep -c '^${slug}\.' || true" )" 0

exit "$fail"
