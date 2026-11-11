import express, { Express, NextFunction, Request, Response } from 'express';
import * as crypto from 'crypto';
import { Config } from '../Config';

const TAG = '[MCP]';
// Newest first; the first one is offered to clients asking for a version that is not listed
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export type McpContext = {
    // The URL of this server as the client reached it, with the pathname and a trailing slash
    baseUrl: string;
};

export type McpToolArgs = Record<string, unknown>;

export interface McpTool {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    // The tool only reads the state of the device
    readOnly?: boolean;
    handler(args: McpToolArgs, context: McpContext): Promise<McpContent[] | string>;
}

type JsonRpcId = string | number | null;

type JsonRpcResponse = {
    jsonrpc: '2.0';
    id: JsonRpcId;
    result?: unknown;
    error?: { code: number; message: string };
};

class RpcError extends Error {
    constructor(public readonly code: number, message: string) {
        super(message);
        // The build targets ES5, where subclasses of Error lose their prototype
        Object.setPrototypeOf(this, RpcError.prototype);
    }
}

/**
 * A Model Context Protocol server (Streamable HTTP transport, stateless: every POST gets a JSON response)
 * that lets AI agents see and drive the connected devices: POST <pathname>mcp
 */
export class McpServer {
    private static tools: Map<string, McpTool> = new Map();
    private static instructions: string[] = [];

    public static registerTools(tools: McpTool[], instructions?: string): void {
        tools.forEach((tool) => {
            this.tools.set(tool.name, tool);
        });
        if (instructions) {
            this.instructions.push(instructions);
        }
    }

    public static register(app: Express, pathname: string): void {
        const base = pathname.endsWith('/') ? pathname : `${pathname}/`;
        const endpoint = `${base}mcp`;
        const router = express.Router();
        router.use(this.checkAccess);
        router.post('/', express.json({ limit: '1mb' }), (req: Request, res: Response) => {
            this.onPost(req, res, base).catch((error: Error) => {
                console.error(TAG, error);
                if (!res.headersSent) {
                    res.status(500).json(this.errorResponse(null, INVALID_REQUEST, error.message));
                }
            });
        });
        // No server-initiated messages and no sessions: only POST is supported
        router.all('/', (_req: Request, res: Response) => {
            res.set('Allow', 'POST').status(405).json(this.errorResponse(null, INVALID_REQUEST, 'Method not allowed'));
        });
        router.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
            res.status(400).json(this.errorResponse(null, PARSE_ERROR, `Parse error: ${error.message}`));
        });
        app.use(endpoint, router);
        const { token } = Config.getInstance().mcp;
        console.log(TAG, `Endpoint: ${endpoint} (${token ? 'bearer token required' : 'no authorization'})`);
    }

    private static checkAccess = (req: Request, res: Response, next: NextFunction): void => {
        // A web page of another site must not be able to reach the devices through the browser of a user
        // (DNS rebinding, cross-site requests): browsers always send Origin with such requests
        const { origin, host } = req.headers;
        if (origin) {
            let originHost = '';
            try {
                originHost = new URL(origin).host;
            } catch (error: any) {
                // "null" and other opaque origins
            }
            if (originHost !== host) {
                res.status(403).json(McpServer.errorResponse(null, INVALID_REQUEST, 'Forbidden origin'));
                return;
            }
        }
        const { token } = Config.getInstance().mcp;
        if (token) {
            const expected = Buffer.from(`Bearer ${token}`);
            const received = Buffer.from(req.headers.authorization || '');
            if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
                res.set('WWW-Authenticate', 'Bearer')
                    .status(401)
                    .json(McpServer.errorResponse(null, INVALID_REQUEST, 'Unauthorized'));
                return;
            }
        }
        next();
    };

    private static errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
        return { jsonrpc: '2.0', id, error: { code, message } };
    }

    private static async onPost(req: Request, res: Response, base: string): Promise<void> {
        if (!req.is('application/json')) {
            res.status(415).json(this.errorResponse(null, INVALID_REQUEST, 'Content-Type must be application/json'));
            return;
        }
        const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0].trim() || req.protocol;
        const context: McpContext = { baseUrl: `${proto}://${req.headers.host}${base}` };
        const body = req.body;
        const messages: unknown[] = Array.isArray(body) ? body : [body];
        const responses: JsonRpcResponse[] = [];
        for (const message of messages) {
            const response = await this.handleMessage(message, context);
            if (response) {
                responses.push(response);
            }
        }
        if (!responses.length) {
            // Only notifications (or responses)
            res.status(202).end();
            return;
        }
        res.json(Array.isArray(body) ? responses : responses[0]);
    }

    private static async handleMessage(message: unknown, context: McpContext): Promise<JsonRpcResponse | undefined> {
        if (!message || typeof message !== 'object') {
            return this.errorResponse(null, INVALID_REQUEST, 'Invalid request');
        }
        const { jsonrpc, id, method, params } = message as Record<string, unknown>;
        if (jsonrpc !== '2.0') {
            return this.errorResponse(null, INVALID_REQUEST, 'Invalid request');
        }
        if (typeof method !== 'string') {
            // A response to a request of the server: there are none
            return;
        }
        if (typeof id !== 'string' && typeof id !== 'number') {
            // A notification, e.g. notifications/initialized
            return;
        }
        try {
            const result = await this.handleRequest(method, (params || {}) as Record<string, unknown>, context);
            return { jsonrpc: '2.0', id, result };
        } catch (error: any) {
            if (error instanceof RpcError) {
                return this.errorResponse(id, error.code, error.message);
            }
            console.error(TAG, error);
            return this.errorResponse(id, INVALID_REQUEST, error.message);
        }
    }

    private static async handleRequest(
        method: string,
        params: Record<string, unknown>,
        context: McpContext,
    ): Promise<unknown> {
        switch (method) {
            case 'initialize': {
                const requested = params.protocolVersion;
                const protocolVersion =
                    typeof requested === 'string' && PROTOCOL_VERSIONS.includes(requested)
                        ? requested
                        : PROTOCOL_VERSIONS[0];
                return {
                    protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'ws-scrcpy-plus', title: 'ws-scrcpy-plus', version: __VERSION__ },
                    instructions: this.instructions.join('\n\n'),
                };
            }
            case 'ping':
                return {};
            case 'tools/list':
                return {
                    tools: Array.from(this.tools.values()).map((tool) => {
                        const { name, title, description, inputSchema, readOnly } = tool;
                        return {
                            name,
                            title,
                            description,
                            inputSchema,
                            annotations: { title, readOnlyHint: !!readOnly, openWorldHint: !readOnly },
                        };
                    }),
                };
            case 'tools/call':
                return this.callTool(params, context);
            default:
                throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
    }

    private static async callTool(params: Record<string, unknown>, context: McpContext): Promise<unknown> {
        const { name } = params;
        const tool = typeof name === 'string' ? this.tools.get(name) : undefined;
        if (!tool) {
            throw new RpcError(INVALID_PARAMS, `Unknown tool: ${name}`);
        }
        const args = (params.arguments || {}) as McpToolArgs;
        const started = Date.now();
        // What an agent did to a device must be traceable
        const summary = JSON.stringify(args);
        const logLine = `${tool.name} ${summary.length > 300 ? `${summary.slice(0, 300)}…` : summary}`;
        try {
            const result = await tool.handler(args, context);
            console.log(TAG, `${logLine} (${Date.now() - started} ms)`);
            const content: McpContent[] = typeof result === 'string' ? [{ type: 'text', text: result }] : result;
            return { content, isError: false };
        } catch (error: any) {
            // Errors of a tool go back to the model, which can correct itself
            console.log(TAG, `${logLine} failed: ${error.message}`);
            return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
        }
    }
}
