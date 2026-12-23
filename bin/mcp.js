#!/usr/bin/env node
'use strict';
/** MCP server (stdio, JSON-RPC) exposing DSLViewer tools (phase 7):
 *  validate, inspect, list_views, export_view, find_components. */
const readline = require('node:readline');
const { loadWorkspaceFile } = require('../src/core/load');
const { inspectWorkspace, resolveView } = require('../src/core/workspace');
const { FORMATS } = require('../src/core/exporters');
const { findComponents } = require('../src/core/components');

const TOOLS = [
  { name: 'validate', description: 'Validate a Structurizr DSL/JSON workspace file',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'inspect', description: 'Run inspection rules on a workspace file',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'list_views', description: 'List views of a workspace file',
    inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'export_view', description: 'Export a view (mermaid|plantuml|dot|svg|json|dsl)',
    inputSchema: { type: 'object', properties: {
      file: { type: 'string' }, format: { type: 'string' }, view: { type: 'string' } },
      required: ['file', 'format'] } },
  { name: 'find_components', description: 'Find TS/JS components in a directory',
    inputSchema: { type: 'object', properties: { directory: { type: 'string' } }, required: ['directory'] } },
];

async function callTool(name, args = {}) {
  if (name === 'find_components') return JSON.stringify(findComponents(args.directory), null, 2);
  const ws = loadWorkspaceFile(args.file);
  if (name === 'validate') {
    const errors = inspectWorkspace(ws).filter(v => v.severity === 'error');
    return `${ws.name}: ${ws.model.elements.length} elements, ${ws.model.relationships.length} relationships, ` +
      `${ws.views.length} views, ${ws.warnings.length} warnings, ${errors.length} errors` +
      (errors.length ? '\n' + errors.map(e => e.message).join('\n') : '');
  }
  if (name === 'inspect') return inspectWorkspace(ws).map(v => `[${v.severity}] ${v.message}`).join('\n') || 'No findings.';
  if (name === 'list_views') return ws.views.map(v => `${v.key}\t${v.type}\t${v.title}`).join('\n');
  if (name === 'export_view') {
    const format = FORMATS[String(args.format).toLowerCase()];
    if (!format) throw new Error(`Unknown format: ${args.format}`);
    if (!format.perView) return await format.fn(ws);
    let view;
    if (args.view !== undefined && args.view !== null && args.view !== '') {
      view = ws.views.find(v => v.key === args.view);
      if (!view) {
        throw new Error(`Unknown view: ${args.view} (available: ${ws.views.map(v => v.key).join(', ') || 'none'})`);
      }
    } else {
      view = ws.views[0];
    }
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
async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  if (msg.method === 'initialize') {
    reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'dslviewer', version: require('../package.json').version } });
  } else if (msg.method === 'ping') {
    reply({});
  } else if (msg.method === 'tools/list') {
    reply({ tools: TOOLS });
  } else if (msg.method === 'tools/call') {
    try {
      const text = await callTool(msg.params && msg.params.name, msg.params && msg.params.arguments);
      reply({ content: [{ type: 'text', text }] });
    } catch (e) {
      reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
    }
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` } }) + '\n');
  }
}
