/**
 * Unit tests for routing the live DTEK status call through the homelab proxy
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CookieJar, fetchBuildingStatuses, getAjaxUrl } from '$lib/server/dtek/client';
import { getDtekProxyEnv } from '$lib/server/env';
import { errorToHttpStatus, networkError } from '$lib/types';

const proxy = { url: 'https://dtek-proxy.example.com', secret: 's3cret' };

function statusParams(extra: { proxy?: typeof proxy | null } = {}) {
	return {
		region: 'kem' as const,
		city: 'м. Київ',
		street: 'вул. Хрещатик',
		updateFact: '03.12.2026 21:46',
		csrf: 'csrf',
		cookies: new CookieJar(),
		...extra,
	};
}

describe('fetchBuildingStatuses() with a proxy', () => {
	beforeEach(() => {
		vi.stubGlobal('fetch', vi.fn());
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('posts to <proxy>/<region>/ua/ajax with the secret header', async () => {
		const mockFetch = vi.mocked(fetch);
		mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ result: true, data: {} })));

		const result = await fetchBuildingStatuses(statusParams({ proxy }));

		expect(result.ok).toBe(true);
		const [url, init] = mockFetch.mock.calls[0];
		expect(url).toBe('https://dtek-proxy.example.com/kem/ua/ajax');
		const headers = init?.headers as Record<string, string>;
		expect(headers['x-proxy-secret']).toBe('s3cret');
		// DTEK still has to see its own origin/referer, the proxy passes them on
		expect(headers.origin).toBe('https://www.dtek-kem.com.ua');
	});

	it('calls DTEK directly and sends no secret without a proxy', async () => {
		const mockFetch = vi.mocked(fetch);
		mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ result: true, data: {} })));

		await fetchBuildingStatuses(statusParams({ proxy: null }));

		const [url, init] = mockFetch.mock.calls[0];
		expect(url).toBe(getAjaxUrl('kem'));
		expect(init?.headers as Record<string, string>).not.toHaveProperty('x-proxy-secret');
	});

	it('says "via proxy" in errors so a homelab outage is not mistaken for a DTEK block', async () => {
		const mockFetch = vi.mocked(fetch);
		mockFetch.mockResolvedValueOnce(new Response('', { status: 530 }));

		const result = await fetchBuildingStatuses(statusParams({ proxy }));

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.message).toBe('DTEK API via proxy returned HTTP 530');
			expect(result.error).toMatchObject({ url: 'https://dtek-proxy.example.com/kem/ua/ajax' });
		}
	});
});

describe('getDtekProxyEnv()', () => {
	it('returns null when neither variable is set', () => {
		expect(getDtekProxyEnv({})).toBeNull();
		expect(getDtekProxyEnv({ DTEK_PROXY_URL: ' ', DTEK_PROXY_SECRET: '' })).toBeNull();
	});

	it('returns url without trailing slash and the secret', () => {
		expect(
			getDtekProxyEnv({ DTEK_PROXY_URL: 'https://p.example.com/', DTEK_PROXY_SECRET: 'abc' })
		).toEqual({ url: 'https://p.example.com', secret: 'abc' });
	});

	it('rejects a url that is not a bare origin, naming the value', () => {
		for (const bad of ["https://p.example.com'", 'p.example.com', 'https://p.example.com/x']) {
			expect(() => getDtekProxyEnv({ DTEK_PROXY_URL: bad, DTEK_PROXY_SECRET: 'abc' })).toThrow(
				/DTEK_PROXY_URL must look like https:\/\/host/
			);
		}
	});

	it('throws when only one of the two is set', () => {
		expect(() => getDtekProxyEnv({ DTEK_PROXY_URL: 'https://p.example.com' })).toThrow(
			/must be set together/
		);
		expect(() => getDtekProxyEnv({ DTEK_PROXY_SECRET: 'abc' })).toThrow(/must be set together/);
	});
});

describe('errorToHttpStatus() for NETWORK_ERROR', () => {
	it('answers 502 instead of echoing the upstream status', () => {
		expect(errorToHttpStatus(networkError('u', 'm', { httpStatus: 403 }))).toBe(502);
	});

	it('answers 503 when the upstream never answered', () => {
		expect(errorToHttpStatus(networkError('u', 'm'))).toBe(503);
	});
});
