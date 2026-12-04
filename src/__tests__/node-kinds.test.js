/**
 * Each kind guard admits its own class and that class's subclasses, and
 * refuses every other node class a caller could mistake for it: a guard keyed
 * on a member a second class also declares would hand a caller the wrong
 * node with the right type.
 */

import { Core } from '../runtime/core';
import * as kinds from '../runtime/node-kinds';
import { Node } from '../runtime/node';
import { CallbackNode } from '../runtime/callback-node';
import { CommandInterpreterNode } from '../runtime/command-interpreter-node';
import { CompletionNode } from '../runtime/completion-node';
import { DmesgNode } from '../runtime/dmesg-node';
import { DraftInterpreterNode } from '../runtime/draft-interpreter-node';
import { DumperNode } from '../runtime/dumper-node';
import { EchoNode } from '../runtime/echo-node';
import { FetcherNode } from '../runtime/fetcher-node';
import { HeartbeatNode } from '../runtime/heartbeat-node';
import { HookNode } from '../runtime/hook-node';
import { HttpOutNode } from '../runtime/http-out-node';
import { MetadataNode } from '../runtime/metadata-node';
import { NullNode } from '../runtime/null-node';
import { PollerNode } from '../runtime/poller-node';
import { RemoteIpcNode } from '../runtime/remote-ipc-node';
import { RemoteLinkNode } from '../runtime/remote-link-node';
import { RouterNode } from '../runtime/router-node';
import { ShellNode } from '../runtime/shell-node';
import { SseInNode } from '../runtime/sse-in-node';
import { StdoutNode } from '../runtime/stdout-node';
import { StubNode } from '../runtime/stub-node';
import { TapNode } from '../runtime/tap-node';
import { TeeNode } from '../runtime/tee-node';
import { TimerNode } from '../runtime/timer-node';
import { UptimeNode } from '../runtime/uptime-node';
import {
	SidecarRowsNode,
	isSidecarRowsNode,
} from '../topology-console/nodes/sidecar-rows-node';
import { ForceRowsNode } from '../topology-console/nodes/force-rows-node';
import {
	TopologyCatalogNode,
	isTopologyCatalogNode,
} from '../topology-console/nodes/topology-catalog-node';
import {
	LogViewerViewNode,
	isLogViewerViewNode,
} from '../event-dashboards/nodes/log-viewer-view-node';
import {
	SettingsAuditViewNode,
	isSettingsAuditViewNode,
} from '../event-dashboards/nodes/settings-audit-view-node';
import {
	SliceViewNode,
	isSliceViewNode,
} from '../shared/nodes/slice-view-node';
import {
	LogStreamViewNode,
	isLogStreamViewNode,
} from '../shared/nodes/log-stream-view-node';
import { CurrentNode } from '../shared/nodes/current-node';

const CLASSES = [
	Node,
	CallbackNode,
	CommandInterpreterNode,
	CompletionNode,
	DmesgNode,
	DraftInterpreterNode,
	DumperNode,
	EchoNode,
	FetcherNode,
	HeartbeatNode,
	HookNode,
	HttpOutNode,
	MetadataNode,
	NullNode,
	PollerNode,
	RemoteIpcNode,
	RemoteLinkNode,
	RouterNode,
	ShellNode,
	SseInNode,
	StdoutNode,
	StubNode,
	TapNode,
	TeeNode,
	TimerNode,
	UptimeNode,
	SidecarRowsNode,
	ForceRowsNode,
	TopologyCatalogNode,
	LogViewerViewNode,
	SliceViewNode,
	CurrentNode,
	SettingsAuditViewNode,
	LogStreamViewNode,
];

const GUARDS = [
	[ 'isDumperNode', kinds.isDumperNode, DumperNode ],
	[ 'isFetcherNode', kinds.isFetcherNode, FetcherNode ],
	[ 'isHeartbeatNode', kinds.isHeartbeatNode, HeartbeatNode ],
	[ 'isHttpOutNode', kinds.isHttpOutNode, HttpOutNode ],
	[ 'isInterpreterNode', kinds.isInterpreterNode, CommandInterpreterNode ],
	[ 'isMetadataNode', kinds.isMetadataNode, MetadataNode ],
	[ 'isPollerNode', kinds.isPollerNode, PollerNode ],
	[ 'isRemoteIpcNode', kinds.isRemoteIpcNode, RemoteIpcNode ],
	[ 'isRemoteLinkNode', kinds.isRemoteLinkNode, RemoteLinkNode ],
	[ 'isRouterNode', kinds.isRouterNode, RouterNode ],
	[ 'holdsStream', kinds.holdsStream, SseInNode ],
	[ 'isStdoutNode', kinds.isStdoutNode, StdoutNode ],
	[ 'isTeeNode', kinds.isTeeNode, TeeNode ],
	[ 'isTimerNode', kinds.isTimerNode, TimerNode ],
	[ 'isSidecarRowsNode', isSidecarRowsNode, SidecarRowsNode ],
	[ 'isLogViewerViewNode', isLogViewerViewNode, LogViewerViewNode ],
	[ 'isCompletionNode', kinds.isCompletionNode, CompletionNode ],
	[ 'isDmesgNode', kinds.isDmesgNode, DmesgNode ],
	[ 'isTopologyCatalogNode', isTopologyCatalogNode, TopologyCatalogNode ],
	[
		'isSettingsAuditViewNode',
		isSettingsAuditViewNode,
		SettingsAuditViewNode,
	],
	[ 'isSliceViewNode', isSliceViewNode, SliceViewNode ],
	[ 'isLogStreamViewNode', isLogStreamViewNode, LogStreamViewNode ],
];

beforeEach( () => Core.reset() );

describe( 'node kind guards', () => {
	const instances = CLASSES.map( ( Class ) => new Class() );

	it.each( GUARDS )(
		'%s admits its class and subclasses, and refuses the rest',
		( _, guard, Kind ) => {
			const wrong = instances
				.filter( ( node ) => guard( node ) !== node instanceof Kind )
				.map( ( node ) => node.constructor.name );
			expect( wrong ).toEqual( [] );
		}
	);

	it( 'refuses null', () => {
		GUARDS.forEach( ( [ , guard ] ) =>
			expect( guard( null ) ).toBe( false )
		);
	} );
} );
