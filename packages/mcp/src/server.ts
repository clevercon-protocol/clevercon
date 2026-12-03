/**
 * CleverCon MCP Server
 *
 * Gives an AI agent a bounded, non-custodial Stellar spending account on
 * CleverCon: discover services, spend within a policy, set spending limits, and
 * read budget + activity. Every action is driven with a scoped API key and bounded
 * on-chain by the vault, so the agent can spend but never overspend or pay outside
 * the rules, and never holds funds. This module exports the class; the executable
 * entry is bin.ts (so it runs correctly through a package-manager bin shim).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { config } from 'dotenv';

// Load environment variables
config();

import { searchServicesHandler, searchServicesSchema } from './tools/discovery.js';
import { getServiceHandler, getServiceSchema } from './tools/discovery.js';
import { hireAgentHandler, hireAgentSchema } from './tools/hire-agent.js';
import { settleTaskHandler, settleTaskSchema } from './tools/settle-task.js';
import { listTasksHandler, listTasksSchema } from './tools/list-tasks.js';
import { getTaskHandler, getTaskSchema } from './tools/get-task.js';
import { approveTaskHandler, approveTaskSchema } from './tools/approve-task.js';
import { answerStepHandler, answerStepSchema } from './tools/answer-step.js';
import { uploadFileHandler, uploadFileSchema } from './tools/upload-file.js';
import { disputeTaskHandler, disputeTaskSchema } from './tools/dispute-task.js';
import {
  payHandler,
  disburseHandler,
  setLimitHandler,
  setLimitSchema,
  listLimitsHandler,
  listLimitsSchema,
  getBudgetHandler,
  getBudgetSchema,
  getActivityHandler,
  getActivitySchema,
} from './tools/money.js';
import { disbursePrivateHandler, disbursePrivateSchema } from './tools/disburse-private.js';
import { payX402Handler, payX402Schema } from './tools/pay-x402.js';
import {
  sessionPayHandler,
  sessionPaySchema,
  sessionScopeHandler,
  sessionScopeSchema,
} from './tools/session.js';
import type { ApiConfig } from './api-client.js';

export function getConfig(): ApiConfig {
  return {
    api_url: process.env.CLEVERCON_API_URL || 'https://cleverconapi-production.up.railway.app',
    api_key: process.env.CLEVERCON_API_KEY,
  };
}

export interface BuildServerOptions {
  /** Hosted/remote server: it has no local secrets, so hide the self-custody-only
   *  private lane (`disburse_private`) and refuse it if called. Everything else runs
   *  through the API (server lane), so it works over a URL with just an API key. */
  remote?: boolean;
}

/**
 * Build a configured MCP {@link Server} bound to one {@link ApiConfig}. Shared by the
 * local stdio entry (bin.ts) and the hosted HTTP entry (http.ts), so both expose the
 * same tools and dispatch. On a `remote` server the private lane is not advertised.
 */
export function buildServer(config: ApiConfig, opts: BuildServerOptions = {}): Server {
  const remote = !!opts.remote;
  const server = new Server(
    // The version is stamped from package.json at bundle time (esbuild define), so a
    // client can tell which build it is talking to. Falls back for a non-bundled dev run.
    { name: 'clevercon-mcp-server', version: process.env.MCP_VERSION ?? '0.6.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      // discovery
      searchServicesSchema,
      getServiceSchema,
      // spend. `disburse_private` is the only self-custody-LOCAL tool (it proves a
      // private rule on the agent's machine), so a hosted server never advertises it.
      ...(remote ? [] : [disbursePrivateSchema]),
      sessionPaySchema,
      sessionScopeSchema,
      hireAgentSchema,
      settleTaskSchema,
      // external x402 (pay a metered bazaar service)
      payX402Schema,
      // limits
      setLimitSchema,
      listLimitsSchema,
      // state
      getBudgetSchema,
      getActivitySchema,
      listTasksSchema,
      getTaskSchema,
      approveTaskSchema,
      answerStepSchema,
      uploadFileSchema,
      disputeTaskSchema,
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const { name, arguments: args } = request.params;
      if (remote && name === 'disburse_private') {
        throw new McpError(
          ErrorCode.InvalidRequest,
          'disburse_private (the private, zero-knowledge lane) needs a local policy key and cannot run on the hosted server. Use the local server (npx -y @clevercon/mcp) with CLEVERCON_POLICY_KEY for private spends.',
        );
      }
      switch (name) {
        case 'search_services':
          return await searchServicesHandler(args || {}, config);
        case 'get_service':
          return await getServiceHandler(args || {}, config);
        case 'pay':
          return await payHandler();
        case 'disburse':
          return await disburseHandler();
        case 'disburse_private':
          return await disbursePrivateHandler(args || {}, config);
        case 'session_pay':
          return await sessionPayHandler(args || {}, config);
        case 'session_scope':
          return await sessionScopeHandler(config);
        case 'hire_agent':
          return await hireAgentHandler(args || {}, config);
        case 'settle_task':
          return await settleTaskHandler(args || {}, config);
        case 'pay_x402':
          return await payX402Handler(args || {}, config);
        case 'set_limit':
          return await setLimitHandler(args || {}, config);
        case 'list_limits':
          return await listLimitsHandler(args || {}, config);
        case 'get_budget':
          return await getBudgetHandler(args || {}, config);
        case 'get_activity':
          return await getActivityHandler(args || {}, config);
        case 'list_tasks':
          return await listTasksHandler(args || {}, config);
        case 'get_task':
          return await getTaskHandler(args || {}, config);
        case 'approve_task':
          return await approveTaskHandler(args || {}, config);
        case 'answer_step':
          return await answerStepHandler(args || {}, config);
        case 'upload_file':
          return await uploadFileHandler(args || {}, config);
        case 'dispute_task':
          return await disputeTaskHandler(args || {}, config);
        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
      }
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw new McpError(
        ErrorCode.InternalError,
        `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  return server;
}

class CleverConMCPServer {
  private server: Server;

  constructor() {
    this.server = buildServer(getConfig());
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('CleverCon MCP Server running on stdio');
  }
}

export { CleverConMCPServer };
