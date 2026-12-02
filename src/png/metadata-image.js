import { promises as fs } from 'node:fs';
import { PNG_SIGNATURE } from './card-chunks.js';

/** Metadata-only edits leave pixels, APNG chunks and existing CRCs byte-for-byte intact. */
export async function readPngForMetadata(input, crop) {
    if (crop) return null;
    const bytes = Buffer.isBuffer(input) ? input : await fs.readFile(input);
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) ? bytes : null;
}
