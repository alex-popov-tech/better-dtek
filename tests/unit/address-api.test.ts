import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ok, err } from '$lib/types';
import type { DtekBuildingStatus } from '$lib/types';
import { encodeAddressCode } from '$lib/utils/share-link';

const getStatus = vi.fn();
const getSchedules = vi.fn();

vi.mock('$lib/server', async () => {
	const { transformBuildingStatus } = await import('$lib/server/dtek/transform');
	return {
		getDtekService: () => ({ getStatus, getSchedules }),
		transformBuildingStatus,
	};
});

vi.mock('$lib/server/sentry', () => ({
	isSentryEnabled: () => false,
	captureDtekError: vi.fn(),
}));

// Real delays would make the error case wait 3.5s
vi.mock('$lib/utils/retry', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/utils/retry')>()),
	DEFAULT_RETRY_DELAYS: [0, 0, 0],
}));

import { GET } from '../../src/routes/api/a/[code]/+server';

const emergency: DtekBuildingStatus = {
	sub_type: 'Аварійні ремонтні роботи',
	start_date: '19:04 28.11.2026',
	end_date: '22:30 28.11.2026',
	type: '2',
	sub_type_reason: ['GPV2.2'],
	voluntarily: null,
};

const address = {
	region: 'oem' as const,
	city: 'м. Одеса',
	street: 'вул. Педагогічна',
	building: '25/39',
	label: 'Дім',
};

function call(code: string): Promise<Response> {
	return Promise.resolve(GET({ params: { code } } as never));
}

beforeEach(() => {
	getStatus.mockReset();
	getSchedules.mockReset();
	getStatus.mockResolvedValue(ok({ result: true, data: { '1': emergency, '25/39': emergency } }));
	getSchedules.mockResolvedValue(
		ok({
			schedules: {},
			todayDayOfWeek: null,
			tomorrowDayOfWeek: null,
			todayUpdated: false,
			tomorrowUpdated: false,
		})
	);
});

describe('GET /api/a/[code]', () => {
	it('returns the address the code stands for, with its status', async () => {
		const response = await call(encodeAddressCode(address));
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toContain('no-store');
		expect(body.address).toEqual(address);
		expect(body.group).toBe('GPV2.2');
		expect(body.outage).toEqual({
			type: 'emergency',
			from: '2026-11-28T19:04:00+02:00',
			to: '2026-11-28T22:30:00+02:00',
		});
		expect(body.schedule).toEqual({ today: null, tomorrow: null });
		expect(getStatus).toHaveBeenCalledWith('м. Одеса', 'вул. Педагогічна');
		expect(getSchedules).toHaveBeenCalledWith(['GPV2.2']);
	});

	it('is a 404 for a code that is not an address', async () => {
		const response = await call('not-a-code');
		expect(response.status).toBe(404);
		expect((await response.json()).error).toBe('INVALID_CODE');
		expect(getStatus).not.toHaveBeenCalled();
	});

	it('is a 404 when the building is no longer on the street', async () => {
		const response = await call(encodeAddressCode({ ...address, building: '999' }));
		expect(response.status).toBe(404);
		expect((await response.json()).error).toBe('BUILDING_NOT_FOUND');
	});

	it('passes DTEK errors on like /api/status does', async () => {
		getStatus.mockResolvedValue(err({ code: 'NETWORK_ERROR', message: 'down' }));
		const response = await call(encodeAddressCode(address));
		expect(response.status).toBeGreaterThanOrEqual(500);
		expect((await response.json()).error).toBe('NETWORK_ERROR');
	});
});
