import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ok } from '$lib/types';
import type { DtekBuildingStatus } from '$lib/types';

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

import { GET } from '../../src/routes/api/status/+server';

const noOutage: DtekBuildingStatus = {
	sub_type: null,
	start_date: null,
	end_date: null,
	type: null,
	sub_type_reason: ['GPV1.1'],
	voluntarily: null,
};

const emergency: DtekBuildingStatus = {
	sub_type: 'Аварійні ремонтні роботи',
	start_date: '19:04 28.11.2026',
	end_date: '22:30 28.11.2026',
	type: '2',
	sub_type_reason: ['GPV2.2'],
	voluntarily: null,
};

function call(query: Record<string, string>): Promise<Response> {
	const url = new URL('http://localhost/api/status');
	for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
	return Promise.resolve(GET({ url } as never));
}

const street = { region: 'oem', city: 'м. Одеса', street: 'вул. Педагогічна' };

beforeEach(() => {
	getStatus.mockReset();
	getSchedules.mockReset();
	getStatus.mockResolvedValue(
		ok({ result: true, data: { '1': noOutage, '25/39': emergency, toString: noOutage } })
	);
	getSchedules.mockImplementation(async (groupIds: string[]) =>
		ok({
			schedules: Object.fromEntries(groupIds.map((id) => [id, {}])),
			tomorrowUpdated: false,
		})
	);
});

describe('GET /api/status', () => {
	it('returns every building of the street without ?building=', async () => {
		const response = await call(street);
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(Object.keys(body.buildings)).toEqual(['1', '25/39', 'toString']);
		expect(Object.keys(body.schedules).sort()).toEqual(['GPV1.1', 'GPV2.2']);
	});

	it('returns only the requested building and its group schedule', async () => {
		const response = await call({ ...street, building: '25/39' });
		const body = await response.json();

		expect(response.status).toBe(200);
		expect(body.buildings).toEqual({
			'25/39': {
				group: 'GPV2.2',
				outage: { type: 'emergency', from: '19:04 28.11.2026', to: '22:30 28.11.2026' },
			},
		});
		expect(Object.keys(body.schedules)).toEqual(['GPV2.2']);
	});

	it('answers 404 for a building that is not on the street', async () => {
		const response = await call({ ...street, building: '999' });

		expect(response.status).toBe(404);
		expect((await response.json()).error).toBe('BUILDING_NOT_FOUND');
	});

	it('does not match inherited object properties', async () => {
		const response = await call({ ...street, building: 'constructor' });

		expect(response.status).toBe(404);
	});

	it('rejects an empty building', async () => {
		const response = await call({ ...street, building: '' });

		expect(response.status).toBe(400);
	});
});
