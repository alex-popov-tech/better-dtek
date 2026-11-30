/**
 * KV Client for reading DTEK cached data from Redis (Upstash)
 *
 * This is a thin wrapper that:
 * 1. Creates a lazy-initialized Redis connection
 * 2. Provides typed get methods for DTEK data
 * 3. Returns Result<T, KvError> for explicit error handling
 * 4. Keeps each region in memory briefly so a burst of requests downloads it once
 */

import Redis from 'ioredis';
import type { Result } from '$lib/types';
import { ok, err, kvError } from '$lib/types';
import { dtekDataKey, type DtekCachedRegion } from '$lib/types/dtek-cache';
import type { RegionCode } from '$lib/constants/regions';
import { getRedisEnv } from '$lib/server/env';
import { TtlCache } from '$lib/server/dtek/cache';
import { decodeRegionData } from './codec';

/**
 * How long a downloaded region is reused before reading Redis again.
 * Must stay short: the stored DTEK session cookies live ~30 min and are
 * refreshed every 20, so this adds directly to how stale they can get.
 */
const REGION_MEMORY_TTL_MS = 60 * 1000;

const regionMemory = new TtlCache<DtekCachedRegion>(REGION_MEMORY_TTL_MS);

// Lazy singleton Redis client
let redis: Redis | null = null;

/**
 * Get or create the Redis client instance
 */
export function getRedis(): Redis {
	if (redis) return redis;

	const { REDIS_URL } = getRedisEnv();

	redis = new Redis(REDIS_URL, {
		maxRetriesPerRequest: 3,
		lazyConnect: true,
		connectTimeout: 5000,
	});

	return redis;
}

/**
 * Get cached DTEK data for a region
 * @param region - Region code (kem, oem, dnem, dem)
 * @returns Result with cached region data, or KvError
 */
export async function getDtekRegionData(
	region: RegionCode
): Promise<Result<DtekCachedRegion, import('$lib/types').KvError>> {
	const key = dtekDataKey(region);

	const remembered = regionMemory.get(key);
	if (remembered) return ok(remembered);

	try {
		const client = getRedis();
		const raw = await client.getBuffer(key);

		if (!raw) {
			return err(kvError(`No cached data found for region: ${region}`));
		}

		const data = decodeRegionData(raw);
		regionMemory.set(key, data);
		return ok(data);
	} catch (cause) {
		// Log the actual error for debugging
		console.error(`[KV Client] Error reading ${region}:`, cause);
		const message =
			cause instanceof Error && cause.message.includes('REDIS_URL')
				? cause.message
				: `Failed to read KV data for ${region}`;
		return err(kvError(message, cause));
	}
}
