#!/usr/bin/env node
'use strict';
/** MCP server (stdio, JSON-RPC) exposing DSLViewer tools (phase 7):
 *  validate, inspect, list_views, export_view, find_components.
 *
 *  Protocol handling: invalid JSON gets a -32700 parse error,
 *  malformed requests -32600, unknown methods -32601, invalid params
 *  -32602; notifications (no id) never get a response; batch arrays
 *  are rejected (MCP stdio transport is one message per line);
 *  protocolVersion is negotiated against the supported list. */
const readline = require('node:readline');
const { loadWorkspaceFile } = require('../src/core/load');
const { inspectWorkspace } = require('../src/core/workspace');
const { FORMATS } = require('../src/core/exporters');
const { findComponents } = require('../src/core/components');
const { stripControls } = require('../src/core/text');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  { name: 'validate', description: 'Validate a Structurizr DSL/JSON workspace file',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'inspect', description: 'Run inspection rules on a workspace file',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'list_views', description: 'List views of a workspace file',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'export_view', description: 'Export a view (mermaid|plantuml|dot|svg|websequencediagrams|wsd|ilograph|theme|json|dsl)',
    inputSchema: { type: 'object', properties: {
      file: { type: 'string' }, format: { type: 'string' }, view: { type: 'string' } },
      required: ['file', 'format'] } },
  { name: 'find_components', description: 'Find TS/JS components in a directory',
    inputSchema: { type: 'object', properties: { directory: { type: 'string' } }, required: ['directory'] } },
];
const TOOL_NAMES = new Set(TOOLS.map(t => t.name));

const clean = (value) => stripControls(value ?? '').replace(/[\t\r\n]+/g, ' ');

async function callTool(name, args = {}) {
  // unknown tool is reported as such before any file access
  if (!TOOL_NAMES.has(name)) throw new Error(`Unknown tool: ${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`Tool ${name}: arguments must be an object`);
  }
  const requireString = (field) => {
    if (typeof args[field] !== 'string' || !args[field]) {
      throw new Error(`Tool ${name}: argument '${field}' (string) is required`);
    }
    return args[field];
  };
  if (name === 'find_components') {
    return JSON.stringify(findComponents(requireString('directory')), null, 2);
  }
  const ws = loadWorkspaceFile(requireString('file'));
  if (name === 'validate') {
    const errors = inspectWorkspace(ws).filter(v => v.severity === 'error');
    return `${clean(ws.name)}: ${ws.model.elements.length} elements, ${ws.model.relationships.length} relationships, ` +
      `${ws.views.length} views, ${ws.warnings.length} warnings, ${errors.length} errors` +
      (errors.length ? '\n' + errors.map(e => clean(e.message)).join('\n') : '');
  }
  if (name === 'inspect') {
    return inspectWorkspace(ws)
      .map(v => `[${clean(v.severity)}] ${clean(v.message)}`).join('\n') || 'No findings.';
  }
  if (name === 'list_views') {
    return ws.views.map(v => `${clean(v.key)}\t${clean(v.type)}\t${clean(v.title)}`).join('\n');
  }
  if (name === 'export_view') {
    const formatName = requireString('format').toLowerCase();
    const format = FORMATS[formatName];
    if (!format) throw new Error(`Unknown format: ${args.format}`);
    let view;
    if (args.view !== undefined && args.view !== null && args.view !== '') {
      if (typeof args.view !== 'string') {
        throw new Error(`Tool ${name}: argument 'view' must be a string`);
      }
      view = ws.views.find(v => v.key === args.view);
      if (!view) {
        throw new Error(`Unknown view: ${args.view} (available: ${ws.views.map(v => v.key).join(', ') || 'none'})`);
      }
    }
    if (!format.perView) return await format.fn(ws);
    if (!view) view = ws.views[0];
    if (!view) throw new Error('Workspace has no views');
    return await format.fn(ws, view);
  }
  throw new Error(`Unknown tool: ${name}`);
}

process.stdout.on('error', () => process.exit(0));
const rl = readline.createInterface({ input: process.stdin });
// handle requests sequentially so responses are written in request
// order even when a slow export (SVG layout) precedes a fast ping
let queue = Promise.resolve();
rl.on('line', line => {
  queue = queue.then(() => handleLine(line)).catch(() => {});
});

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}
function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleLine(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    sendError(null, -32700, `Parse error: ${e.message}`);
    return;
  }
  if (Array.isArray(msg)) {
    sendError(null, -32600,
      'Invalid Request: batch requests are not supported over MCP stdio');
    return;
  }
  if (!msg || typeof msg !== 'object') {
    sendError(null, -32600, 'Invalid Request: message must be an object');
    return;
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = hasId ? msg.id : undefined;
  if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') {
    sendError(null, -32600, 'Invalid Request: id must be a string, number or null');
    return;
  }
  // notifications (no id) never get a response, whatever the method
  if (!hasId) return;
  if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') {
    sendError(id, -32600, `Invalid Request: jsonrpc must be "2.0"`);
    return;
  }
  if (typeof msg.method !== 'string' || !msg.method) {
    sendError(id, -32600, 'Invalid Request: method must be a string');
    return;
  }
  if (msg.method === 'initialize') {
    const requested = msg.params && msg.params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
    sendResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dslviewer', version: require('../package.json').version },
    });
  } else if (msg.method === 'ping') {
    sendResult(id, {});
  } else if (msg.method === 'tools/list') {
    sendResult(id, { tools: TOOLS });
  } else if (msg.method === 'tools/call') {
    const params = msg.params;
    if (!params || typeof params !== 'object' ||
        typeof params.name !== 'string' || !params.name) {
      sendError(id, -32602,
        'Invalid params: tools/call requires params.name (string)');
      return;
    }
    try {
      const text = await callTool(params.name, params.arguments);
      sendResult(id, { content: [{ type: 'text', text }] });
    } catch (e) {
      sendResult(id, {
        content: [{ type: 'text', text: `Error: ${e.message}` }],
        isError: true,
      });
    }
  } else {
    sendError(id, -32601, `Method not found: ${msg.method}`);
  }
}
