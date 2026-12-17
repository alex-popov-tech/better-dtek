/**
 * The JSON form of one address (GET /api/a/<code>): its live status from DTEK and its
 * schedule for today and tomorrow, with `fact` telling DTEK's published daily
 * schedule from the weekly plan.
 */

import type { AddressInput } from '$lib/types/dashboard';
import type { BuildingStatus, OutageType } from '$lib/types/address';
import type { ScheduleRange, ScheduleResult } from '$lib/types/dtek';
import { getStatusCategory } from '$lib/utils/schedule';

const KYIV = 'Europe/Kyiv';

export interface AddressReportRange {
	/** "HH:MM", Kyiv time, inclusive */
	from: string;
	/** "HH:MM", Kyiv time, exclusive; "24:00" is the end of the day */
	to: string;
	status: 'on' | 'off' | 'maybe';
}

export interface AddressReportDay {
	/** Kyiv calendar date, "YYYY-MM-DD" */
	date: string;
	/** true: DTEK's published schedule for this date; false: the weekly plan */
	fact: boolean;
	ranges: AddressReportRange[];
}

export interface AddressReport {
	address: AddressInput;
	/** Schedule group, e.g. "GPV2.2"; null when DTEK gives the building none */
	group: string | null;
	/** Outage DTEK reports right now for the building, else null */
	outage: {
		type: OutageType;
		/** ISO 8601 with Kyiv's offset; DTEK's own string if it could not be parsed */
		from: string;
		to: string;
	} | null;
	/** null without a group; a day is null when there is no schedule for that date yet */
	schedule: { today: AddressReportDay | null; tomorrow: AddressReportDay | null } | null;
	/** When the live status was read, ISO 8601 */
	fetchedAt: string;
}

/** Kyiv's UTC offset in minutes at the given instant */
function kyivOffsetMinutes(utcMs: number): number {
	const name = new Intl.DateTimeFormat('en-US', { timeZone: KYIV, timeZoneName: 'longOffset' })
		.formatToParts(new Date(utcMs))
		.find((p) => p.type === 'timeZoneName')?.value;
	const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name ?? '');
	if (!match) return 0;
	const minutes = Number(match[2]) * 60 + Number(match[3]);
	return match[1] === '-' ? -minutes : minutes;
}

/** Kyiv calendar date of an instant, as [year, month (1-12), day] */
function kyivYmd(utcMs: number): [number, number, number] {
	const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: KYIV })
		.format(new Date(utcMs))
		.split('-')
		.map(Number);
	return [y, m, d];
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Today and tomorrow in Kyiv: their dates and day-of-week keys ("1"=Monday).
 * Tomorrow is computed on the calendar, not as now + 24h, which DST would skew.
 */
function kyivDays(now: number) {
	const [y, m, d] = kyivYmd(now);
	return [0, 1].map((offset) => {
		const date = new Date(Date.UTC(y, m - 1, d + offset));
		const dow = date.getUTCDay();
		return {
			date: `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`,
			dayOfWeek: String(dow === 0 ? 7 : dow),
		};
	});
}

/** DTEK's "HH:MM DD.MM.YYYY" (Kyiv time) as ISO 8601 with Kyiv's offset */
export function dtekDateToIso(value: string): string {
	const match = /^(\d{1,2}):(\d{2}) (\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value.trim());
	if (!match) return value;
	const [, hh, mi, dd, mm, yyyy] = match.map(Number);
	const asUtc = Date.UTC(yyyy, mm - 1, dd, hh, mi);
	// The offset of the instant this wall time is in Kyiv; checked twice for DST edges
	let offset = kyivOffsetMinutes(asUtc - 120 * 60_000);
	offset = kyivOffsetMinutes(asUtc - offset * 60_000);
	const sign = offset < 0 ? '-' : '+';
	const abs = Math.abs(offset);
	return `${yyyy}-${pad(mm)}-${pad(dd)}T${pad(hh)}:${pad(mi)}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function formatTime(time: number): string {
	const minutes = Math.round(time * 60);
	return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

const STATUS = { yes: 'on', no: 'off', maybe: 'maybe' } as const;

function toRanges(ranges: ScheduleRange[]): AddressReportRange[] {
	return ranges.map((r) => ({
		from: formatTime(r.from),
		to: formatTime(r.to),
		status: STATUS[getStatusCategory(r.status)],
	}));
}

export function buildAddressReport(input: {
	address: AddressInput;
	status: BuildingStatus;
	schedules: ScheduleResult | null;
	now: number;
	fetchedAt: number;
}): AddressReport {
	const { address, status, schedules, now, fetchedAt } = input;
	const group = status.group ?? null;

	let schedule: AddressReport['schedule'] = null;
	if (group) {
		const groupDays = schedules?.schedules[group];
		const [today, tomorrow] = kyivDays(now).map(({ date, dayOfWeek }): AddressReportDay | null => {
			const ranges = groupDays?.[dayOfWeek];
			if (!ranges || !schedules) return null;
			// The refresh resolved two days; the flag of whichever one this date is
			const fact =
				dayOfWeek === schedules.todayDayOfWeek
					? schedules.todayUpdated
					: dayOfWeek === schedules.tomorrowDayOfWeek
						? schedules.tomorrowUpdated
						: false;
			return { date, fact, ranges: toRanges(ranges) };
		});
		schedule = { today, tomorrow };
	}

	return {
		address,
		group,
		outage: status.outage
			? {
					type: status.outage.type,
					from: dtekDateToIso(status.outage.from),
					to: dtekDateToIso(status.outage.to),
				}
			: null,
		schedule,
		fetchedAt: new Date(fetchedAt).toISOString(),
	};
}
