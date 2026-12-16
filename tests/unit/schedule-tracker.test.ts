/**
 * Unit tests for the temporary schedule experiment (scripts/schedule-tracker.ts)
 */

import { describe, it, expect } from 'vitest';
import {
	kyivDate,
	parseTrackedGroups,
	describeRanges,
	logLine,
	trackSchedules,
	type TrackState,
} from '../../scripts/schedule-tracker';
import { isDtekRegion, type DtekCachedRegion } from '../../src/lib/types/dtek-cache';
import type { ScheduleRange } from '../../src/lib/types/dtek';

const off = (from: number, to: number): ScheduleRange => ({ from, to, status: 'no' });

function region(
	today: ScheduleRange[],
	tomorrow: ScheduleRange[],
	flags: { todayUpdated?: boolean; tomorrowUpdated?: boolean } = {}
): DtekCachedRegion {
	return {
		region: 'oem',
		baseUrl: 'https://www.dtek-oem.com.ua',
		csrf: 'x',
		cookies: '',
		updateFact: '16.12.2026 10:00',
		cities: [],
		streetsByCity: {},
		scheduleData: {
			todayDayOfWeek: '3',
			tomorrowDayOfWeek: '4',
			todayUpdated: flags.todayUpdated ?? true,
			tomorrowUpdated: flags.tomorrowUpdated ?? false,
			groups: { 'GPV3.1': { today, tomorrow } },
		},
		extractedAt: '2026-12-16T08:00:00.000Z',
	};
}

const tracked = [{ region: 'oem' as const, group: 'GPV3.1' }];
// 10:00 in Kyiv (UTC+2) on 16.12, and 00:30 Kyiv on 17.12
const morning = new Date('2026-12-16T08:00:00Z');
const afterMidnight = new Date('2026-12-16T22:30:00Z');

describe('kyivDate()', () => {
	it('uses the Kyiv calendar day, not UTC', () => {
		expect(kyivDate(afterMidnight)).toBe('2026-12-17');
		expect(kyivDate(afterMidnight, 1)).toBe('2026-12-18');
	});

	it('crosses month and year ends', () => {
		expect(kyivDate(new Date('2026-12-31T12:00:00Z'), 1)).toBe('2027-01-01');
	});
});

describe('parseTrackedGroups()', () => {
	it('reads region:group pairs and skips malformed or unknown ones', () => {
		expect(parseTrackedGroups(' oem:GPV3.1, xx:GPV1 ,kem:,kem:GPV1.2', isDtekRegion)).toEqual([
			{ region: 'oem', group: 'GPV3.1' },
			{ region: 'kem', group: 'GPV1.2' },
		]);
		expect(parseTrackedGroups(undefined, isDtekRegion)).toEqual([]);
	});
});

describe('describeRanges()', () => {
	it('lists off and maybe hours', () => {
		expect(
			describeRanges([
				{ from: 0, to: 8, status: 'yes' },
				off(8, 11.5),
				{ from: 11.5, to: 14, status: 'yes' },
				off(14, 18),
				{ from: 20, to: 21, status: 'maybe' },
			])
		).toBe('off 08:00–11:30, 14:00–18:00; maybe 20:00–21:00');
	});

	it('says so when there is nothing off', () => {
		expect(describeRanges([{ from: 0, to: 24, status: 'yes' }])).toBe('no outages');
	});
});

describe('logLine()', () => {
	it('records dates, both flags and all groups', () => {
		const line = JSON.parse(logLine(region([off(8, 12)], []), morning));
		expect(line).toMatchObject({
			at: '2026-12-16T08:00:00.000Z',
			region: 'oem',
			today: '2026-12-16',
			tomorrow: '2026-12-17',
			todayUpdated: true,
			tomorrowUpdated: false,
		});
		expect(line.groups['GPV3.1'].today).toEqual([off(8, 12)]);
	});
});

describe('trackSchedules()', () => {
	it('reports both days on first sight, as the baseline', () => {
		const { state, messages } = trackSchedules(
			{},
			tracked,
			{ oem: region([off(8, 12)], []) },
			morning
		);
		expect(messages).toEqual([
			'📅 OEM GPV3.1, today 16.12 (fact): off 08:00–12:00',
			'📅 OEM GPV3.1, tomorrow 17.12 (plan): no outages',
		]);
		expect(Object.keys(state['oem:GPV3.1'])).toEqual(['2026-12-16', '2026-12-17']);
	});

	it('stays quiet when nothing changed', () => {
		const data = { oem: region([off(8, 12)], []) };
		const first = trackSchedules({}, tracked, data, morning);
		expect(trackSchedules(first.state, tracked, data, morning).messages).toEqual([]);
	});

	it('reports a changed schedule with what it was', () => {
		const first = trackSchedules({}, tracked, { oem: region([off(8, 12)], []) }, morning);
		const { messages } = trackSchedules(
			first.state,
			tracked,
			{ oem: region([off(8, 12)], [off(14, 16)], { tomorrowUpdated: true }) },
			morning
		);
		expect(messages).toEqual([
			'📅 OEM GPV3.1, tomorrow 17.12 changed (fact): off 14:00–16:00\n   was (plan): no outages',
		]);
	});

	it('compares the new today with what was tomorrow before midnight', () => {
		const evening = trackSchedules(
			{},
			tracked,
			{ oem: region([], [off(8, 12)], { tomorrowUpdated: true }) },
			morning
		);
		const { state, messages } = trackSchedules(
			evening.state,
			tracked,
			{ oem: region([off(8, 12)], []) },
			afterMidnight
		);
		// 17.12 is unchanged; only the newly visible 18.12 is reported
		expect(messages).toEqual(['📅 OEM GPV3.1, tomorrow 18.12 (plan): no outages']);
		expect(Object.keys(state['oem:GPV3.1'])).toEqual(['2026-12-17', '2026-12-18']);
	});

	it('keeps the state of a region this run did not refresh', () => {
		const state: TrackState = { 'oem:GPV3.1': { '2026-12-16': { updated: true, ranges: [] } } };
		expect(trackSchedules(state, tracked, {}, morning)).toEqual({ state, messages: [] });
	});
});
