#!/usr/bin/env node
// The MCP executable must load the root environment bootstrap before reading configuration.
// eslint-disable-next-line boundaries/no-unknown
import '../../load-env.js';

import { serveMcpStdio } from '@/shared/mcp-stdio.js';

import { createExecutionForward, readExecutionBridgeEnv } from './execution-mcp-forward.js';

// The managed execution bridge: a transparent stdio-to-HTTP MCP proxy, so the
// `task_*` tool schemas stay owned by `execution.routes.ts` alone. Spawned
// from each engine's user-scope MCP config; see execution-managed-mcp.service.ts.
serveMcpStdio({
  serverName: 'cloudcli-execution',
  forward: createExecutionForward(readExecutionBridgeEnv()),
});
