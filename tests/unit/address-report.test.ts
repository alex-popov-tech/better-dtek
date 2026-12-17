import { describe, it, expect } from 'vitest';
import { buildAddressReport, dtekDateToIso } from '$lib/server/address-report';
import type { ScheduleResult } from '$lib/types/dtek';

const address = {
	region: 'oem' as const,
	city: 'м. Одеса',
	street: 'вул. Педагогічна',
	building: '25/39',
	label: 'Дім',
};

// Wednesday 2026-12-16, 22:30 in Kyiv (UTC+2)
const WED_EVENING = Date.parse('2026-12-16T20:30:00Z');
// Thursday 2026-12-17, 00:10 in Kyiv: past midnight, before the refresh moved "today"
const THU_NIGHT = Date.parse('2026-12-16T22:10:00Z');

const schedules: ScheduleResult = {
	schedules: {
		'GPV2.2': {
			'3': [
				{ from: 0, to: 4.5, status: 'no' },
				{ from: 4.5, to: 24, status: 'yes' },
			],
			'4': [
				{ from: 8, to: 12, status: 'maybe' },
				{ from: 12, to: 24, status: 'yes' },
			],
		},
	},
	todayDayOfWeek: '3',
	tomorrowDayOfWeek: '4',
	todayUpdated: true,
	tomorrowUpdated: false,
};

describe('buildAddressReport()', () => {
	it('returns the schedule per day, with fact telling DTEK’s real schedule from the plan', () => {
		const report = buildAddressReport({
			address,
			status: { group: 'GPV2.2' },
			schedules,
			now: WED_EVENING,
			fetchedAt: WED_EVENING,
		});

		expect(report).toEqual({
			address,
			group: 'GPV2.2',
			outage: null,
			schedule: {
				today: {
					date: '2026-12-16',
					fact: true,
					ranges: [
						{ from: '00:00', to: '04:30', status: 'off' },
						{ from: '04:30', to: '24:00', status: 'on' },
					],
				},
				tomorrow: {
					date: '2026-12-17',
					fact: false,
					ranges: [
						{ from: '08:00', to: '12:00', status: 'maybe' },
						{ from: '12:00', to: '24:00', status: 'on' },
					],
				},
			},
			fetchedAt: '2026-12-16T20:30:00.000Z',
		});
	});

	it('goes by the Kyiv date: after midnight yesterday’s "tomorrow" is today, and tomorrow is unknown', () => {
		const report = buildAddressReport({
			address,
			status: { group: 'GPV2.2' },
			schedules,
			now: THU_NIGHT,
			fetchedAt: THU_NIGHT,
		});

		expect(report.schedule?.today).toEqual({
			date: '2026-12-17',
			fact: false,
			ranges: [
				{ from: '08:00', to: '12:00', status: 'maybe' },
				{ from: '12:00', to: '24:00', status: 'on' },
			],
		});
		expect(report.schedule?.tomorrow).toBeNull();
	});

	it('gives the active outage with ISO times in Kyiv’s offset', () => {
		const report = buildAddressReport({
			address,
			status: {
				group: 'GPV2.2',
				outage: { type: 'emergency', from: '19:04 16.12.2026', to: '22:30 16.12.2026' },
			},
			schedules,
			now: WED_EVENING,
			fetchedAt: WED_EVENING,
		});

		expect(report.outage).toEqual({
			type: 'emergency',
			from: '2026-12-16T19:04:00+02:00',
			to: '2026-12-16T22:30:00+02:00',
		});
	});

	it('has no schedule when DTEK gives the building no group', () => {
		const report = buildAddressReport({
			address,
			status: {},
			schedules: null,
			now: WED_EVENING,
			fetchedAt: WED_EVENING,
		});

		expect(report.group).toBeNull();
		expect(report.schedule).toBeNull();
	});

	it('marks a day the group has no ranges for as null, not as an empty schedule', () => {
		const report = buildAddressReport({
			address,
			status: { group: 'GPV9.9' },
			schedules,
			now: WED_EVENING,
			fetchedAt: WED_EVENING,
		});

		expect(report.schedule).toEqual({ today: null, tomorrow: null });
	});
});

describe('dtekDateToIso()', () => {
	it('uses summer time (UTC+3) in summer', () => {
		expect(dtekDateToIso('08:15 01.07.2026')).toBe('2026-07-01T08:15:00+03:00');
	});

	it('keeps a string it cannot parse as it is', () => {
		expect(dtekDateToIso('скоро')).toBe('скоро');
	});
});
