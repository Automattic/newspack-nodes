/**
 * The guard kit: each guard reads one shape of a wire value, and
 * `shaped()` composes them into the record a producer sends.
 */

import {
	anyValue,
	arrayOf,
	both,
	isBoolean,
	isNull,
	isNumber,
	isString,
	keyOf,
	misshapen,
	nullable,
	oneOf,
	optional,
	recordOf,
	sameEntries,
	shaped,
} from '../guards';

const isLedger = shaped( {
	ledger_key: isString,
	pages: isNumber,
	sealed: isBoolean,
	keeper: nullable( isString ),
	shelf: optional( isString ),
	state: oneOf( 'open', 'shut' ),
	tags: arrayOf( isString ),
	labels: recordOf( isString ),
} );

const LEDGER = {
	ledger_key: 'ledger:tidewater',
	pages: 417,
	sealed: true,
	keeper: null,
	state: 'shut',
	tags: [ 'harbor', 'salt' ],
	labels: { spine: 'Kea 7713' },
};

describe( 'shaped', () => {
	it( 'reads a record holding every field as its guard reads it', () => {
		expect( isLedger( LEDGER ) ).toBe( true );
		expect(
			isLedger( { ...LEDGER, keeper: 'Ostrander', shelf: 'B4' } )
		).toBe( true );
	} );

	it.each( [
		[ 'a string field holding a number', { ledger_key: 4417 } ],
		[ 'a number field holding a string', { pages: '417' } ],
		[ 'a boolean field holding a number', { sealed: 1 } ],
		[ 'a non-nullable field missing', { pages: undefined } ],
		[ 'an optional field of the wrong type', { shelf: 4 } ],
		[ 'a value outside its set', { state: 'ajar' } ],
		[ 'a list holding a stray element', { tags: [ 'harbor', 9 ] } ],
		[ 'a list that is not one', { tags: 'harbor' } ],
		[ 'a map holding a stray value', { labels: { width: 40 } } ],
		[ 'a map that is a list', { labels: [ 'Kea 7713' ] } ],
	] )( 'refuses %s', ( _, change ) => {
		expect( isLedger( { ...LEDGER, ...change } ) ).toBe( false );
	} );

	it.each( [ null, 'ledger', [ LEDGER ] ] )( 'refuses %p', ( value ) => {
		expect( isLedger( value ) ).toBe( false );
	} );
} );

describe( 'both', () => {
	const isShelved = both( isLedger, shaped( { shelved_ts: isNumber } ) );

	it( 'reads a value each of its guards reads', () => {
		expect( isShelved( { ...LEDGER, shelved_ts: 1793004417 } ) ).toBe(
			true
		);
	} );

	it.each( [
		[ 'the first refuses', { ...LEDGER, pages: '417', shelved_ts: 1 } ],
		[ 'the second refuses', { ...LEDGER, shelved_ts: '1793004417' } ],
	] )( 'refuses a value %s', ( _, value ) => {
		expect( isShelved( value ) ).toBe( false );
	} );
} );

describe( 'isNull', () => {
	it.each( [
		[ null, true ],
		[ undefined, false ],
		[ 0, false ],
		[ '', false ],
	] )( 'reads %p as %p', ( value, read ) => {
		expect( isNull( value ) ).toBe( read );
	} );
} );

describe( 'anyValue', () => {
	it.each( [ null, undefined, 'kea-8841', [ 4417 ] ] )(
		'reads %p',
		( value ) => {
			expect( anyValue( value ) ).toBe( true );
		}
	);
} );

describe( 'misshapen', () => {
	it( 'names the command whose answer its guard does not read', () => {
		expect( misshapen( 'kea_ledger' ) ).toBe(
			'kea_ledger answered in a shape the page cannot read'
		);
	} );
} );

describe( 'recordOf', () => {
	it( 'reads PHP’s empty map, which json_encode writes as a list', () => {
		expect( recordOf( isNumber )( [] ) ).toBe( true );
	} );
} );

describe( 'sameEntries', () => {
	const guard = () => true;

	it( 'holds two records with the same keys and values alike', () => {
		expect(
			sameEntries(
				{ kea: guard, ruru: 7854 },
				{ ruru: 7854, kea: guard }
			)
		).toBe( true );
	} );

	it.each( [
		[ 'a value', { kea: guard, ruru: 7855 } ],
		[ 'a key', { kea: guard, tui: 7854 } ],
		[ 'a key more', { kea: guard, ruru: 7854, tui: 7854 } ],
	] )( 'parts two records differing by %s', ( _, other ) => {
		expect( sameEntries( { kea: guard, ruru: 7854 }, other ) ).toBe(
			false
		);
	} );

	it( 'compares each value as its comparison says', () => {
		const near = ( a, b ) => 1 >= Math.abs( a - b );

		expect( sameEntries( { ruru: 7854 }, { ruru: 7855 }, near ) ).toBe(
			true
		);
	} );

	it( 'tells an undefined value from a missing key', () => {
		expect( sameEntries( { kea: undefined }, { ruru: 7856 } ) ).toBe(
			false
		);
	} );
} );

describe( 'keyOf', () => {
	const isTide = keyOf( { ebb: 'out-7857', flood: 'in-7857' } );

	it( 'reads a key its table holds', () => {
		expect( isTide( 'flood' ) ).toBe( true );
	} );

	it.each( [ 'slack', 'toString', 7857, undefined ] )(
		'refuses %p',
		( value ) => {
			expect( isTide( value ) ).toBe( false );
		}
	);
} );
