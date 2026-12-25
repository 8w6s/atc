#!/usr/bin/env node
/**
 * atc MCP bridge for Claude Desktop.
 *
 * A minimal but real Model Context Protocol server over stdio
 * (newline-delimited JSON-RPC 2.0): handles initialize, ping,
 * tools/list and tools/call, and stays alive until stdin closes.
 * Registered in claude_desktop_config.json by syncClaudeDesktopIntegration.
 *
 * The proxy itself is reached via ANTHROPIC_BASE_URL (set in the MCP
 * server env); the atc_proxy_status tool probes its /health endpoint.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

function bridgeVersion() {
    try {
        const here = path.dirname(fileURLToPath(import.meta.url));
        const pkg = JSON.parse(readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8'));
        return pkg.version || '1.0.1';
    } catch {
        return '1.0.1';
    }
}

export const MCP_TOOLS = [
    {
        name: 'atc_proxy_status',
        description: 'Check whether the local atc proxy daemon is reachable and report its health status.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        }
    }
];

async function probeProxyHealth({ baseUrl, apiKey, timeoutMs = 3000, fetchImpl = fetch } = {}) {
    const url = `${String(baseUrl || 'http://localhost:43128').replace(/\/+$/, '')}/health`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(url, {
            headers: apiKey ? { 'x-api-key': apiKey } : {},
            signal: controller.signal
        });
        let body = null;
        try { body = await res.json(); } catch { /* non-JSON health body */ }
        return { reachable: true, status: res.status, ok: res.ok, body };
    } catch (error) {
        return { reachable: false, status: null, ok: false, error: error?.message || String(error) };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Handle one JSON-RPC message. Returns the response object, or null for
 * notifications (which must not be answered).
 */
export async function handleMcpMessage(message, deps = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;
    const respond = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
    const respondError = (code, text) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: text } });

    switch (method) {
        case 'initialize': {
            const requested = params?.protocolVersion;
            return respond({
                protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: 'atc', version: bridgeVersion() }
            });
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
            return null;
        case 'ping':
            return respond({});
        case 'tools/list':
            return respond({ tools: MCP_TOOLS });
        case 'tools/call': {
            const toolName = params?.name;
            if (toolName !== 'atc_proxy_status') {
                return respondError(-32602, `Unknown tool: ${String(toolName)}`);
            }
            const health = await probeProxyHealth({
                baseUrl: deps.baseUrl || process.env.ANTHROPIC_BASE_URL,
                apiKey: deps.apiKey || process.env.ANTHROPIC_API_KEY,
                timeoutMs: deps.timeoutMs,
                fetchImpl: deps.fetchImpl
            });
            return respond({
                content: [{ type: 'text', text: JSON.stringify(health, null, 2) }],
                isError: !health.reachable
            });
        }
        default:
            if (typeof method === 'string' && method.startsWith('notifications/')) return null;
            return respondError(-32601, `Method not found: ${String(method)}`);
    }
}

export function runMcpBridge({ input = process.stdin, output = process.stdout } = {}) {
    let buffer = '';
    input.setEncoding('utf8');
    input.on('data', (chunk) => {
        buffer += chunk;
        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIndex).trim();
            buffer = buffer.slice(newlineIndex + 1);
            if (!line) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch {
                output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
                continue;
            }
            // Fire and forget per message; responses carry their ids, and
            // a slow tools/call must not block ping/initialize.
            handleMcpMessage(message)
                .then((response) => {
                    if (response) output.write(`${JSON.stringify(response)}\n`);
                })
                .catch((error) => {
                    const id = message && typeof message === 'object' ? (message.id ?? null) : null;
                    output.write(`${JSON.stringify({
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32603, message: error?.message || 'Internal error' }
                    })}\n`);
                });
        }
    });
}

const isMainModule = process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMainModule) {
    runMcpBridge();
}
