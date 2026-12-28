import '../../../vendor/Broadway/avc.wasm.asset';
// The decoder is run as it is (see below), not bundled: emitted next to the server bundle
import '!!file-loader?name=broadway-decoder.js!../../../vendor/Broadway/Decoder.js';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { RgbImage } from './Png';

type BroadwayDecoder = {
    onPictureDecoded: (buffer: Uint8Array, width: number, height: number) => void;
    onDecoderReady: () => void;
    decode(data: Uint8Array): void;
};

const READY_TIMEOUT = 10000;

/**
 * Decodes the last picture of an H.264 stream with the Broadway decoder (WebAssembly) already shipped for the
 * browser player: no native library, so it runs on every architecture of the image.
 * Broadway only handles the baseline profile, which is what the Android encoders produce by default.
 */
export class H264Snapshot {
    private static decoder?: Promise<BroadwayDecoder>;
    // The codec configuration that `decoder` was created for
    private static config?: Buffer;

    // The vendored build only loads its WebAssembly binary in a browser or a worker: give it a fake worker scope
    private static createDecoder(): Promise<BroadwayDecoder> {
        return new Promise<BroadwayDecoder>((resolve, reject) => {
            const wasm = fs.readFileSync(path.join(__dirname, 'avc.wasm'));
            const source = fs.readFileSync(path.join(__dirname, 'broadway-decoder.js'), 'utf8');
            const noop = (): void => {
                // not a real worker
            };
            const sandbox: Record<string, unknown> = {
                console: { log: noop, info: noop, warn: noop, error: noop, trace: noop },
                WebAssembly,
                setTimeout,
                clearTimeout,
                importScripts: noop,
                addEventListener: noop,
                postMessage: noop,
                fetch: () =>
                    Promise.resolve({
                        ok: true,
                        arrayBuffer: () =>
                            Promise.resolve(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength)),
                    }),
            };
            sandbox.self = sandbox;
            vm.createContext(sandbox);
            vm.runInContext(source, sandbox, { filename: 'broadway-decoder.js' });
            const Decoder = sandbox.Decoder as new (options: { rgb: boolean }) => BroadwayDecoder;
            const decoder = new Decoder({ rgb: true });
            const timeoutId = setTimeout(() => reject(Error('The H.264 decoder did not start')), READY_TIMEOUT);
            decoder.onDecoderReady = () => {
                clearTimeout(timeoutId);
                resolve(decoder);
            };
        });
    }

    /**
     * @param packets the codec configuration (SPS, PPS), a key frame and the frames after it
     */
    public static async decodeLast(packets: Buffer[]): Promise<RgbImage> {
        const config = packets[0];
        if (!this.decoder || !this.config?.equals(config)) {
            // The buffers of a decoder keep the size of its first picture: another stream needs another decoder
            const created = this.createDecoder();
            this.decoder = created;
            this.config = config;
            created.catch(() => {
                if (this.decoder === created) {
                    this.decoder = undefined;
                }
            });
        }
        const decoder = await this.decoder;
        let last: { rgba: Uint8Array; width: number; height: number } | undefined;
        decoder.onPictureDecoded = (rgba, width, height) => {
            last = { rgba, width, height };
        };
        // Synchronous once the decoder is ready: concurrent calls cannot interleave
        packets.forEach((packet) => {
            decoder.decode(packet);
        });
        if (!last) {
            throw Error('The video stream has no decodable picture yet');
        }
        const { rgba, width, height } = last;
        const data = Buffer.allocUnsafe(width * height * 3);
        for (let s = 0, o = 0; o < data.length; s += 4) {
            data[o++] = rgba[s];
            data[o++] = rgba[s + 1];
            data[o++] = rgba[s + 2];
        }
        return { width, height, data };
    }
}
