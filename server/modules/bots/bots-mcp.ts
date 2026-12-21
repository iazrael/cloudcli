#!/usr/bin/env node
// Load the root environment bootstrap before reading bridge configuration.
// eslint-disable-next-line boundaries/no-unknown
import '../../load-env.js';

import { serveMcpStdio } from '@/shared/mcp-stdio.js';

import { BOT_MCP_SERVER_NAME, createBotMcpForward, readBotBridgeEnv } from './bots-mcp-forward.js';

// Per-session Bot MCP stdio bridge: forwards JSON-RPC frames over localhost HTTP
// to `/mcp/bots` authenticated strictly by the session's opaque Bearer token.
serveMcpStdio({
  serverName: BOT_MCP_SERVER_NAME,
  forward: createBotMcpForward(readBotBridgeEnv()),
});
