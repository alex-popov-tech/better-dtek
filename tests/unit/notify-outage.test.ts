import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	lastOutageKey,
	encodeLastOutage,
	decodeLastOutage,
	sameOutage,
	outageMessage,
	type NotifyAddress,
} from '$lib/server/notify/outage';
import type { ActiveOutage } from '$lib/types/address';

const address: NotifyAddress = {
	region: 'oem',
	city: 'м. Одеса',
	street: 'вул. Педагогічна',
	building: '25/39',
};

const outage: ActiveOutage = {
	type: 'emergency',
	from: '19:04 28.11.2026',
	to: '22:30 28.11.2026',
};

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('lastOutageKey', () => {
	it('uses the production prefix inside GitHub Actions', () => {
		vi.stubEnv('GITHUB_ACTIONS', 'true');
		expect(lastOutageKey(address)).toBe('notify:last:oem:м. Одеса:вул. Педагогічна:25/39');
	});

	it('uses the dev prefix everywhere else', () => {
		vi.stubEnv('GITHUB_ACTIONS', '');
		expect(lastOutageKey(address)).toBe('notify-dev:last:oem:м. Одеса:вул. Педагогічна:25/39');
	});
});

describe('last outage encoding', () => {
	it('round-trips an outage', () => {
		expect(decodeLastOutage(encodeLastOutage(outage))).toEqual({ known: true, outage });
	});

	it('round-trips "no outage" as known', () => {
		expect(decodeLastOutage(encodeLastOutage(null))).toEqual({ known: true, outage: null });
	});

	it('treats a missing key as unknown', () => {
		expect(decodeLastOutage(null)).toEqual({ known: false });
	});

	it('treats unreadable values as unknown', () => {
		expect(decodeLastOutage('not json')).toEqual({ known: false });
		expect(decodeLastOutage('{"outage":{"type":"other"}}')).toEqual({ known: false });
	});
});

describe('sameOutage', () => {
	it('is true for equal outages and for two nulls', () => {
		expect(sameOutage(outage, { ...outage })).toBe(true);
		expect(sameOutage(null, null)).toBe(true);
	});

	it('is false when an outage appears or clears', () => {
		expect(sameOutage(null, outage)).toBe(false);
		expect(sameOutage(outage, null)).toBe(false);
	});

	it('is false when the end time moves', () => {
		expect(sameOutage(outage, { ...outage, to: '23:00 28.11.2026' })).toBe(false);
	});
});

describe('outageMessage', () => {
	it('puts the date before the time', () => {
		expect(outageMessage(outage)).toBe(
			'👷⚠️ ДТЕК: зафіксоване аварійне відключення з 28.11.2026 19:04 до 28.11.2026 22:30'
		);
	});

	it('reports a cleared outage', () => {
		expect(outageMessage(null)).toBe('👷✅ ДТЕК: аварійне відключення за адресою відсутнє');
	});
});
