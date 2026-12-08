/**
 * The probe-table block: one row per identity a probe log names — a job
 * handler on `jobstats.p0`, a Table on `tablestats.p0` — with the window's
 * totals, summed over the same buckets the charts plot, worst first by its
 * errors, or its empty state while its log has reported nothing, a view yet
 * to publish included.
 *
 * It is its own block because a probe row is not a list of formatted values: a
 * cell wears a status badge, marks a non-zero error count, or reads '-' for a
 * level whose newest record has left the live window, each judged against
 * the stream's own head, which the shared table cannot express.
 */

import { SelectControl } from '@wordpress/components';
import { useDeferredValue, useMemo } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import { useSource } from '@newspack-nodes/shared/sources';
import Unread from '@newspack-nodes/shared/components/Unread';
import {
	formatBytes,
	formatGroupedCount,
	formatAge,
} from '@newspack-nodes/shared/utils/formatters';
import { formatDuration } from '@newspack-nodes/shared/utils/formatUtils';
import { ProbeTable, errorsColumn } from '../ProbeTable';
import { byKey } from '../topicProbeSeries';
import { isLiveSample, streamHead } from '../liveSample';
import type { ProbeColumn } from '../ProbeTable';
import type {
	CompositionBlockView,
	ControlsProps,
	ViewProps,
} from '@newspack-nodes/shared/composition/CompositionView';
import { isJobstatsModel } from '../nodes/jobstats-view-node';
import { isTablestatsModel } from '../nodes/tablestats-view-node';
import type { ReactElement } from 'react';
import type { JobstatsSnapshot } from '../nodes/jobstats-view-node';
import type { TablestatsSnapshot } from '../nodes/tablestats-view-node';
import '../styles/probe-tab.scss';
import '../styles/jobs.scss';
import { anyValue, keyOf, shaped } from '../../runtime/guards';

/**
 * The identity table's columns. A mean or max over a window with no runs is
 * null, which `formatDuration` reads as '-'; `ctx.nowSec` dates the last run.
 */
const JOB_COLUMNS: Array<
	ProbeColumn< JobstatsSnapshot, { nowSec: number } >
> = [
	{
		label: __( 'Job', 'newspack-nodes' ),
		cell: byKey,
		td: () => ( { className: 'nodes-probe-tab__name' } ),
	},
	{
		label: __( 'Runs', 'newspack-nodes' ),
		cell: ( row ) => formatGroupedCount( row.windowed.runs ),
	},
	errorsColumn( __( 'Failures', 'newspack-nodes' ) ),
	{
		label: __( 'Avg', 'newspack-nodes' ),
		cell: ( row ) => formatDuration( row.windowed.avgDurationMs ),
	},
	{
		label: __( 'Max', 'newspack-nodes' ),
		cell: ( row ) => formatDuration( row.windowed.maxDurationMs ),
	},
	{
		label: __( 'Last', 'newspack-nodes' ),
		cell: ( row ) => formatDuration( row.latest.lastDurationMs ),
	},
	{
		label: __( 'Queued', 'newspack-nodes' ),
		cell: ( row ) => formatDuration( row.windowed.avgQueueMs ),
	},
	{
		label: __( 'Status', 'newspack-nodes' ),
		cell: ( row ) => (
			<span
				className={ `newspack-nodes-status-badge nodes-jobs__status is-${ row.latest.lastStatus }` }
			>
				{ row.latest.lastStatus }
			</span>
		),
	},
	{
		label: __( 'Message', 'newspack-nodes' ),
		cell: ( row ) => row.latest.lastMessage,
		td: ( row ) => ( {
			className: 'nodes-jobs__message',
			title: row.latest.lastMessage,
		} ),
	},
	{
		label: __( 'Last run', 'newspack-nodes' ),
		cell: ( row, ctx ) =>
			row.latest.lastTs
				? formatAge( row.latest.lastTs, ctx.nowSec )
				: '-',
	},
];

/**
 * The WAL cell: frames written of frames asked, and a stall count when a live
 * Table's checkpoint is stuck. '-' where the record carries no WAL.
 *
 * @param t    A Table entry.
 * @param live Its newest record is current.
 * @return The label.
 */
function walLabel(
	t: Pick< TablestatsSnapshot, 'windowed' | 'latest' >,
	live: boolean
) {
	const { walStalled } = t.latest;
	if ( null === walStalled ) {
		return '-';
	}
	const { walWritten, walFrames } = t.windowed;
	const base = `${ formatGroupedCount( walWritten ) } / ${ formatGroupedCount(
		walFrames
	) }`;
	return live && walStalled > 0
		? `${ base } · ${ __(
				'stalled',
				'newspack-nodes'
		  ) } ${ formatGroupedCount( walStalled ) }`
		: base;
}

/**
 * The purge-backlog cell: whether a live Table's purge is behind, '-' where
 * the record says it purges nothing.
 *
 * @param t    A Table entry.
 * @param live Its newest record is current.
 * @return The label.
 */
function purgeBehindLabel(
	t: Pick< TablestatsSnapshot, 'latest' >,
	live: boolean
) {
	const { purgeBehind } = t.latest;
	if ( null === purgeBehind || ! live ) {
		return '-';
	}
	return purgeBehind
		? __( 'behind', 'newspack-nodes' )
		: __( 'no', 'newspack-nodes' );
}

/**
 * The Table table's columns. `ctx.head` is the stream head a level's
 * freshness is judged against.
 */
const TABLE_COLUMNS: Array<
	ProbeColumn< TablestatsSnapshot, { head: number } >
> = [
	{
		label: __( 'Table', 'newspack-nodes' ),
		cell: byKey,
		td: () => ( { className: 'nodes-probe-tab__name' } ),
	},
	{ label: __( 'Backend', 'newspack-nodes' ), cell: ( t ) => t.backend },
	{
		label: __( 'Ops', 'newspack-nodes' ),
		cell: ( t ) => formatGroupedCount( t.windowed.ops ),
	},
	{
		label: __( 'Hit %', 'newspack-nodes' ),
		cell: ( t ) =>
			null === t.windowed.hitPct
				? '-'
				: `${ t.windowed.hitPct.toFixed( 1 ) }%`,
	},
	{
		label: __( 'Avg', 'newspack-nodes' ),
		cell: ( t ) => formatDuration( t.windowed.meanMs ),
	},
	{
		label: __( 'Max', 'newspack-nodes' ),
		cell: ( t ) => formatDuration( t.windowed.maxMs ),
	},
	{
		label: __( 'Size', 'newspack-nodes' ),
		cell: ( { latest: { fileBytes, fileDiskBytes, ...latest } }, ctx ) =>
			// The record sends both sizes or neither.
			null !== fileBytes &&
			null !== fileDiskBytes &&
			isLiveSample( latest, ctx.head )
				? sprintf(
						// translators: 1: bytes the files hold, 2: disk they take.
						__( '%1$s (%2$s on disk)', 'newspack-nodes' ),
						formatBytes( fileBytes ),
						formatBytes( fileDiskBytes )
				  )
				: '-',
	},
	errorsColumn( __( 'Errors', 'newspack-nodes' ) ),
	{
		label: __( 'Purged', 'newspack-nodes' ),
		cell: ( t ) =>
			null === t.latest.purgeBehind
				? '-'
				: formatGroupedCount( t.windowed.purged ),
	},
	{
		label: __( 'Purge behind', 'newspack-nodes' ),
		cell: ( t, ctx ) =>
			purgeBehindLabel( t, isLiveSample( t.latest, ctx.head ) ),
	},
	{
		label: __( 'WAL', 'newspack-nodes' ),
		cell: ( t, ctx ) => walLabel( t, isLiveSample( t.latest, ctx.head ) ),
	},
];

/**
 * Worst first by windowed errors, then by name.
 *
 * @param entries The view's identities.
 * @return The rows.
 */
const worstFirst = < E extends { windowed: { errors: number } } >(
	entries: Readonly< Record< string, E > >
) =>
	Object.entries( entries )
		.map( ( [ key, entry ] ) => ( { ...entry, key } ) )
		.sort(
			( a, b ) =>
				b.windowed.errors - a.windowed.errors ||
				a.key.localeCompare( b.key )
		);

/** One probe source's table: the words naming it, and its rendering. */
interface ProbeTableEntry {
	label: string;
	render: ( view: unknown ) => ReactElement;
}

/**
 * A probe source's table from how it is presented: its model's guard and the
 * model it reads before one publishes, its columns, rows, the data attribute
 * keying a row, what every cell is handed beside its row, and its empty state.
 *
 * @param spec The presentation.
 * @return The table.
 */
function probeTable< M, Row extends { key: string }, Ctx >( spec: {
	label: string;
	holds: ( view: unknown ) => view is M;
	none: M;
	columns: ReadonlyArray< ProbeColumn< Row, Ctx > >;
	rows: ( view: M ) => Row[];
	keyAttr: string;
	context: ( view: M ) => Ctx;
	empty: string;
} ): ProbeTableEntry {
	return {
		label: spec.label,
		render: ( view ) => {
			const model = spec.holds( view ) ? view : spec.none;
			return (
				<ProbeTable
					columns={ spec.columns }
					rows={ spec.rows( model ) }
					getItemId={ byKey }
					keyAttr={ spec.keyAttr }
					context={ spec.context( model ) }
					emptyText={ spec.empty }
				/>
			);
		},
	};
}

/**
 * Each probe source's table. Which probes a block may read is the declared
 * `source` schema's `enum` alone.
 */
const TABLES: Record< string, ProbeTableEntry > = {
	'nodes/jobstats': probeTable( {
		label: __( 'Jobs', 'newspack-nodes' ),
		holds: isJobstatsModel,
		none: { handlers: {} },
		columns: JOB_COLUMNS,
		rows: ( view ) => worstFirst( view.handlers ),
		keyAttr: 'data-job-key',
		context: () => ( { nowSec: Math.floor( Date.now() / 1000 ) } ),
		empty: __( 'No job activity yet.', 'newspack-nodes' ),
	} ),
	'nodes/tablestats': probeTable( {
		label: __( 'Tables', 'newspack-nodes' ),
		holds: isTablestatsModel,
		none: { tables: {} },
		columns: TABLE_COLUMNS,
		rows: ( view ) => worstFirst( view.tables ),
		keyAttr: 'data-table-key',
		context: ( view ) => ( { head: streamHead( view.tables ) } ),
		empty: __( 'No Table has reported yet.', 'newspack-nodes' ),
	} ),
};

/**
 * A probe source's table.
 *
 * @param  source The source's name.
 * @return Its table.
 * @throws {Error} For a source the block has no table for.
 */
function tableFor( source: string ) {
	const table = TABLES[ source ];
	if ( ! table ) {
		throw new Error( `probe-table: no table for ${ source }` );
	}
	return table;
}

/** The block's attributes: the probe source it tables. */
type ProbeTableAttributes = { source: string };

/** Whether attributes name a source the block has a table for. */
const isProbeTableAttributes = shaped< ProbeTableAttributes >( {
	source: keyOf( TABLES ),
} );

/**
 * @param props The block's attributes.
 * @return The table.
 */
function View( { attributes: { source } }: ViewProps< ProbeTableAttributes > ) {
	const table = TABLES[ source ];
	const { model, error } = useSource( source, {}, anyValue );
	const view = useDeferredValue( model );
	const rendered = useMemo( () => table.render( view ), [ table, view ] );
	if ( error ) {
		return <Unread error={ error } />;
	}
	return <div className="nodes-probe-tab">{ rendered }</div>;
}

/**
 * @param props The block's attributes (`{ source }`), their writer and their
 *              schemas.
 * @return The control.
 */
function Controls( {
	attributes,
	setAttributes,
	schema,
}: ControlsProps< Partial< ProbeTableAttributes > > ) {
	const sources = schema?.source?.enum;
	if ( ! sources ) {
		throw new Error( 'probe-table: source enum missing' );
	}
	return (
		<SelectControl
			__next40pxDefaultSize
			__nextHasNoMarginBottom
			label={ __( 'Probe', 'newspack-nodes' ) }
			value={ attributes.source }
			options={ sources.map( ( value ) => ( {
				value,
				label: tableFor( value ).label,
			} ) ) }
			onChange={ ( next ) => setAttributes( { source: next } ) }
		/>
	);
}

export default {
	attributes: isProbeTableAttributes,
	View,
	Controls,
} satisfies CompositionBlockView< ProbeTableAttributes >;
