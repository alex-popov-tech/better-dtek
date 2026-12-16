/**
 * Temporary experiment (Dec 2026): records how DTEK's schedules for today and
 * tomorrow change over the day, to compare with real outages. DTEK has been posting
 * daily "emergency" outages that look like they follow a schedule.
 *
 * - Every run appends one line per refreshed region to a JSONL log.
 * - For the groups in TRACK_GROUPS ("oem:GPV3.1,kem:GPV1.2"), a schedule that differs
 *   from the last one seen for the same date becomes a message for the homelab's
 *   Telegram alert.
 *
 * Shared with the refresh script (run with tsx), so imports here must stay relative.
 */

import type { DtekCachedRegion, DtekRegion } from '../src/lib/types/dtek-cache.js';
import type { ScheduleRange } from '../src/lib/types/dtek.js';

/** One group's schedule for one date, as last seen */
export interface SeenSchedule {
	/** true: DTEK's real schedule for that day (fact); false: the weekly plan */
	updated: boolean;
	ranges: ScheduleRange[];
}

/** "region:group" → date (YYYY-MM-DD, Kyiv) → schedule last seen for it */
export type TrackState = Record<string, Record<string, SeenSchedule>>;

export interface TrackedGroup {
	region: DtekRegion;
	group: string;
}

/** Kyiv calendar date of `now` plus `offsetDays`, as YYYY-MM-DD */
export function kyivDate(now: Date, offsetDays = 0): string {
	const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(now);
	if (offsetDays === 0) return today;
	const d = new Date(`${today}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + offsetDays);
	return d.toISOString().slice(0, 10);
}

/** Parses TRACK_GROUPS: comma-separated "region:group"; malformed entries are skipped */
export function parseTrackedGroups(
	value: string | undefined,
	isRegion: (r: string) => r is DtekRegion
): TrackedGroup[] {
	if (!value) return [];
	return value
		.split(',')
		.map((entry) => entry.trim().split(':'))
		.filter(([region, group]) => region && group && isRegion(region))
		.map(([region, group]) => ({ region: region as DtekRegion, group }));
}

/** One line of the JSONL log: a region's schedules as this run saw them */
export function logLine(data: DtekCachedRegion, now: Date): string {
	const s = data.scheduleData;
	return JSON.stringify({
		at: now.toISOString(),
		region: data.region,
		updateFact: data.updateFact,
		today: kyivDate(now),
		tomorrow: kyivDate(now, 1),
		todayUpdated: s?.todayUpdated ?? null,
		tomorrowUpdated: s?.tomorrowUpdated ?? null,
		groups: s?.groups ?? null,
	});
}

const hhmm = (t: number) =>
	`${String(Math.floor(t)).padStart(2, '0')}:${t % 1 === 0.5 ? '30' : '00'}`;

/** "off 08:00–11:30, 14:00–18:00; maybe 20:00–21:00", or "no outages" */
export function describeRanges(ranges: ScheduleRange[]): string {
	const list = (status: ScheduleRange['status']) =>
		ranges
			.filter((r) => r.status === status)
			.map((r) => `${hhmm(r.from)}–${hhmm(r.to)}`)
			.join(', ');
	const parts = [];
	const off = list('no');
	const maybe = list('maybe');
	if (off) parts.push(`off ${off}`);
	if (maybe) parts.push(`maybe ${maybe}`);
	return parts.length > 0 ? parts.join('; ') : 'no outages';
}

const same = (a: SeenSchedule, b: SeenSchedule) =>
	a.updated === b.updated && JSON.stringify(a.ranges) === JSON.stringify(b.ranges);

const source = (s: SeenSchedule) => (s.updated ? 'fact' : 'plan');

/**
 * Compares the tracked groups' schedules for today and tomorrow with the last ones
 * seen for the same dates. Returns the new state (only today and tomorrow kept, plus
 * groups of regions this run did not refresh, left as they were) and one plain-text
 * message per new or changed schedule. A date's first sighting is a message too: it
 * is the baseline the later changes are read against.
 */
export function trackSchedules(
	state: TrackState,
	tracked: TrackedGroup[],
	regions: Partial<Record<DtekRegion, DtekCachedRegion>>,
	now: Date
): { state: TrackState; messages: string[] } {
	const next: TrackState = { ...state };
	const messages: string[] = [];
	const days = [
		{ label: 'today', date: kyivDate(now) },
		{ label: 'tomorrow', date: kyivDate(now, 1) },
	] as const;

	for (const { region, group } of tracked) {
		const data = regions[region]?.scheduleData;
		if (!data) continue;
		const key = `${region}:${group}`;
		const before = state[key] ?? {};
		const after: Record<string, SeenSchedule> = {};
		const groupData = data.groups[group];

		for (const { label, date } of days) {
			const seen: SeenSchedule | undefined = groupData && {
				updated: label === 'today' ? (data.todayUpdated ?? false) : data.tomorrowUpdated,
				ranges: label === 'today' ? groupData.today : groupData.tomorrow,
			};
			if (!seen) continue;
			after[date] = seen;
			const old = before[date];
			if (old && same(old, seen)) continue;
			const head = `📅 ${region.toUpperCase()} ${group}, ${label} ${date.slice(8)}.${date.slice(5, 7)}`;
			messages.push(
				old
					? `${head} changed (${source(seen)}): ${describeRanges(seen.ranges)}\n   was (${source(old)}): ${describeRanges(old.ranges)}`
					: `${head} (${source(seen)}): ${describeRanges(seen.ranges)}`
			);
		}
		next[key] = after;
	}

	return { state: next, messages };
}
