/**
 * Wire format for DTEK region data stored in Redis.
 *
 * Values are gzipped JSON: the street lists make a region up to ~800 KB as
 * plain JSON, and both the refresh script and the app transfer the whole value
 * on every write and read, which is what the Upstash bandwidth quota counts.
 *
 * Shared by the refresh script (run with tsx), so imports here must stay
 * relative rather than using the `$lib` alias.
 */

import { gzipSync, gunzipSync } from 'node:zlib';
import type { DtekCachedRegion } from '../../types/dtek-cache.js';

const GZIP_MAGIC = [0x1f, 0x8b] as const;

/** Serialize region data for storage in Redis */
export function encodeRegionData(data: DtekCachedRegion): Buffer {
	return gzipSync(Buffer.from(JSON.stringify(data), 'utf8'));
}

/**
 * Parse a stored region value.
 * Accepts plain JSON as well, which is what was stored before compression.
 */
export function decodeRegionData(raw: Buffer): DtekCachedRegion {
	const isGzip = raw[0] === GZIP_MAGIC[0] && raw[1] === GZIP_MAGIC[1];
	const json = isGzip ? gunzipSync(raw) : raw;
	return JSON.parse(json.toString('utf8'));
}
