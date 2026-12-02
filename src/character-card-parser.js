import { promises as fs } from 'node:fs';
import { PNG_SIGNATURE, cardChunks, createTextChunk, readCardData, textKeyword } from './png/card-chunks.js';

/** Replace only character text blocks; exports default to both chara and ccv3. */
export const write = (image, data, { ccv3Only = false } = {}) => {
    const cardData = [];
    let v3;
    try {
        const parsed = JSON.parse(data);
        parsed.spec = 'chara_card_v3'; parsed.spec_version = '3.0';
        v3 = JSON.stringify(parsed);
    } catch { /* Invalid legacy JSON must retain its chara payload. */ }
    if (!ccv3Only || !v3) cardData.push(createTextChunk('chara', Buffer.from(data, 'utf8').toString('base64')));
    if (v3) cardData.push(createTextChunk('ccv3', Buffer.from(v3, 'utf8').toString('base64')));
    const parts = [PNG_SIGNATURE];
    for (const chunk of cardChunks(image)) {
        if (chunk.name === 'tEXt' && ['chara', 'ccv3'].includes(textKeyword(chunk.data))) continue;
        if (chunk.name === 'IEND') parts.push(...cardData);
        parts.push(chunk.raw);
    }
    return Buffer.concat(parts);
};

export const read = readCardData;

/** Display derivatives must never expose embedded card metadata. */
export const stripCharacterMetadata = image => Buffer.concat([PNG_SIGNATURE,
    ...Array.from(cardChunks(image)).filter(chunk => chunk.name !== 'tEXt' || !['chara', 'ccv3'].includes(textKeyword(chunk.data))).map(chunk => chunk.raw),
]);

export const parse = async (cardUrl, format = 'png') => {
    if (format !== 'png') throw new Error('Unsupported format');
    return read(await fs.readFile(cardUrl));
};
