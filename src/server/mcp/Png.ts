import * as zlib from 'zlib';

// Just enough PNG to shrink the screenshots of a device (`screencap -p`: 8-bit RGB/RGBA, not interlaced)
// without a native image library, which would have to be built for every architecture of the image.

export type RgbImage = {
    width: number;
    height: number;
    // 3 bytes per pixel
    data: Buffer;
};

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE: number[] = [];
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) {
        return a;
    }
    return pb <= pc ? b : c;
}

export function decodePng(png: Buffer): RgbImage {
    if (png.length < SIGNATURE.length || !png.slice(0, SIGNATURE.length).equals(SIGNATURE)) {
        throw Error('Not a PNG image');
    }
    let offset = SIGNATURE.length;
    let width = 0;
    let height = 0;
    let bpp = 0;
    const idat: Buffer[] = [];
    while (offset + 8 <= png.length) {
        const length = png.readUInt32BE(offset);
        const type = png.toString('ascii', offset + 4, offset + 8);
        const data = png.slice(offset + 8, offset + 8 + length);
        offset += 12 + length;
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            const bitDepth = data[8];
            const colorType = data[9];
            const interlace = data[12];
            if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
                throw Error(`Unsupported PNG (bit depth ${bitDepth}, color type ${colorType}, interlace ${interlace})`);
            }
            bpp = colorType === 6 ? 4 : 3;
        } else if (type === 'IDAT') {
            idat.push(data);
        } else if (type === 'IEND') {
            break;
        }
    }
    if (!width || !height || !idat.length) {
        throw Error('Incomplete PNG image');
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * bpp;
    if (raw.length < (stride + 1) * height) {
        throw Error('Truncated PNG image');
    }
    const out = Buffer.allocUnsafe(width * height * 3);
    let o = 0;
    for (let y = 0; y < height; y++) {
        // The rows are unfiltered in place: `q` is the previous (already unfiltered) row
        const p = y * (stride + 1) + 1;
        const q = p - stride - 1;
        const filter = raw[p - 1];
        if (filter === 1) {
            for (let i = bpp; i < stride; i++) {
                raw[p + i] = (raw[p + i] + raw[p + i - bpp]) & 0xff;
            }
        } else if (filter === 2) {
            if (y > 0) {
                for (let i = 0; i < stride; i++) {
                    raw[p + i] = (raw[p + i] + raw[q + i]) & 0xff;
                }
            }
        } else if (filter === 3) {
            for (let i = 0; i < stride; i++) {
                const left = i >= bpp ? raw[p + i - bpp] : 0;
                const up = y > 0 ? raw[q + i] : 0;
                raw[p + i] = (raw[p + i] + ((left + up) >> 1)) & 0xff;
            }
        } else if (filter === 4) {
            for (let i = 0; i < stride; i++) {
                const left = i >= bpp ? raw[p + i - bpp] : 0;
                const up = y > 0 ? raw[q + i] : 0;
                const upLeft = y > 0 && i >= bpp ? raw[q + i - bpp] : 0;
                raw[p + i] = (raw[p + i] + paeth(left, up, upLeft)) & 0xff;
            }
        } else if (filter !== 0) {
            throw Error(`Unknown PNG filter ${filter}`);
        }
        for (let x = 0; x < width; x++) {
            const s = p + x * bpp;
            out[o++] = raw[s];
            out[o++] = raw[s + 1];
            out[o++] = raw[s + 2];
        }
    }
    return { width, height, data: out };
}

// Shrinks the image (averaging the source pixels) until its longest side fits `maxSize`
export function scaleDown(image: RgbImage, maxSize: number): RgbImage {
    const { width, height, data } = image;
    const longest = Math.max(width, height);
    if (longest <= maxSize) {
        return image;
    }
    const dw = Math.max(1, Math.round((width * maxSize) / longest));
    const dh = Math.max(1, Math.round((height * maxSize) / longest));
    const out = Buffer.allocUnsafe(dw * dh * 3);
    const xStart: number[] = [];
    for (let x = 0; x <= dw; x++) {
        xStart.push(Math.floor((x * width) / dw));
    }
    let o = 0;
    for (let dy = 0; dy < dh; dy++) {
        const y0 = Math.floor((dy * height) / dh);
        const y1 = Math.max(y0 + 1, Math.floor(((dy + 1) * height) / dh));
        for (let dx = 0; dx < dw; dx++) {
            const x0 = xStart[dx];
            const x1 = Math.max(x0 + 1, xStart[dx + 1]);
            let r = 0;
            let g = 0;
            let b = 0;
            for (let y = y0; y < y1; y++) {
                let s = (y * width + x0) * 3;
                for (let x = x0; x < x1; x++) {
                    r += data[s++];
                    g += data[s++];
                    b += data[s++];
                }
            }
            const count = (y1 - y0) * (x1 - x0);
            out[o++] = Math.round(r / count);
            out[o++] = Math.round(g / count);
            out[o++] = Math.round(b / count);
        }
    }
    return { width: dw, height: dh, data: out };
}

function chunk(type: string, data: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.allocUnsafe(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
}

export function encodePng(image: RgbImage): Buffer {
    const { width, height, data } = image;
    const bpp = 3;
    const stride = width * bpp;
    const raw = Buffer.allocUnsafe((stride + 1) * height);
    const candidates = [0, 1, 2, 4].map((filter) => ({ filter, row: Buffer.allocUnsafe(stride) }));
    for (let y = 0; y < height; y++) {
        const p = y * stride;
        const q = p - stride;
        let best = candidates[0];
        let bestSum = Infinity;
        // The usual heuristic: keep the filter with the smallest sum of absolute (signed) values
        for (const candidate of candidates) {
            const { filter, row } = candidate;
            let sum = 0;
            for (let i = 0; i < stride; i++) {
                const left = i >= bpp ? data[p + i - bpp] : 0;
                const up = y > 0 ? data[q + i] : 0;
                let value = data[p + i];
                if (filter === 1) {
                    value -= left;
                } else if (filter === 2) {
                    value -= up;
                } else if (filter === 4) {
                    value -= paeth(left, up, y > 0 && i >= bpp ? data[q + i - bpp] : 0);
                }
                value &= 0xff;
                row[i] = value;
                sum += value < 128 ? value : 256 - value;
            }
            if (sum < bestSum) {
                bestSum = sum;
                best = candidate;
            }
        }
        const r = y * (stride + 1);
        raw[r] = best.filter;
        best.row.copy(raw, r + 1);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // RGB
    return Buffer.concat([
        SIGNATURE,
        chunk('IHDR', header),
        chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}
