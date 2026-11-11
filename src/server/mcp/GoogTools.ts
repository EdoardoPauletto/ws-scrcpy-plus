import { AppLinks } from '../goog-device/AppLinks';
import { AdbExtended } from '../goog-device/adb';
import { Device } from '../goog-device/Device';
import { ControlCenter } from '../goog-device/services/ControlCenter';
import { Config } from '../Config';
import { DeviceState } from '../../common/DeviceState';
import { deviceSlug, PACKAGE_NAME_RE } from '../../common/AppLink';
import { McpContent, McpContext, McpTool, McpToolArgs } from './McpServer';
import { decodePng, encodePng, scaleDown } from './Png';

const COMMAND_TIMEOUT = 30000;
const MAX_OUTPUT = 20000;
const UI_DUMP_PATH = '/data/local/tmp/ws-scrcpy-ui.xml';
const DEFAULT_SCREENSHOT_SIZE = 1024;

export const GOOG_INSTRUCTIONS = [
    'Tools to see and control the Android devices connected to this ws-scrcpy server.',
    'Usual loop: look (`get_ui` is cheap and gives exact coordinates; `screenshot` shows what has no text),',
    'act (`tap`, `swipe`, `type_text`, `press_key`, `launch_app`, `open_url`), then look again to check the result.',
    'Coordinates are always device pixels: a screenshot is scaled down, its text says by how much.',
    'The `device` argument (serial or model, see `list_devices`) can be omitted when a single device is connected.',
    '`device_status` tells if the screen is off or locked: `wake_up` turns it on and dismisses a lock screen ' +
        'without PIN (a PIN, pattern or fingerprint needs the user).',
].join(' ');

const DEVICE_PROPERTY = {
    type: 'string',
    description: 'Serial or model of the device (see list_devices). Optional when a single device is connected.',
};

type UiElement = {
    cls: string;
    text: string;
    desc: string;
    id: string;
    bounds: [number, number, number, number];
    flags: string[];
};

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            reject(Error(`${what}: no answer from the device in ${ms / 1000} s`));
        }, ms);
        promise.then(
            (value) => {
                clearTimeout(timeoutId);
                resolve(value);
            },
            (error) => {
                clearTimeout(timeoutId);
                reject(error);
            },
        );
    });
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function truncate(output: string, max = MAX_OUTPUT): string {
    if (output.length <= max) {
        return output;
    }
    return `${output.slice(0, max)}\n… (${output.length - max} more characters)`;
}

function optString(args: McpToolArgs, name: string): string | undefined {
    const value = args[name];
    if (value === undefined || value === null || value === '') {
        return;
    }
    if (typeof value !== 'string') {
        throw Error(`"${name}" must be a string`);
    }
    return value;
}

function reqString(args: McpToolArgs, name: string): string {
    const value = optString(args, name);
    if (value === undefined) {
        throw Error(`"${name}" is required`);
    }
    return value;
}

function optInt(args: McpToolArgs, name: string, min: number, max: number): number | undefined {
    const value = args[name];
    if (value === undefined || value === null) {
        return;
    }
    // Some clients send numbers as strings
    const num = typeof value === 'string' ? parseFloat(value) : value;
    if (typeof num !== 'number' || !isFinite(num)) {
        throw Error(`"${name}" must be a number`);
    }
    const int = Math.round(num);
    if (int < min || int > max) {
        throw Error(`"${name}" must be between ${min} and ${max}`);
    }
    return int;
}

function reqPackage(args: McpToolArgs): string {
    const packageName = reqString(args, 'package');
    if (!PACKAGE_NAME_RE.test(packageName)) {
        throw Error(`"${packageName}" is not a package name (see list_apps)`);
    }
    return packageName;
}

function connectedDevices(): Device[] {
    const controlCenter = ControlCenter.getInstance();
    const devices: Device[] = [];
    controlCenter.getDevices().forEach((descriptor) => {
        const device = descriptor.state === DeviceState.DEVICE ? controlCenter.getDevice(descriptor.udid) : undefined;
        if (device) {
            devices.push(device);
        }
    });
    return devices;
}

function slugOf(device: Device): string {
    return deviceSlug(device.descriptor['ro.product.model'], device.udid);
}

function resolveDevice(args: McpToolArgs): Device {
    const name = optString(args, 'device');
    if (name) {
        const descriptor = AppLinks.findDescriptor(name);
        const device = descriptor && ControlCenter.getInstance().getDevice(descriptor.udid);
        if (!device) {
            throw Error(`Device "${name}" is not connected (see list_devices)`);
        }
        return device;
    }
    const devices = connectedDevices();
    if (!devices.length) {
        throw Error('No device is connected');
    }
    if (devices.length > 1) {
        const names = devices.map((device) => `${slugOf(device)} (${device.udid})`).join(', ');
        throw Error(`Several devices are connected, pass "device": ${names}`);
    }
    return devices[0];
}

function shell(device: Device, command: string, timeout = COMMAND_TIMEOUT): Promise<string> {
    return withTimeout(device.runShellCommandAdbKit(command), timeout, 'adb shell');
}

async function screenSize(device: Device): Promise<{ width: number; height: number }> {
    const output = await shell(device, 'wm size');
    // "Override size" (after the physical one) is the one in use
    const sizes = output.match(/(\d+)x(\d+)/g);
    if (!sizes) {
        throw Error(`Unknown screen size: ${output}`);
    }
    const [width, height] = sizes[sizes.length - 1].split('x').map((value) => parseInt(value, 10));
    return { width, height };
}

function decodeEntities(value: string): string {
    return value
        .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(parseInt(code, 10)))
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

// Keeps what matters to act on a screen: the nodes with a text/description and the ones that can be operated
export function parseUiDump(xml: string): UiElement[] {
    const elements: UiElement[] = [];
    const nodeRe = /<node\b([^>]*)>/g;
    let node: RegExpExecArray | null;
    while ((node = nodeRe.exec(xml))) {
        const attrs: Record<string, string> = {};
        const attrRe = /([\w-]+)="([^"]*)"/g;
        let attr: RegExpExecArray | null;
        while ((attr = attrRe.exec(node[1]))) {
            attrs[attr[1]] = attr[2];
        }
        const bounds = (attrs.bounds || '').match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
        if (!bounds) {
            continue;
        }
        const [x1, y1, x2, y2] = bounds.slice(1).map((value) => parseInt(value, 10));
        if (x2 <= x1 || y2 <= y1) {
            continue;
        }
        const cls = (attrs.class || '').split('.').pop() || '';
        const flags: string[] = [];
        if (attrs.clickable === 'true') {
            flags.push('clickable');
        }
        if (attrs['long-clickable'] === 'true') {
            flags.push('long-clickable');
        }
        if (attrs.scrollable === 'true') {
            flags.push('scrollable');
        }
        if (/EditText/.test(cls)) {
            flags.push('editable');
        }
        if (attrs.checkable === 'true') {
            flags.push(attrs.checked === 'true' ? 'checked' : 'unchecked');
        }
        if (attrs.selected === 'true') {
            flags.push('selected');
        }
        if (attrs.focused === 'true') {
            flags.push('focused');
        }
        if (attrs.enabled === 'false') {
            flags.push('disabled');
        }
        const text = decodeEntities(attrs.text || '');
        const desc = decodeEntities(attrs['content-desc'] || '');
        const operable = flags.some((flag) => flag !== 'disabled' && flag !== 'long-clickable');
        if (!text && !desc && !operable) {
            continue;
        }
        elements.push({
            cls,
            text: attrs.password === 'true' ? '•••' : text,
            desc,
            id: (attrs['resource-id'] || '').replace(/^.*:id\//, ''),
            bounds: [x1, y1, x2, y2],
            flags,
        });
    }
    return elements;
}

function center(element: UiElement): [number, number] {
    const [x1, y1, x2, y2] = element.bounds;
    return [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)];
}

function oneLine(value: string): string {
    const flat = value.replace(/\s+/g, ' ').trim();
    return JSON.stringify(flat.length > 120 ? `${flat.slice(0, 120)}…` : flat);
}

function formatElement(element: UiElement): string {
    const [x, y] = center(element);
    const parts = [element.cls || 'View'];
    if (element.text) {
        parts.push(oneLine(element.text));
    }
    if (element.desc && element.desc !== element.text) {
        parts.push(`desc=${oneLine(element.desc)}`);
    }
    if (element.id) {
        parts.push(`id=${element.id}`);
    }
    parts.push(`@(${x},${y})`);
    if (element.flags.includes('scrollable')) {
        const [x1, y1, x2, y2] = element.bounds;
        parts.push(`bounds=[${x1},${y1}][${x2},${y2}]`);
    }
    if (element.flags.length) {
        parts.push(`[${element.flags.join(', ')}]`);
    }
    return parts.join(' ');
}

async function dumpUi(device: Device): Promise<UiElement[]> {
    const xml = await shell(
        device,
        `uiautomator dump ${UI_DUMP_PATH} >/dev/null 2>&1; cat ${UI_DUMP_PATH} 2>/dev/null; rm -f ${UI_DUMP_PATH}`,
    );
    if (!xml.includes('<hierarchy')) {
        throw Error(
            'The UI hierarchy is not available right now (the screen keeps changing: video, animation, game; ' +
                'or the window is protected). Use screenshot instead.',
        );
    }
    return parseUiDump(xml);
}

function findByText(elements: UiElement[], query: string): UiElement[] {
    const wanted = query.trim().toLowerCase();
    const labels = (element: UiElement) => [element.text, element.desc].map((label) => label.trim().toLowerCase());
    const exact = elements.filter((element) => labels(element).includes(wanted));
    if (exact.length) {
        return exact;
    }
    return elements.filter((element) => labels(element).some((label) => label.includes(wanted)));
}

async function takeScreenshot(device: Device, maxSize: number): Promise<McpContent[]> {
    const client = AdbExtended.createClient();
    const png: Buffer = await withTimeout(
        client.screencap(device.udid).then(AdbExtended.util.readAll),
        COMMAND_TIMEOUT,
        'screencap',
    );
    if (!png.length) {
        throw Error('The device returned an empty screenshot (protected content, or the screen is off)');
    }
    let data = png;
    let info: string;
    try {
        const full = decodePng(png);
        const scaled = scaleDown(full, maxSize);
        data = encodePng(scaled);
        if (scaled === full) {
            info = `Screenshot ${full.width}x${full.height}, same as the screen: image coordinates are device pixels.`;
        } else {
            const factor = (full.width / scaled.width).toFixed(4);
            info =
                `Screenshot ${scaled.width}x${scaled.height} of a ${full.width}x${full.height} screen. ` +
                `Device coordinates (tap, swipe) = image coordinates x ${factor}.`;
        }
    } catch (error: any) {
        info = `Screenshot at the size of the screen (not scaled: ${error.message}).`;
    }
    return [
        { type: 'text', text: info },
        { type: 'image', data: data.toString('base64'), mimeType: 'image/png' },
    ];
}

function parseStatus(output: string): Record<string, unknown> {
    const find = (re: RegExp): string | undefined => {
        const matches = output.match(re);
        return matches ? matches[matches.length - 1] : undefined;
    };
    const last = (re: RegExp): string | undefined => {
        const all = output.match(new RegExp(re.source, 'g'));
        return all ? all[all.length - 1].replace(re, '$1') : undefined;
    };
    const batteryStatus: Record<string, string> = {
        '2': 'charging',
        '3': 'discharging',
        '4': 'not charging',
        '5': 'full',
    };
    const sizes = output.match(/(?:Physical|Override) size: (\d+x\d+)/g) || [];
    const level = find(/^\s*level: (\d+)/m);
    const status = find(/^\s*status: (\d+)/m);
    const wakefulness = find(/mWakefulness=(\w+)/);
    const locked = /isKeyguardShowing=true|mDreamingLockscreen=true/.test(output);
    return {
        screen: sizes.length ? sizes[sizes.length - 1].replace(/^.*: /, '') : undefined,
        density: last(/(?:Physical|Override) density: (\d+)/),
        // "Awake": the screen is on; "Asleep"/"Dozing": it is off (wake_up)
        wakefulness,
        locked,
        focusedWindow: last(/mCurrentFocus=(?:Window\{\S+ \S+ )?([^}\n]+)\}?/),
        focusedApp: last(/mFocusedApp=(?:ActivityRecord\{\S+ \S+ )?(\S+)/),
        battery: level !== undefined ? `${level}%` : undefined,
        batteryStatus: status !== undefined ? batteryStatus[status] || status : undefined,
    };
}

const tools: McpTool[] = [
    {
        name: 'list_devices',
        title: 'List devices',
        description:
            'Lists the Android devices known to this server: serial, model (usable as the "device" argument), ' +
            'state, Android version.',
        inputSchema: { type: 'object', properties: {} },
        readOnly: true,
        handler: async (): Promise<string> => {
            const devices = ControlCenter.getInstance()
                .getDevices()
                .map((descriptor) => ({
                    serial: descriptor.udid,
                    model: deviceSlug(descriptor['ro.product.model'], descriptor.udid),
                    manufacturer: descriptor['ro.product.manufacturer'],
                    state: descriptor.state,
                    android: descriptor['ro.build.version.release'],
                    sdk: descriptor['ro.build.version.sdk'],
                    streamServerRunning: descriptor.pid !== -1,
                }));
            return devices.length ? JSON.stringify(devices, null, 2) : 'No devices.';
        },
    },
    {
        name: 'device_status',
        title: 'Device status',
        description:
            'Screen size, whether the screen is on (wakefulness) and locked, the focused window/app, the battery.',
        inputSchema: { type: 'object', properties: { device: DEVICE_PROPERTY } },
        readOnly: true,
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const output = await shell(
                device,
                [
                    'wm size',
                    'wm density',
                    'dumpsys power | grep -E "mWakefulness="',
                    'dumpsys window | grep -E "mCurrentFocus=|mFocusedApp=|isKeyguardShowing=|mDreamingLockscreen="',
                    'dumpsys battery | grep -E "level:|status:"',
                ].join('; '),
            );
            return JSON.stringify({ device: slugOf(device), ...parseStatus(output) }, null, 2);
        },
    },
    {
        name: 'wake_up',
        title: 'Wake up and unlock',
        description:
            'Turns the screen on and dismisses the lock screen. A lock screen protected by a PIN, pattern or ' +
            'biometrics stays locked: ask the user to unlock the device (the result tells).',
        inputSchema: { type: 'object', properties: { device: DEVICE_PROPERTY } },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const output = await shell(
                device,
                'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; sleep 1; ' +
                    'dumpsys window | grep -E "isKeyguardShowing=|mDreamingLockscreen="',
            );
            const locked = /isKeyguardShowing=true|mDreamingLockscreen=true/.test(output);
            return locked
                ? 'The screen is on, but the device is still locked: the user has to unlock it.'
                : 'The screen is on and unlocked.';
        },
    },
    {
        name: 'screenshot',
        title: 'Screenshot',
        description:
            'Takes a screenshot of the main display, scaled down for the model. Its text gives the factor that ' +
            'turns image coordinates into the device coordinates expected by tap and swipe. Prefer get_ui when ' +
            'the screen is made of standard widgets: it is cheaper and its coordinates are exact.',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                max_size: {
                    type: 'integer',
                    description: `Longest side of the image in pixels (default ${DEFAULT_SCREENSHOT_SIZE}; more to read small text).`,
                    minimum: 128,
                    maximum: 4096,
                },
            },
        },
        readOnly: true,
        handler: async (args): Promise<McpContent[]> => {
            const device = resolveDevice(args);
            return takeScreenshot(device, optInt(args, 'max_size', 128, 4096) || DEFAULT_SCREENSHOT_SIZE);
        },
    },
    {
        name: 'get_ui',
        title: 'Read the screen (UI elements)',
        description:
            'Lists the elements on screen from the accessibility tree: class, text, description, id, center ' +
            '@(x,y) in device pixels and state (clickable, editable, checked…). Takes 2-3 s. Not available ' +
            'while the screen keeps changing (video, games) and blind to custom-drawn content: use screenshot.',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                filter: {
                    type: 'string',
                    description: 'Only the elements whose text, description or id contains this (case-insensitive).',
                },
            },
        },
        readOnly: true,
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const filter = optString(args, 'filter')?.toLowerCase();
            let elements = await dumpUi(device);
            const total = elements.length;
            if (filter) {
                elements = elements.filter((element) =>
                    [element.text, element.desc, element.id].some((value) => value.toLowerCase().includes(filter)),
                );
            }
            if (!elements.length) {
                return filter ? `No element matches "${filter}" (${total} on screen).` : 'No element on screen.';
            }
            return truncate(elements.map(formatElement).join('\n'));
        },
    },
    {
        name: 'tap',
        title: 'Tap',
        description:
            'Taps at x,y (device pixels), or on the element whose text or description matches "text" (exact ' +
            'match first, then contains; looked up with get_ui). "duration_ms" makes it a long press.',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                x: { type: 'integer' },
                y: { type: 'integer' },
                text: { type: 'string', description: 'Text or description of the element to tap, instead of x,y.' },
                duration_ms: { type: 'integer', description: 'Hold time for a long press (e.g. 800).' },
            },
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const duration = optInt(args, 'duration_ms', 0, 10000);
            const text = optString(args, 'text');
            let x = optInt(args, 'x', 0, 100000);
            let y = optInt(args, 'y', 0, 100000);
            let note = '';
            if (text) {
                const matches = findByText(await dumpUi(device), text);
                if (!matches.length) {
                    throw Error(`No element with the text "${text}" on screen (see get_ui)`);
                }
                [x, y] = center(matches[0]);
                note = `: ${formatElement(matches[0])}`;
                if (matches.length > 1) {
                    note += `\n${matches.length - 1} more match(es), not tapped:\n`;
                    note += matches.slice(1, 6).map(formatElement).join('\n');
                }
            }
            if (x === undefined || y === undefined) {
                throw Error('Pass "x" and "y", or "text"');
            }
            const command = duration ? `input swipe ${x} ${y} ${x} ${y} ${duration}` : `input tap ${x} ${y}`;
            const output = await shell(device, command);
            if (output) {
                throw Error(output);
            }
            return `${duration ? 'Long-pressed' : 'Tapped'} (${x},${y})${note}`;
        },
    },
    {
        name: 'swipe',
        title: 'Swipe / scroll',
        description:
            'Swipes from x1,y1 to x2,y2 (device pixels), or across the middle of the screen in a "direction": ' +
            'the direction is the one of the finger, so "up" scrolls the content down (shows what is below).',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
                x1: { type: 'integer' },
                y1: { type: 'integer' },
                x2: { type: 'integer' },
                y2: { type: 'integer' },
                duration_ms: { type: 'integer', description: 'Default 300; slower swipes scroll less far.' },
            },
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const duration = optInt(args, 'duration_ms', 1, 10000) || 300;
            const direction = optString(args, 'direction');
            let points = ['x1', 'y1', 'x2', 'y2'].map((name) => optInt(args, name, 0, 100000));
            if (direction) {
                const { width, height } = await screenSize(device);
                const cx = Math.round(width / 2);
                const cy = Math.round(height / 2);
                const dx = Math.round(width * 0.35);
                const dy = Math.round(height * 0.3);
                const byDirection: Record<string, number[]> = {
                    up: [cx, cy + dy, cx, cy - dy],
                    down: [cx, cy - dy, cx, cy + dy],
                    left: [cx + dx, cy, cx - dx, cy],
                    right: [cx - dx, cy, cx + dx, cy],
                };
                if (!byDirection[direction]) {
                    throw Error('"direction" must be up, down, left or right');
                }
                points = byDirection[direction];
            }
            if (points.some((point) => point === undefined)) {
                throw Error('Pass "direction", or "x1", "y1", "x2" and "y2"');
            }
            const output = await shell(device, `input swipe ${points.join(' ')} ${duration}`);
            if (output) {
                throw Error(output);
            }
            return `Swiped (${points[0]},${points[1]}) -> (${points[2]},${points[3]}) in ${duration} ms`;
        },
    },
    {
        name: 'type_text',
        title: 'Type text',
        description:
            'Types text into the focused field (tap it first). ASCII only: accented letters and emoji are not ' +
            'supported by the Android input command. "submit" presses Enter at the end.',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                text: { type: 'string' },
                submit: { type: 'boolean', description: 'Press Enter after the text.' },
            },
            required: ['text'],
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const text = reqString(args, 'text');
            const unsupported = text.match(/[^\x20-\x7e\n]/);
            if (unsupported) {
                throw Error(
                    `"${unsupported[0]}" cannot be typed: the Android input command only accepts ASCII. ` +
                        'Type it without accents, or use the on-screen keyboard with tap.',
                );
            }
            const commands: string[] = [];
            text.split('\n').forEach((line, index) => {
                if (index > 0) {
                    commands.push('input keyevent KEYCODE_ENTER');
                }
                if (line) {
                    // `input text` takes %s for a space
                    commands.push(`input text ${shellQuote(line.replace(/ /g, '%s'))}`);
                }
            });
            if (args.submit === true) {
                commands.push('input keyevent KEYCODE_ENTER');
            }
            const output = await shell(device, commands.join(' && '));
            if (output) {
                throw Error(output);
            }
            return `Typed ${text.length} character(s)${args.submit === true ? ' and pressed Enter' : ''}`;
        },
    },
    {
        name: 'press_key',
        title: 'Press a key',
        description:
            'Presses an Android key by KeyEvent name without the KEYCODE_ prefix: HOME, BACK, APP_SWITCH, ENTER, ' +
            'DEL, TAB, ESCAPE, WAKEUP, SLEEP, POWER, VOLUME_UP, VOLUME_DOWN, MEDIA_PLAY_PAUSE, DPAD_UP… ' +
            '"repeat" presses it several times.',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                key: { type: 'string' },
                repeat: { type: 'integer', minimum: 1, maximum: 50 },
            },
            required: ['key'],
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const key = reqString(args, 'key')
                .trim()
                .toUpperCase()
                .replace(/^KEYCODE_/, '');
            if (!/^[A-Z0-9_]+$/.test(key)) {
                throw Error(`"${key}" is not a key name`);
            }
            const repeat = optInt(args, 'repeat', 1, 50) || 1;
            const code = /^\d+$/.test(key) ? key : `KEYCODE_${key}`;
            const output = await shell(device, `input keyevent ${new Array(repeat).fill(code).join(' ')}`);
            if (output) {
                throw Error(output);
            }
            return `Pressed ${key}${repeat > 1 ? ` x${repeat}` : ''}`;
        },
    },
    {
        name: 'list_apps',
        title: 'List apps',
        description: 'Lists the launchable apps of the device: name and package (for launch_app, stop_app, app_link).',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                filter: { type: 'string', description: 'Only the apps whose name or package contains this.' },
                refresh: { type: 'boolean', description: 'Reload the list (cached for 5 minutes).' },
            },
        },
        readOnly: true,
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const filter = optString(args, 'filter')?.toLowerCase();
            let apps = await withTimeout(AppLinks.listApps(device, args.refresh === true), 60000, 'list_apps');
            if (filter) {
                apps = apps.filter((app) => `${app.name}\n${app.packageName}`.toLowerCase().includes(filter));
            }
            if (!apps.length) {
                return 'No app matches.';
            }
            return apps.map((app) => `${app.name} — ${app.packageName}${app.system ? ' (system)' : ''}`).join('\n');
        },
    },
    {
        name: 'launch_app',
        title: 'Launch an app',
        description: 'Starts an app (or brings it to the front) on the main display, by package name.',
        inputSchema: {
            type: 'object',
            properties: { device: DEVICE_PROPERTY, package: { type: 'string' } },
            required: ['package'],
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const packageName = reqPackage(args);
            const output = await shell(device, `monkey -p ${packageName} -c android.intent.category.LAUNCHER 1 2>&1`);
            if (!/Events injected: 1/.test(output)) {
                throw Error(`Cannot launch ${packageName}: ${truncate(output, 500)}`);
            }
            return `Launched ${packageName}`;
        },
    },
    {
        name: 'stop_app',
        title: 'Stop an app',
        description: 'Force-stops an app, by package name (e.g. to restart it from a clean state).',
        inputSchema: {
            type: 'object',
            properties: { device: DEVICE_PROPERTY, package: { type: 'string' } },
            required: ['package'],
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const packageName = reqPackage(args);
            const output = await shell(device, `am force-stop ${packageName} 2>&1`);
            if (output) {
                throw Error(output);
            }
            return `Stopped ${packageName}`;
        },
    },
    {
        name: 'open_url',
        title: 'Open a URL',
        description: 'Opens a URL on the device: a web page in the browser, or a deep link (app://…, geo:, tel:…).',
        inputSchema: {
            type: 'object',
            properties: { device: DEVICE_PROPERTY, url: { type: 'string' } },
            required: ['url'],
        },
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const url = reqString(args, 'url');
            if (!/^[a-zA-Z][\w+.-]*:/.test(url)) {
                throw Error('"url" must start with a scheme (https://…)');
            }
            const output = await shell(device, `am start -a android.intent.action.VIEW -d ${shellQuote(url)} 2>&1`);
            if (/Error|Exception/.test(output)) {
                throw Error(truncate(output, 500));
            }
            return `Opened ${url}`;
        },
    },
    {
        name: 'app_link',
        title: 'Link for a human to watch',
        description:
            'Returns the ws-scrcpy URL that a person can open in a browser to watch and control the device ' +
            'live: the device list, or with "package" the shareable link that starts that app on its own ' +
            'virtual display. Use it to hand over to the user (login, payment, CAPTCHA, a final check).',
        inputSchema: {
            type: 'object',
            properties: { device: DEVICE_PROPERTY, package: { type: 'string' } },
        },
        readOnly: true,
        handler: async (args, context: McpContext): Promise<string> => {
            if (!optString(args, 'package')) {
                return context.baseUrl;
            }
            const device = resolveDevice(args);
            return `${context.baseUrl}${encodeURIComponent(slugOf(device))}/${reqPackage(args)}`;
        },
    },
    {
        name: 'logcat',
        title: 'Read the device log',
        description:
            'Returns the last lines of the Android log (logcat), optionally of one app, from a priority, ' +
            'matching a regular expression. To see why an app crashed or misbehaves.',
        inputSchema: {
            type: 'object',
            properties: {
                device: DEVICE_PROPERTY,
                package: { type: 'string', description: 'Only the log of this (running) app.' },
                level: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: 'Minimum priority.' },
                grep: { type: 'string', description: 'Only the lines matching this regular expression.' },
                lines: { type: 'integer', description: 'Lines read from the end of the log (default 300).' },
            },
        },
        readOnly: true,
        handler: async (args): Promise<string> => {
            const device = resolveDevice(args);
            const lines = optInt(args, 'lines', 1, 5000) || 300;
            const level = optString(args, 'level');
            if (level && !/^[VDIWEF]$/.test(level)) {
                throw Error('"level" must be one of V, D, I, W, E, F');
            }
            const grep = optString(args, 'grep');
            const re = grep ? new RegExp(grep, 'i') : undefined;
            let pidOption = '';
            if (optString(args, 'package')) {
                const packageName = reqPackage(args);
                const pid = (await shell(device, `pidof ${packageName}`)).split(/\s+/)[0];
                if (!/^\d+$/.test(pid)) {
                    throw Error(`${packageName} is not running`);
                }
                pidOption = ` --pid=${pid}`;
            }
            const output = await shell(device, `logcat -d -t ${lines}${pidOption}${level ? ` '*:${level}'` : ''} 2>&1`);
            const result = re
                ? output
                      .split('\n')
                      .filter((line) => re.test(line))
                      .join('\n')
                : output;
            return result ? truncate(result) : 'No log lines.';
        },
    },
];

const shellTool: McpTool = {
    name: 'shell',
    title: 'Run a shell command',
    description:
        'Runs a command in the adb shell of the device and returns its output (stdout and stderr), for what ' +
        'the other tools do not cover: dumpsys, pm, am, settings, getprop, ls… It can change or erase data ' +
        'on the device: do not run destructive commands the user did not ask for.',
    inputSchema: {
        type: 'object',
        properties: {
            device: DEVICE_PROPERTY,
            command: { type: 'string' },
            timeout_s: { type: 'integer', description: 'Default 30, maximum 300.' },
        },
        required: ['command'],
    },
    handler: async (args): Promise<string> => {
        const device = resolveDevice(args);
        const command = reqString(args, 'command');
        const timeout = (optInt(args, 'timeout_s', 1, 300) || 30) * 1000;
        const output = await shell(device, `{ ${command}\n} 2>&1`, timeout);
        return output ? truncate(output) : '(no output)';
    },
};

export function getGoogTools(): McpTool[] {
    return Config.getInstance().mcp.shell ? [...tools, shellTool] : tools;
}
