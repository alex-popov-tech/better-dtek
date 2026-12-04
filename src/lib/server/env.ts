/**
 * Environment variable validation
 *
 * Validates required environment variables at runtime using Zod.
 * Provides clear error messages when variables are missing or invalid.
 */

// Load .env file for local development (SvelteKit/Vite should do this,
// but adding it here ensures it works for all server-side code)
import 'dotenv/config';
import { z } from 'zod';

/**
 * Schema for Redis-related environment variables
 */
const redisEnvSchema = z.object({
	REDIS_URL: z
		.string()
		.min(1, 'REDIS_URL environment variable is required')
		.refine(
			(url) => url.startsWith('redis://') || url.startsWith('rediss://'),
			'REDIS_URL must start with redis:// or rediss://'
		),
});

export type RedisEnv = z.infer<typeof redisEnvSchema>;

/**
 * Cached validated environment
 */
let cachedRedisEnv: RedisEnv | null = null;

/**
 * Get validated Redis environment variables
 * Caches the result after first validation
 *
 * @throws {ZodError} If validation fails
 */
export function getRedisEnv(): RedisEnv {
	if (cachedRedisEnv) return cachedRedisEnv;

	const result = redisEnvSchema.safeParse(process.env);

	if (!result.success) {
		const formatted = result.error.format();
		const message = formatted.REDIS_URL?._errors?.join(', ') || 'Invalid environment';
		throw new Error(`Environment validation failed: ${message}`);
	}

	cachedRedisEnv = result.data;
	return cachedRedisEnv;
}

/**
 * Optional forwarder for the live DTEK status call (homelab `dtek-proxy` stack).
 * DTEK's Imperva WAF blocks Vercel's egress IPs, so production sends
 * POST /ua/ajax through a home connection instead. Unset = call DTEK directly,
 * which is what local development does.
 */
export interface DtekProxyEnv {
	/** Base URL without trailing slash, e.g. https://dtek-proxy.example.com */
	url: string;
	/** Sent as the X-Proxy-Secret header */
	secret: string;
}

/**
 * Read DTEK_PROXY_URL / DTEK_PROXY_SECRET. Returns null when the proxy is not configured.
 *
 * @throws {Error} If only one of the two is set, rather than silently calling DTEK directly
 */
export function getDtekProxyEnv(env: NodeJS.ProcessEnv = process.env): DtekProxyEnv | null {
	const url = env.DTEK_PROXY_URL?.trim();
	const secret = env.DTEK_PROXY_SECRET?.trim();

	if (!url && !secret) return null;
	if (!url || !secret) {
		throw new Error(
			'Environment validation failed: DTEK_PROXY_URL and DTEK_PROXY_SECRET must be set together'
		);
	}
	// Must be a bare origin. A stray quote from shell escaping once made every call fail
	// with an opaque fetch error, so name the bad value instead.
	const base = url.replace(/\/+$/, '');
	if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(base)) {
		throw new Error(
			`Environment validation failed: DTEK_PROXY_URL must look like https://host, got ${JSON.stringify(url)}`
		);
	}
	return { url: base, secret };
}
