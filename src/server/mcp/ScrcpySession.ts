import WS from 'ws';
import { AdbUtils } from '../goog-device/AdbUtils';
import { Device } from '../goog-device/Device';
import { SERVER_PORT } from '../../common/Constants';
import { H264Snapshot } from './H264Snapshot';
import { RgbImage } from './Png';

const TAG = '[MCP]';
const MAGIC_LENGTH = 14;
const MAGIC_INITIAL = 'scrcpy_initial';
const MAGIC_PREFIX = 'scrcpy_';
const DEVICE_NAME_LENGTH = 64;
const DISPLAY_ID_NEW = -1;

const TYPE_KEYCODE = 0;
const TYPE_TEXT = 1;
const TYPE_TOUCH = 2;
const TYPE_SET_CLIPBOARD = 9;
const TYPE_CHANGE_STREAM_PARAMETERS = 101;

const ACTION_DOWN = 0;
const ACTION_UP = 1;
const ACTION_MOVE = 2;
// Any id that is not one of a person watching the same display (the browser uses 0..9 and the mouse)
const POINTER_ID = 0x4d4350;

const FLAG_KEEP_ACTIVE = 1;
const NAL_TYPE_IDR = 5;
const NAL_TYPE_SPS = 7;
// The only H.264 profile that H264Snapshot decodes
const PROFILE_IDC_BASELINE = 66;
// MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline
const BASELINE_CODEC_OPTION = 'profile:int=1';
// Offset of the codec options in the settings of a stream
const CODEC_OPTIONS_OFFSET = 27;

const CONNECT_TIMEOUT = 10000;
const JOIN_TIMEOUT = 20000;
const FRAME_TIMEOUT = 4000;
// A screenshot waits for the picture to stop changing (animations), but not forever (videos)
const SETTLE_QUIET = 250;
const SETTLE_MAX = 1500;
// The stream of an agent display: small enough to be decoded in JavaScript, large enough to read the text
const VIDEO_BOUNDS = 1280;
const VIDEO_BIT_RATE = 2000000;
const VIDEO_MAX_FPS = 15;
const VIDEO_I_FRAME_INTERVAL = 5;
// A display nobody uses any more must not keep the device busy
const IDLE_TIMEOUT_OWN = 30 * 60 * 1000;
const IDLE_TIMEOUT_ATTACHED = 2 * 60 * 1000;

export type DisplayDescription = {
    displayId: number;
    width: number;
    height: number;
    // Clients (browsers, agents) watching it
    connections: number;
    // Size of its video stream: the positions of the input events are relative to it
    videoWidth?: number;
    videoHeight?: number;
    // The exact settings of the running stream
    settings?: Buffer;
    // The app started with a virtual display
    app?: string;
};

type InitialInfo = {
    displays: DisplayDescription[];
    clientId: number;
    joinedDisplayId: number;
};

export type OpenOptions = {
    // An existing display to attach to; without it a new virtual display is created
    displayId?: number;
    app?: string;
    width?: number;
    height?: number;
    dpi?: number;
};

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function readString(buffer: Buffer, offset: number): { value: string; next: number } {
    if (buffer.length - offset < 4) {
        return { value: '', next: buffer.length };
    }
    const length = buffer.readInt32BE(offset);
    const start = offset + 4;
    return { value: buffer.toString('utf8', start, start + length), next: start + length };
}

// See WsVideoSettings.java: only the app started on a new virtual display is needed here
function parseStartApp(settings: Buffer): string | undefined {
    let offset = CODEC_OPTIONS_OFFSET;
    offset = readString(settings, offset).next; // codec options
    offset = readString(settings, offset).next; // encoder name
    offset += 6 + 1; // new display, flags
    return readString(settings, offset).value || undefined;
}

// The same settings, with the baseline profile
function withBaselineProfile(settings: Buffer): Buffer {
    const { value, next } = readString(settings, CODEC_OPTIONS_OFFSET);
    const others = value.split(',').filter((option) => option && option !== '-' && !/^profile\b/.test(option));
    const options = Buffer.from([...others, BASELINE_CODEC_OPTION].join(','), 'utf8');
    const length = Buffer.alloc(4);
    length.writeInt32BE(options.length, 0);
    return Buffer.concat([settings.slice(0, CODEC_OPTIONS_OFFSET), length, options, settings.slice(next)]);
}

function buildSettings(displayId: number, options: OpenOptions): Buffer {
    const app = Buffer.from(options.app || '', 'utf8');
    const buffer = Buffer.alloc(35 + 6 + 1 + 4 + app.length);
    let offset = 0;
    offset = buffer.writeInt32BE(VIDEO_BIT_RATE, offset);
    offset = buffer.writeInt32BE(VIDEO_MAX_FPS, offset);
    offset = buffer.writeInt8(VIDEO_I_FRAME_INTERVAL, offset);
    offset = buffer.writeUInt16BE(VIDEO_BOUNDS, offset);
    offset = buffer.writeUInt16BE(VIDEO_BOUNDS, offset);
    offset += 8; // no crop
    offset = buffer.writeInt8(0, offset); // frame meta
    offset = buffer.writeInt8(-1, offset); // orientation not locked
    offset = buffer.writeInt32BE(displayId, offset);
    offset = buffer.writeInt32BE(0, offset); // codec options
    offset = buffer.writeInt32BE(0, offset); // encoder name
    offset = buffer.writeUInt16BE(options.width || 0, offset);
    offset = buffer.writeUInt16BE(options.height || 0, offset);
    offset = buffer.writeUInt16BE(options.dpi || 0, offset);
    // The displays turn black when the device falls asleep
    offset = buffer.writeUInt8(displayId === DISPLAY_ID_NEW ? FLAG_KEEP_ACTIVE : 0, offset);
    offset = buffer.writeInt32BE(app.length, offset);
    app.copy(buffer, offset);
    return buffer;
}

// See WsServer.buildInitialInfo() and sendInitialInfo()
function parseInitialInfo(data: Buffer): InitialInfo {
    let offset = MAGIC_LENGTH + DEVICE_NAME_LENGTH;
    const displays: DisplayDescription[] = [];
    const count = data.readInt32BE(offset);
    offset += 4;
    for (let i = 0; i < count; i++) {
        const display: DisplayDescription = {
            displayId: data.readInt32BE(offset),
            width: data.readInt32BE(offset + 4),
            height: data.readInt32BE(offset + 8),
            connections: data.readInt32BE(offset + 24),
        };
        offset += 28;
        const screenInfoLength = data.readInt32BE(offset);
        offset += 4;
        if (screenInfoLength >= 24) {
            display.videoWidth = data.readInt32BE(offset + 16);
            display.videoHeight = data.readInt32BE(offset + 20);
        }
        offset += screenInfoLength;
        const settingsLength = data.readInt32BE(offset);
        offset += 4;
        if (settingsLength) {
            display.settings = Buffer.from(data.slice(offset, offset + settingsLength));
            display.app = parseStartApp(display.settings);
        }
        offset += settingsLength;
        displays.push(display);
    }
    return {
        displays,
        clientId: data.readInt32BE(data.length - 8),
        joinedDisplayId: data.readInt32BE(data.length - 4),
    };
}

// Position of the header of the first NAL unit
function firstNal(packet: Buffer): number {
    for (let i = 0; i + 3 < packet.length && i < 8; i++) {
        if (packet[i] === 0 && packet[i + 1] === 0 && packet[i + 2] === 1) {
            return i + 3;
        }
    }
    return -1;
}

function firstNalType(packet: Buffer): number {
    const position = firstNal(packet);
    return position === -1 ? -1 : packet[position] & 0x1f;
}

// profile_idc follows the header of the SPS
function profileOf(config: Buffer): number {
    return config[firstNal(config) + 1];
}

/**
 * A client of the WebSocket server of scrcpy on the device (like a browser), for an agent: it watches one display,
 * sends input to it and decodes its video on demand. A new virtual display lives as long as its session.
 */
export class ScrcpySession {
    private static sessions: Map<string, ScrcpySession> = new Map();

    private info?: InitialInfo;
    private infoWaiters: Array<() => void> = [];
    private config?: Buffer;
    private frames: Buffer[] = [];
    private lastFrameTime = 0;
    private closed = false;
    private idleTimeoutId?: NodeJS.Timeout;
    public displayId = DISPLAY_ID_NEW;
    // The session created its display, which disappears with it
    public ownsDisplay = false;
    public app?: string;

    private constructor(public readonly udid: string, private readonly ws: WS) {
        ws.on('message', (data: WS.Data) => {
            if (Buffer.isBuffer(data)) {
                this.onMessage(data);
            }
        });
        ws.on('close', () => this.onClosed());
        ws.on('error', (error: Error) => {
            console.error(TAG, `[${udid}] scrcpy connection: ${error.message}`);
            this.onClosed();
        });
    }

    private static key(udid: string, displayId: number): string {
        return `${udid}/${displayId}`;
    }

    public static get(udid: string, displayId: number): ScrcpySession | undefined {
        return this.sessions.get(this.key(udid, displayId));
    }

    public static list(udid: string): ScrcpySession[] {
        return Array.from(this.sessions.values()).filter((session) => session.udid === udid);
    }

    private static async connect(device: Device): Promise<ScrcpySession> {
        // Starts the scrcpy server if needed
        await device.startServer();
        const port = await AdbUtils.forward(device.udid, `tcp:${SERVER_PORT}`);
        const ws = new WS(`ws://127.0.0.1:${port}/`);
        const session = new ScrcpySession(device.udid, ws);
        await new Promise<void>((resolve, reject) => {
            const timeoutId = setTimeout(() => reject(Error('The scrcpy server does not answer')), CONNECT_TIMEOUT);
            ws.once('open', () => {
                clearTimeout(timeoutId);
                resolve();
            });
            ws.once('error', (error: Error) => {
                clearTimeout(timeoutId);
                reject(error);
            });
        });
        try {
            await session.waitForInfo(() => true, CONNECT_TIMEOUT, 'The scrcpy server sent no display list');
        } catch (error: any) {
            session.close();
            throw error;
        }
        return session;
    }

    // The displays of a device, including the virtual ones opened by people from the web interface
    public static async listDisplays(device: Device): Promise<DisplayDescription[]> {
        const existing = this.list(device.udid)[0];
        if (existing?.info) {
            return existing.info.displays;
        }
        const session = await this.connect(device);
        const displays = session.info?.displays || [];
        session.close();
        return displays;
    }

    public static async open(device: Device, options: OpenOptions): Promise<ScrcpySession> {
        const session = await this.connect(device);
        try {
            const displays = session.info?.displays || [];
            let target: DisplayDescription | undefined;
            if (typeof options.displayId === 'number') {
                target = displays.find((display) => display.displayId === options.displayId);
                if (!target) {
                    throw Error(`The device has no display ${options.displayId} (see list_displays)`);
                }
            } else if (options.app) {
                // The display of the shareable link of this app, if somebody already opened it
                target = displays.find((display) => display.app === options.app && display.settings);
            }
            const existing = target && this.get(device.udid, target.displayId);
            if (existing) {
                session.close();
                existing.touchIdle();
                return existing;
            }
            let settings: Buffer;
            if (target) {
                // A running stream is shared: asking for other settings would change it for the people watching
                settings = target.settings || buildSettings(target.displayId, {});
            } else {
                settings = buildSettings(DISPLAY_ID_NEW, options);
                session.ownsDisplay = true;
            }
            session.ws.send(Buffer.concat([Buffer.from([TYPE_CHANGE_STREAM_PARAMETERS]), settings]));
            await session.waitForInfo(
                (info) => {
                    const joined = info.displays.find((display) => display.displayId === info.joinedDisplayId);
                    return !!joined && !!joined.videoWidth;
                },
                JOIN_TIMEOUT,
                'The display did not start (the device must be awake: see wake_up)',
            );
            session.displayId = (session.info as InitialInfo).joinedDisplayId;
            session.app = session.display.app;
            this.sessions.set(this.key(device.udid, session.displayId), session);
            session.touchIdle();
            console.log(
                TAG,
                `[${device.udid}] ${session.ownsDisplay ? 'New virtual display' : 'Attached to display'} ` +
                    `${session.displayId}${session.app ? ` (${session.app})` : ''}`,
            );
            return session;
        } catch (error: any) {
            session.close();
            throw error;
        }
    }

    private onMessage(data: Buffer): void {
        if (data.length >= MAGIC_LENGTH && data.toString('latin1', 0, MAGIC_PREFIX.length) === MAGIC_PREFIX) {
            if (data.toString('latin1', 0, MAGIC_LENGTH) === MAGIC_INITIAL) {
                try {
                    this.info = parseInitialInfo(data);
                } catch (error: any) {
                    console.error(TAG, `[${this.udid}] Invalid display list: ${error.message}`);
                    return;
                }
                this.infoWaiters.splice(0).forEach((waiter) => waiter());
            }
            // Device messages (clipboard…) and audio are not used
            return;
        }
        // Video: everything needed to decode the current picture is kept (configuration, key frame, what follows)
        const type = firstNalType(data);
        if (type === NAL_TYPE_SPS) {
            this.config = data;
            this.frames = [];
        } else if (type === NAL_TYPE_IDR) {
            this.frames = [data];
        } else {
            this.frames.push(data);
        }
        this.lastFrameTime = Date.now();
    }

    private async waitForInfo(ready: (info: InitialInfo) => boolean, timeout: number, message: string): Promise<void> {
        const deadline = Date.now() + timeout;
        while (!this.info || !ready(this.info)) {
            const left = deadline - Date.now();
            if (left <= 0 || this.closed) {
                throw Error(this.closed ? 'The scrcpy server closed the connection' : message);
            }
            await new Promise<void>((resolve) => {
                const timeoutId = setTimeout(resolve, left);
                this.infoWaiters.push(() => {
                    clearTimeout(timeoutId);
                    resolve();
                });
            });
        }
    }

    private onClosed(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        if (this.idleTimeoutId) {
            clearTimeout(this.idleTimeoutId);
        }
        const key = ScrcpySession.key(this.udid, this.displayId);
        if (ScrcpySession.sessions.get(key) === this) {
            ScrcpySession.sessions.delete(key);
            console.log(TAG, `[${this.udid}] Display ${this.displayId} released`);
        }
        this.infoWaiters.splice(0).forEach((waiter) => waiter());
    }

    public close(): void {
        this.ws.close();
        this.onClosed();
    }

    private touchIdle(): void {
        if (this.idleTimeoutId) {
            clearTimeout(this.idleTimeoutId);
        }
        this.idleTimeoutId = setTimeout(
            () => {
                console.log(TAG, `[${this.udid}] Display ${this.displayId} not used any more`);
                this.close();
            },
            this.ownsDisplay ? IDLE_TIMEOUT_OWN : IDLE_TIMEOUT_ATTACHED,
        );
        this.idleTimeoutId.unref();
    }

    private get display(): DisplayDescription {
        const display = this.info?.displays.find((item) => item.displayId === this.info?.joinedDisplayId);
        if (this.closed || !display || !display.videoWidth || !display.videoHeight) {
            throw Error(`Display ${this.displayId} is gone (open_virtual_display to get a new one)`);
        }
        return display;
    }

    // In pixels of the display, like the coordinates of the tools
    public get size(): { width: number; height: number } {
        const { width, height } = this.display;
        return { width, height };
    }

    private send(message: Buffer): void {
        if (this.closed) {
            throw Error(`Display ${this.displayId} is gone (open_virtual_display to get a new one)`);
        }
        this.touchIdle();
        this.ws.send(message);
    }

    private sendTouch(action: number, x: number, y: number): void {
        const { width, height, videoWidth = 0, videoHeight = 0 } = this.display;
        const buffer = Buffer.alloc(32);
        let offset = 0;
        offset = buffer.writeUInt8(TYPE_TOUCH, offset);
        offset = buffer.writeUInt8(action, offset);
        offset = buffer.writeUInt32BE(0, offset);
        offset = buffer.writeUInt32BE(POINTER_ID, offset);
        offset = buffer.writeInt32BE(Math.round((x * videoWidth) / width), offset);
        offset = buffer.writeInt32BE(Math.round((y * videoHeight) / height), offset);
        offset = buffer.writeUInt16BE(videoWidth, offset);
        offset = buffer.writeUInt16BE(videoHeight, offset);
        buffer.writeUInt16BE(action === ACTION_UP ? 0 : 0xffff, offset);
        this.send(buffer);
    }

    // A position outside the display would be dropped silently by the device
    private checkPosition(x: number, y: number): void {
        const { width, height } = this.display;
        if (x < 0 || y < 0 || x >= width || y >= height) {
            throw Error(`(${x},${y}) is outside display ${this.displayId}, which is ${width}x${height}`);
        }
    }

    public async tap(x: number, y: number, duration = 0): Promise<void> {
        this.checkPosition(x, y);
        this.sendTouch(ACTION_DOWN, x, y);
        await sleep(Math.max(60, duration));
        this.sendTouch(ACTION_UP, x, y);
    }

    public async swipe(x1: number, y1: number, x2: number, y2: number, duration: number): Promise<void> {
        this.checkPosition(x1, y1);
        this.checkPosition(x2, y2);
        const steps = Math.max(2, Math.round(duration / 16));
        this.sendTouch(ACTION_DOWN, x1, y1);
        for (let i = 1; i <= steps; i++) {
            await sleep(duration / steps);
            this.sendTouch(ACTION_MOVE, x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps);
        }
        this.sendTouch(ACTION_UP, x2, y2);
    }

    public async key(keycode: number): Promise<void> {
        [ACTION_DOWN, ACTION_UP].forEach((action) => {
            const buffer = Buffer.alloc(14);
            buffer.writeUInt8(TYPE_KEYCODE, 0);
            buffer.writeUInt8(action, 1);
            buffer.writeInt32BE(keycode, 2);
            this.send(buffer);
        });
        await sleep(30);
    }

    // Typed key by key when the characters are on the keyboard of the device, pasted otherwise (replaces the clipboard)
    public async text(text: string): Promise<void> {
        const bytes = Buffer.from(text, 'utf8');
        if (/^[\x20-\x7e]*$/.test(text)) {
            const buffer = Buffer.alloc(5 + bytes.length);
            buffer.writeUInt8(TYPE_TEXT, 0);
            buffer.writeUInt32BE(bytes.length, 1);
            bytes.copy(buffer, 5);
            this.send(buffer);
        } else {
            const buffer = Buffer.alloc(14 + bytes.length);
            buffer.writeUInt8(TYPE_SET_CLIPBOARD, 0);
            // sequence (8 bytes): 0, no acknowledgement
            buffer.writeUInt8(1, 9); // paste
            buffer.writeUInt32BE(bytes.length, 10);
            bytes.copy(buffer, 14);
            this.send(buffer);
        }
        await sleep(100 + text.length * 5);
    }

    // Some encoders (Qualcomm) produce the high profile unless told otherwise. The stream may be shared: the browsers
    // follow the new settings, and all their players support the baseline profile
    private async requireBaseline(): Promise<void> {
        if (!this.config || profileOf(this.config) === PROFILE_IDC_BASELINE) {
            return;
        }
        const { settings, displayId } = this.display;
        if (settings) {
            this.send(Buffer.concat([Buffer.from([TYPE_CHANGE_STREAM_PARAMETERS]), withBaselineProfile(settings)]));
            const deadline = Date.now() + FRAME_TIMEOUT;
            while (Date.now() < deadline && !this.closed) {
                await sleep(50);
                if (profileOf(this.config) === PROFILE_IDC_BASELINE && this.frames.length) {
                    return;
                }
            }
        }
        throw Error(
            `The video encoder of the device does not produce the H.264 baseline profile (profile ${profileOf(
                this.config,
            )}): no screenshot of display ${displayId}`,
        );
    }

    public async screenshot(): Promise<RgbImage> {
        this.touchIdle();
        await this.waitForFrames();
        await this.requireBaseline();
        const started = Date.now();
        while (Date.now() - this.lastFrameTime < SETTLE_QUIET && Date.now() - started < SETTLE_MAX) {
            await sleep(50);
        }
        return H264Snapshot.decodeLast([this.config as Buffer, ...this.frames]);
    }

    private async waitForFrames(): Promise<void> {
        const started = Date.now();
        while (!this.config || !this.frames.length) {
            if (this.closed || Date.now() - started > FRAME_TIMEOUT) {
                // Fails first if the display does not exist any more
                const { displayId } = this.display;
                throw Error(
                    `Display ${displayId} shows nothing yet (the device must be awake and unlocked: see wake_up)`,
                );
            }
            await sleep(100);
        }
    }
}
