import express, { Express, Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { Config } from '../Config';
import { AgentHub } from './AgentHub';
import { McpContent, McpContext, McpServer, McpTool, McpToolArgs } from './McpServer';

const TAG = '[MCP]';
const NAME_RE = /^[a-z0-9][a-z0-9_]{0,47}$/;
// Stands for the virtual display opened by the macro itself: its id changes at every run
const VIRTUAL_DISPLAY = '@virtual';
const OPEN_DISPLAY_TOOL = 'open_virtual_display';
const CLOSE_DISPLAY_TOOL = 'close_virtual_display';
const DEFAULT_STEP_DELAY = 700;
// At replay nobody looks before tapping: an element found by its text is waited for
const REPLAY_TEXT_TIMEOUT = 10;

type MacroStep = {
    tool: string;
    args: McpToolArgs;
};

type MacroParameter = {
    name: string;
    description?: string;
    default?: string;
};

type MacroResult = 'ui' | 'screenshot' | 'none';

export type Macro = {
    name: string;
    description: string;
    parameters: MacroParameter[];
    steps: MacroStep[];
    // What a run returns: the elements on screen at the end, a screenshot, or nothing
    result: MacroResult;
    // Pause before each step, in ms
    stepDelay: number;
    created: string;
};

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
    if (typeof value === 'string') {
        return map(value);
    }
    if (Array.isArray(value)) {
        return value.map((item) => mapStrings(item, map));
    }
    if (value && typeof value === 'object') {
        const result: Record<string, unknown> = {};
        Object.keys(value).forEach((key) => {
            result[key] = mapStrings((value as Record<string, unknown>)[key], map);
        });
        return result;
    }
    return value;
}

/**
 * Macros: what an agent did once, saved as a list of tool calls and replayed without a model in the loop.
 * A macro is run by an agent (run_macro, or its own tool macro_<name>) or by anything that can send an
 * HTTP request (POST api/macros/<name>/run): it turns a screen flow of an app into an API.
 */
export class Macros {
    private static recording?: MacroStep[];
    // Virtual displays opened while recording / running (see VIRTUAL_DISPLAY)
    private static openedDisplays: number[] = [];
    // The steps of a macro run while recording are not recorded one by one: the run is
    private static running = 0;

    private static get dir(): string {
        return Config.getInstance().mcp.macrosDir;
    }

    public static init(): void {
        McpServer.onToolSucceeded = (tool: McpTool, args: McpToolArgs) => {
            const recordable = typeof tool.recordable === 'boolean' ? tool.recordable : !tool.readOnly;
            if (this.recording && recordable && !this.running) {
                this.recording.push({ tool: tool.name, args: { ...args } });
            }
        };
        McpServer.registerTools(this.getTools());
        McpServer.addToolProvider(() => this.list().map((macro) => this.asTool(macro)));
    }

    // Told by open_virtual_display
    public static noteVirtualDisplay(displayId: number): void {
        this.openedDisplays.push(displayId);
    }

    private static file(name: string): string {
        if (!NAME_RE.test(name)) {
            throw Error(`"${name}" is not a macro name (lowercase letters, digits and _, at most 48 characters)`);
        }
        return path.join(this.dir, `${name}.json`);
    }

    public static list(): Macro[] {
        let files: string[];
        try {
            files = fs.readdirSync(this.dir);
        } catch (error: any) {
            return [];
        }
        const macros: Macro[] = [];
        files
            .filter((file) => file.endsWith('.json'))
            .sort()
            .forEach((file) => {
                try {
                    macros.push(JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')));
                } catch (error: any) {
                    console.error(TAG, `Invalid macro ${file}: ${error.message}`);
                }
            });
        return macros;
    }

    public static get(name: string): Macro {
        const file = this.file(name);
        if (!fs.existsSync(file)) {
            throw Error(`No macro "${name}" (see list_macros)`);
        }
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }

    private static save(macro: Macro): void {
        const file = this.file(macro.name);
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(macro, null, 2));
    }

    private static parseSteps(value: unknown): MacroStep[] {
        if (!Array.isArray(value) || !value.length) {
            throw Error('"steps" must be a list of {tool, args}');
        }
        return value.map((step, index) => {
            if (!step || typeof step.tool !== 'string') {
                throw Error(`Step ${index + 1} has no "tool"`);
            }
            return { tool: step.tool, args: step.args && typeof step.args === 'object' ? step.args : {} };
        });
    }

    private static create(args: McpToolArgs): Macro {
        const name = String(args.name || '');
        this.file(name);
        const description = String(args.description || '').trim();
        if (!description) {
            throw Error('"description" is required: it tells the agents when to use the macro');
        }
        let steps: MacroStep[];
        if (args.steps !== undefined) {
            steps = this.parseSteps(args.steps);
        } else {
            if (!this.recording) {
                throw Error('Nothing is being recorded: call record_macro first, or pass "steps"');
            }
            if (!this.recording.length) {
                throw Error('No step was recorded since record_macro');
            }
            const lastDisplay = this.openedDisplays[this.openedDisplays.length - 1];
            steps = this.recording.map((step) => {
                // The device is chosen when the macro runs
                const { device: _device, ...stepArgs } = step.args;
                if (typeof lastDisplay === 'number' && Number(stepArgs.display) === lastDisplay) {
                    stepArgs.display = VIRTUAL_DISPLAY;
                }
                return { tool: step.tool, args: stepArgs };
            });
        }
        const parameters: MacroParameter[] = [];
        const given = Array.isArray(args.parameters) ? args.parameters : [];
        given.forEach((item: Record<string, unknown>) => {
            const parameter = String((item && item.name) || '');
            if (!/^[a-z][a-z0-9_]*$/i.test(parameter) || parameter === 'device') {
                throw Error(`"${parameter}" is not a parameter name`);
            }
            const value = item.value === undefined ? undefined : String(item.value);
            if (value) {
                // The value typed while recording becomes the placeholder (and the default)
                steps = steps.map((step) => ({
                    tool: step.tool,
                    args: mapStrings(step.args, (text) => text.split(value).join(`{{${parameter}}}`)) as McpToolArgs,
                }));
            }
            parameters.push({
                name: parameter,
                description: item.description ? String(item.description) : undefined,
                default: value !== undefined ? value : item.default === undefined ? undefined : String(item.default),
            });
        });
        const result = args.result === undefined ? 'ui' : String(args.result);
        if (result !== 'ui' && result !== 'screenshot' && result !== 'none') {
            throw Error('"result" must be ui, screenshot or none');
        }
        const stepDelay = typeof args.step_delay_ms === 'number' ? args.step_delay_ms : DEFAULT_STEP_DELAY;
        return {
            name,
            description,
            parameters,
            steps,
            result,
            stepDelay: Math.min(Math.max(0, stepDelay), 60000),
            created: new Date().toISOString(),
        };
    }

    public static async run(macro: Macro, args: McpToolArgs, context: McpContext): Promise<McpContent[]> {
        const values: Record<string, string> = {};
        macro.parameters.forEach((parameter) => {
            const value = args[parameter.name];
            if (value !== undefined && value !== null) {
                values[parameter.name] = String(value);
            } else if (parameter.default !== undefined) {
                values[parameter.name] = parameter.default;
            } else {
                throw Error(`The macro "${macro.name}" needs "${parameter.name}"`);
            }
        });
        const device = typeof args.device === 'string' && args.device ? args.device : undefined;
        const firstOpened = this.openedDisplays.length;
        const closed: number[] = [];
        let lastDisplay: unknown;
        const resolve = (stepArgs: McpToolArgs): McpToolArgs => {
            const resolved = mapStrings(stepArgs, (text) =>
                text.replace(/\{\{(\w+)\}\}/g, (match, name) => (name in values ? values[name] : match)),
            ) as McpToolArgs;
            if (device) {
                resolved.device = device;
            }
            if (resolved.display === VIRTUAL_DISPLAY) {
                const opened = this.openedDisplays[this.openedDisplays.length - 1];
                if (this.openedDisplays.length <= firstOpened || opened === undefined) {
                    throw Error(`The macro uses a virtual display before opening one (${OPEN_DISPLAY_TOOL})`);
                }
                resolved.display = opened;
            }
            return resolved;
        };
        console.log(TAG, `Macro ${macro.name} ${JSON.stringify(values)}`);
        this.running++;
        try {
            for (let index = 0; index < macro.steps.length; index++) {
                const step = macro.steps[index];
                AgentHub.assertRunning();
                if (index > 0) {
                    await sleep(macro.stepDelay);
                }
                const stepArgs = resolve(step.args);
                if (step.tool === 'tap' && stepArgs.text && stepArgs.timeout_s === undefined) {
                    stepArgs.timeout_s = REPLAY_TEXT_TIMEOUT;
                }
                if (stepArgs.display !== undefined) {
                    lastDisplay = stepArgs.display;
                }
                if (step.tool === CLOSE_DISPLAY_TOOL) {
                    closed.push(Number(stepArgs.display));
                }
                try {
                    await McpServer.invoke(step.tool, stepArgs, context);
                } catch (error: any) {
                    throw Error(
                        `Macro "${macro.name}" failed at step ${index + 1}/${macro.steps.length} ` +
                            `(${step.tool} ${JSON.stringify(stepArgs)}): ${error.message}`,
                    );
                }
            }
            const content: McpContent[] = [
                { type: 'text', text: `Macro "${macro.name}" done (${macro.steps.length} steps).` },
            ];
            if (macro.result !== 'none') {
                await sleep(macro.stepDelay);
                const lookArgs: McpToolArgs = {};
                if (device) {
                    lookArgs.device = device;
                }
                if (lastDisplay !== undefined && !closed.includes(Number(lastDisplay))) {
                    lookArgs.display = lastDisplay;
                }
                // The accessibility tree only covers the main display
                const tool = macro.result === 'ui' && !lookArgs.display ? 'get_ui' : 'screenshot';
                content.push(...(await McpServer.invoke(tool, lookArgs, context)));
            }
            return content;
        } finally {
            this.running--;
            // The displays opened by the run do not outlive it
            const opened = this.openedDisplays.splice(firstOpened);
            for (const display of opened) {
                if (!closed.includes(display)) {
                    const closeArgs: McpToolArgs = { display };
                    if (device) {
                        closeArgs.device = device;
                    }
                    await McpServer.invoke(CLOSE_DISPLAY_TOOL, closeArgs, context).catch(() => undefined);
                }
            }
        }
    }

    private static asTool(macro: Macro): McpTool {
        const properties: Record<string, unknown> = {
            device: { type: 'string', description: 'Serial or model of the device. Optional with a single device.' },
        };
        const required: string[] = [];
        macro.parameters.forEach((parameter) => {
            const hasDefault = parameter.default !== undefined;
            properties[parameter.name] = {
                type: 'string',
                description: `${parameter.description || parameter.name}${
                    hasDefault ? ` (default: ${parameter.default})` : ''
                }`,
            };
            if (!hasDefault) {
                required.push(parameter.name);
            }
        });
        return {
            name: `macro_${macro.name}`,
            title: `Macro: ${macro.name}`,
            description: `${macro.description} (a recorded macro of ${macro.steps.length} steps, replayed as it is)`,
            inputSchema: { type: 'object', properties, required },
            handler: (args, context) => this.run(macro, args, context),
        };
    }

    private static summary(macro: Macro): string {
        const parameters = macro.parameters.map((parameter) => parameter.name).join(', ');
        return `${macro.name}(${parameters}) — ${macro.description} [${macro.steps.length} steps]`;
    }

    private static getTools(): McpTool[] {
        return [
            {
                name: 'record_macro',
                title: 'Start recording a macro',
                description:
                    'Starts recording: from now on every successful call of a tool that acts (tap, type_text, ' +
                    'launch_app, wait_for…) becomes a step. Do the task once, cleanly, then call save_macro. ' +
                    'Prefer tap with "text" over coordinates: it survives layout changes. Calling it again ' +
                    'restarts the recording.',
                inputSchema: { type: 'object', properties: {} },
                recordable: false,
                handler: async (): Promise<string> => {
                    this.recording = [];
                    this.openedDisplays = [];
                    return 'Recording. Perform the task, then call save_macro.';
                },
            },
            {
                name: 'save_macro',
                title: 'Save a macro',
                description:
                    'Saves the recorded steps (or the given "steps") as a macro that can be replayed without ' +
                    'looking at the screen: by run_macro, by its own tool macro_<name> (listed when the client ' +
                    'reconnects), or by POST api/macros/<name>/run. "parameters" turn a value used while ' +
                    'recording into an argument of the macro: every occurrence of "value" in the steps becomes ' +
                    'the placeholder {{name}}. To fix a macro: get_macro, edit the steps, save_macro with "steps".',
                inputSchema: {
                    type: 'object',
                    properties: {
                        name: { type: 'string', description: 'Lowercase letters, digits and _.' },
                        description: { type: 'string', description: 'What it does and returns, for the agents.' },
                        parameters: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    name: { type: 'string' },
                                    description: { type: 'string' },
                                    value: { type: 'string', description: 'The value used while recording.' },
                                },
                                required: ['name'],
                            },
                        },
                        result: {
                            type: 'string',
                            enum: ['ui', 'screenshot', 'none'],
                            description: 'What a run returns: the elements on screen at the end (default), …',
                        },
                        step_delay_ms: {
                            type: 'integer',
                            description: `Pause between steps (default ${DEFAULT_STEP_DELAY}).`,
                        },
                        steps: {
                            type: 'array',
                            description: 'Instead of the recording: [{tool, args}].',
                            items: { type: 'object' },
                        },
                    },
                    required: ['name', 'description'],
                },
                recordable: false,
                handler: async (args): Promise<string> => {
                    const macro = this.create(args);
                    this.save(macro);
                    this.recording = undefined;
                    return `Saved:\n${JSON.stringify(macro, null, 2)}`;
                },
            },
            {
                name: 'list_macros',
                title: 'List macros',
                description: 'Lists the saved macros: name(parameters), description, number of steps.',
                inputSchema: { type: 'object', properties: {} },
                readOnly: true,
                handler: async (): Promise<string> => {
                    const macros = this.list();
                    return macros.length ? macros.map((macro) => this.summary(macro)).join('\n') : 'No macros.';
                },
            },
            {
                name: 'get_macro',
                title: 'Show a macro',
                description: 'Returns a macro as JSON, with its steps.',
                inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
                readOnly: true,
                handler: async (args): Promise<string> => JSON.stringify(this.get(String(args.name)), null, 2),
            },
            {
                name: 'delete_macro',
                title: 'Delete a macro',
                description: 'Deletes a saved macro.',
                inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
                recordable: false,
                handler: async (args): Promise<string> => {
                    const macro = this.get(String(args.name));
                    fs.unlinkSync(this.file(macro.name));
                    return `Deleted ${macro.name}`;
                },
            },
            {
                name: 'run_macro',
                title: 'Run a macro',
                description:
                    'Replays a saved macro (see list_macros) and returns what it shows at the end. Much faster ' +
                    'than doing the task step by step. If it fails, the error tells the step: do the task by ' +
                    'hand, or fix the macro.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        name: { type: 'string' },
                        args: { type: 'object', description: 'Values of the parameters of the macro.' },
                        device: { type: 'string', description: 'Serial or model. Optional with a single device.' },
                    },
                    required: ['name'],
                },
                handler: async (args, context): Promise<McpContent[]> => {
                    const macro = this.get(String(args.name));
                    const macroArgs = { ...((args.args as McpToolArgs) || {}) };
                    if (args.device) {
                        macroArgs.device = args.device;
                    }
                    return this.run(macro, macroArgs, context);
                },
            },
        ];
    }

    /**
     * The macros over plain HTTP, for what is not an MCP client (home automation, cron, scripts):
     * GET api/macros, POST api/macros/<name>/run with a JSON body {"device": …, <parameter>: …}
     */
    public static register(app: Express, base: string): void {
        const router = express.Router();
        router.use(McpServer.checkAccess);
        router.get('/', (_req: Request, res: Response) => {
            res.json(
                this.list().map((macro) => {
                    const { name, description, parameters } = macro;
                    return { name, description, parameters };
                }),
            );
        });
        router.post('/:name/run', express.json({ limit: '100kb' }), (req: Request, res: Response) => {
            let macro: Macro;
            try {
                macro = this.get(req.params.name);
            } catch (error: any) {
                res.status(404).json({ ok: false, error: error.message });
                return;
            }
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            this.run(macro, body, McpServer.getContext(req, base))
                .then((content) => {
                    const text: string[] = [];
                    let image: string | undefined;
                    content.forEach((item) => {
                        if (item.type === 'text') {
                            text.push(item.text);
                        } else {
                            image = item.data;
                        }
                    });
                    res.json({ ok: true, text: text.join('\n'), image });
                })
                .catch((error: Error) => {
                    res.status(AgentHub.isStopped() ? 409 : 500).json({ ok: false, error: error.message });
                });
        });
        app.use(`${base}api/macros`, router);
    }
}
