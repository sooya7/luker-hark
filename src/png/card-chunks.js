import { crc32 } from 'crc';

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Walk and validate existing PNG chunks using Buffer views, without copying image data. */
export function* cardChunks(input) {
    const image = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (image.length < 8 || !image.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Invalid PNG signature');
    for (let position = 8; position + 12 <= image.length;) {
        const length = image.readUInt32BE(position), end = position + 8 + length;
        if (end + 4 > image.length) throw new Error('Truncated PNG chunk');
        if ((crc32(image.subarray(position + 4, end)) >>> 0) !== image.readUInt32BE(end)) throw new Error('Invalid PNG chunk CRC');
        const name = image.toString('ascii', position + 4, position + 8);
        yield { name, data: image.subarray(position + 8, end), raw: image.subarray(position, end + 4) };
        if (name === 'IEND') return;
        position = end + 4;
    }
    throw new Error('Missing PNG IEND');
}

export function textKeyword(data) {
    const zero = data.subarray(0, 80).indexOf(0);
    return zero > 0 ? data.toString('latin1', 0, zero).toLowerCase() : '';
}

export function createTextChunk(keyword, value) {
    const text = Buffer.from(`${keyword}\0${value}`, 'latin1');
    const chunk = Buffer.allocUnsafe(text.length + 12);
    chunk.writeUInt32BE(text.length, 0); chunk.write('tEXt', 4, 'ascii'); text.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, chunk.length - 4)) >>> 0, chunk.length - 4);
    return chunk;
}

export function readCardData(image) {
    let chara, ccv3;
    for (const chunk of cardChunks(image)) {
        if (chunk.name !== 'tEXt') continue;
        const keyword = textKeyword(chunk.data), zero = chunk.data.indexOf(0);
        if (keyword === 'ccv3' && !ccv3) ccv3 = chunk.data.subarray(zero + 1);
        if (keyword === 'chara' && !chara) chara = chunk.data.subarray(zero + 1);
    }
    const text = ccv3 ?? chara;
    if (!text) throw new Error('No PNG metadata.');
    if (text.indexOf(0) >= 0) throw new Error('Invalid NULL character in PNG tEXt content');
    return Buffer.from(text.toString('latin1'), 'base64').toString('utf8');
}
