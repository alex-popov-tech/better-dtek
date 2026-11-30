// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { encodeRegionData, decodeRegionData } from '$lib/server/kv/codec';
import type { DtekCachedRegion } from '$lib/types/dtek-cache';

const region: DtekCachedRegion = {
	region: 'kem',
	baseUrl: 'https://www.dtek-kem.com.ua',
	csrf: 'token',
	cookies: 'a=1; b=2',
	updateFact: '30.11.2026 22:00',
	cities: ['м. Київ'],
	streetsByCity: {
		'м. Київ': Array.from({ length: 500 }, (_, i) => `вул. Тестова ${i}`),
	},
	scheduleData: null,
	extractedAt: '2026-11-30T20:00:00.000Z',
};

describe('DTEK region data codec', () => {
	it('round-trips region data', () => {
		expect(decodeRegionData(encodeRegionData(region))).toEqual(region);
	});

	it('stores the data gzipped and much smaller than plain JSON', () => {
		const encoded = encodeRegionData(region);
		const plainSize = Buffer.byteLength(JSON.stringify(region));

		expect(encoded[0]).toBe(0x1f);
		expect(encoded[1]).toBe(0x8b);
		expect(encoded.length).toBeLessThan(plainSize / 3);
	});

	it('still reads plain JSON written before compression was introduced', () => {
		const legacy = Buffer.from(JSON.stringify(region), 'utf8');
		expect(decodeRegionData(legacy)).toEqual(region);
	});
});
