// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import type { DtekCachedRegion } from '$lib/types/dtek-cache';

const getBuffer = vi.fn<(key: string) => Promise<Buffer | null>>();

vi.mock('ioredis', () => ({
	default: vi.fn(function () {
		return { getBuffer };
	}),
}));

vi.mock('$lib/server/env', () => ({
	getRedisEnv: () => ({ REDIS_URL: 'redis://localhost:6379' }),
}));

function regionData(region: DtekCachedRegion['region']): DtekCachedRegion {
	return {
		region,
		baseUrl: 'https://example.com',
		csrf: 'token',
		cookies: 'a=1',
		updateFact: '30.11.2026 22:00',
		cities: ['м. Київ'],
		streetsByCity: { 'м. Київ': ['вул. Хрещатик'] },
		scheduleData: null,
		extractedAt: '2026-11-30T20:00:00.000Z',
	};
}

const gzipped = (data: DtekCachedRegion) => gzipSync(Buffer.from(JSON.stringify(data)));

describe('getDtekRegionData', () => {
	let getDtekRegionData: typeof import('$lib/server/kv/client').getDtekRegionData;

	beforeEach(async () => {
		vi.useFakeTimers();
		vi.resetModules();
		getBuffer.mockReset();
		({ getDtekRegionData } = await import('$lib/server/kv/client'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('reads gzipped region data', async () => {
		getBuffer.mockResolvedValue(gzipped(regionData('kem')));

		const result = await getDtekRegionData('kem');

		expect(result).toEqual({ ok: true, value: regionData('kem') });
		expect(getBuffer).toHaveBeenCalledWith('dtek:data:kem');
	});

	it('serves repeat reads from memory instead of downloading again', async () => {
		getBuffer.mockResolvedValue(gzipped(regionData('kem')));

		await getDtekRegionData('kem');
		vi.advanceTimersByTime(59_000);
		const second = await getDtekRegionData('kem');

		expect(second).toEqual({ ok: true, value: regionData('kem') });
		expect(getBuffer).toHaveBeenCalledTimes(1);
	});

	it('downloads again once the memory copy is a minute old', async () => {
		getBuffer.mockResolvedValue(gzipped(regionData('kem')));

		await getDtekRegionData('kem');
		vi.advanceTimersByTime(60_000);
		await getDtekRegionData('kem');

		expect(getBuffer).toHaveBeenCalledTimes(2);
	});

	it('keeps a separate memory copy per region', async () => {
		getBuffer.mockImplementation(async (key) =>
			gzipped(regionData(key.endsWith('oem') ? 'oem' : 'kem'))
		);

		const kem = await getDtekRegionData('kem');
		const oem = await getDtekRegionData('oem');

		expect(kem.ok && kem.value.region).toBe('kem');
		expect(oem.ok && oem.value.region).toBe('oem');
		expect(getBuffer).toHaveBeenCalledTimes(2);
	});

	it('does not remember failures', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		getBuffer.mockResolvedValueOnce(null);
		getBuffer.mockResolvedValueOnce(gzipped(regionData('kem')));

		const missing = await getDtekRegionData('kem');
		const found = await getDtekRegionData('kem');

		expect(missing.ok).toBe(false);
		expect(found.ok).toBe(true);
	});
});
