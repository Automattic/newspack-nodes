/**
 * The guard for each node kind a caller looks up by name and then drives.
 *
 * They sit apart from their classes so any module can import them: this one
 * imports no class, so it opens no import cycle, where importing `TimerNode`
 * from a module `node.ts` loads would run `extends Node` before Node exists.
 */

import { kindGuard } from './node';
import type { CommandInterpreterNode } from './command-interpreter-node';
import type { CompletionNode } from './completion-node';
import type { DmesgNode } from './dmesg-node';
import type { DumperNode } from './dumper-node';
import type { FetcherNode } from './fetcher-node';
import type { HeartbeatNode } from './heartbeat-node';
import type { HttpOutNode } from './http-out-node';
import type { MetadataNode } from './metadata-node';
import type { PollerNode } from './poller-node';
import type { RemoteIpcNode } from './remote-ipc-node';
import type { RemoteLinkNode } from './remote-link-node';
import type { RouterNode } from './router-node';
import type { SseInNode } from './sse-in-node';
import type { StdoutNode } from './stdout-node';
import type { TeeNode } from './tee-node';
import type { TimerNode } from './timer-node';

export const isCompletionNode = kindGuard< CompletionNode >( 'candidates' );
export const isDmesgNode = kindGuard< DmesgNode >( 'dmesg' );
export const isDumperNode = kindGuard< DumperNode >( 'append' );
export const isFetcherNode = kindGuard< FetcherNode >( 'answers' );
export const isHeartbeatNode = kindGuard< HeartbeatNode >( 'setSlot' );
export const isHttpOutNode = kindGuard< HttpOutNode >( 'flush' );
export const isInterpreterNode =
	kindGuard< CommandInterpreterNode >( 'makeNode' );
export const isMetadataNode = kindGuard< MetadataNode >( 'optimisticPatch' );
export const isPollerNode = kindGuard< PollerNode >( 'pollArgs' );
export const isRemoteIpcNode = kindGuard< RemoteIpcNode >( 'reader' );
export const isRemoteLinkNode = kindGuard< RemoteLinkNode >( 'ensureChildren' );
export const isRouterNode = kindGuard< RouterNode >( 'requestTick' );
export const holdsStream = kindGuard< SseInNode >( '_es' );
export const isStdoutNode = kindGuard< StdoutNode >( 'write' );
export const isTeeNode = kindGuard< TeeNode >( 'liveTargets' );
export const isTimerNode = kindGuard< TimerNode >( 'fireCb' );
