#!/usr/bin/env npx tsx

/**
 * DTEK Data Refresh Script
 *
 * Extracts DTEK data from all 4 regions using Playwright and stores in Redis.
 *
 * Usage:
 *   npx tsx scripts/refresh-dtek-data.ts                # Uses .env file
 *   npx tsx scripts/refresh-dtek-data.ts --headed       # Visible browser
 *   npx tsx scripts/refresh-dtek-data.ts --region=kem   # Single region
 *   npx tsx scripts/refresh-dtek-data.ts --dry-run      # Extract only, no Redis
 *
 * --dry-run is for trying another connection (e.g. a phone hotspot): the session it
 * creates must never reach Redis, or dtek-proxy would replay it from the home IP.
 */

import 'dotenv/config';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { z } from 'zod';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright';
import Redis from 'ioredis';
import {
	ImpervaBlockError,
	ScheduleUnavailableError,
	detectEmergency,
	detectImpervaBlock,
	detectMaintenance,
	errorSummary,
	launchOptions,
	userAgentFor,
	withRetry,
	type UnavailableKind,
} from './refresh-guards.js';
import {
	logLine,
	parseTrackedGroups,
	trackSchedules,
	type TrackState,
} from './schedule-tracker.js';

// Artifacts: one directory per run, holding the extracted data and, for every failed
// attempt, a screenshot and the HTML the page showed. Only the newest runs are kept.
const ARTIFACTS_DIR = 'artifacts';
const RUNS_DIR = `${ARTIFACTS_DIR}/runs`;
const RUNS_TO_KEEP = 20;
/** Summary of the latest run, for the homelab loop's Telegram message */
const LAST_RUN_FILE = `${ARTIFACTS_DIR}/last-run.json`;
// Temporary schedule experiment (see schedule-tracker.ts). Outside RUNS_DIR, so pruning
// runs keeps them.
const SCHEDULE_LOG_FILE = `${ARTIFACTS_DIR}/schedule-log.jsonl`;
const SCHEDULE_STATE_FILE = `${ARTIFACTS_DIR}/schedule-track.json`;

/** What one failed attempt left behind; paths are relative to the repo root */
interface AttemptFailure {
	reason: string;
	error: string;
	/** Imperva answered 403: the IP is blocked, retrying soon only makes it worse */
	blocked: boolean;
	/** DTEK itself shows no schedules: the region is not failed, see RunSummary.maintenance */
	unavailable?: UnavailableKind;
	screenshot?: string;
	video?: string;
}

interface RunSummary {
	runDir: string;
	succeeded: DtekRegion[];
	failed: Array<{ region: DtekRegion; url: string } & AttemptFailure>;
	/**
	 * Regions where DTEK itself shows no schedules (maintenance stub or emergency
	 * outages): a warning, not a failure. Their previous data stays in Redis (its TTL is
	 * extended) until the schedules are back.
	 */
	maintenance: Array<{
		region: DtekRegion;
		kind: UnavailableKind;
		url: string;
		reason: string;
		screenshot?: string;
	}>;
	/** Plain-text messages about tracked groups' new or changed schedules */
	scheduleChanges: string[];
}
import {
	DTEK_REGIONS,
	DTEK_CACHE_TTL,
	DTEK_REGION_URLS,
	DTEK_REGION_CITY_NAMES,
	dtekDataKey,
	isDtekRegion,
	type DtekRegion,
	type DtekCachedRegion,
	type ScheduleData,
	type HourlySchedule,
} from '../src/lib/types/dtek-cache.js';
import type { ScheduleStatus, ScheduleRange } from '../src/lib/types/dtek.js';
import { encodeRegionData } from '../src/lib/server/kv/codec.js';

// -----------------------------------------------------------------------------
// Validation
// -----------------------------------------------------------------------------

const DisconScheduleSchema = z.object({
	streets: z
		.union([z.record(z.string(), z.array(z.string())), z.array(z.string())])
		.refine((v) => (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0), {
			message: 'streets must not be empty',
		}),
	fact: z.object({
		update: z.string().min(1),
		// data can be empty array [] or object { timestamp: { groupId: { hour: status } } }
		data: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).optional(),
		// today is the timestamp key to use for current day in data
		today: z.number().optional(),
	}),
	preset: z.unknown(),
});

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const RETRY_ATTEMPTS = 10;
const RETRY_DELAYS = [5_000, 10_000, 30_000, 60_000]; // 5s, 10s, 30s, 60s (then stays at 60s)
/** Pause between regions, so the visits do not arrive back to back */
const REGION_GAP_MS = [3_000, 8_000];
/** Exit code when Imperva blocked any region: the homelab loop backs off longer */
const EXIT_BLOCKED = 3;
const PAGE_TIMEOUT = 10_000; // 10s timeout for page navigation

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Every log line starts with a UTC timestamp, in the same format as the homelab
// loop's own lines (2026-12-10T08:01:02Z)
for (const method of ['log', 'error'] as const) {
	const write = console[method].bind(console);
	console[method] = (...args: unknown[]) =>
		write(`${new Date().toISOString().slice(0, 19)}Z`, ...args);
}

/** Region tag plus the URL under test, put in front of every log line of that region */
function regionLabel(region: DtekRegion): string {
	return `[${region.toUpperCase()} ${shutdownsUrl(region)}]`;
}

function shutdownsUrl(region: DtekRegion): string {
	return `${DTEK_REGION_URLS[region]}/ua/shutdowns`;
}

/** Keep the newest `keep` run directories (names sort by time) */
function pruneRuns(keep: number): void {
	const runs = readdirSync(RUNS_DIR).sort();
	for (const dir of runs.slice(0, Math.max(0, runs.length - keep))) {
		rmSync(`${RUNS_DIR}/${dir}`, { recursive: true, force: true });
	}
}

/** Extract balanced JSON from text starting after marker */
function extractJson(text: string, marker: string, open: string, close: string): unknown {
	const start = text.indexOf(marker);
	if (start === -1) return null;
	const eq = text.indexOf('=', start);
	if (eq === -1) return null;

	// Find the open bracket - must be immediately after = (with optional whitespace)
	let jsonStart = -1;
	for (let i = eq + 1; i < text.length; i++) {
		const ch = text[i];
		if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
		if (ch === open) {
			jsonStart = i;
			break;
		}
		// Found a non-whitespace char that isn't the expected opener - wrong format
		return null;
	}
	if (jsonStart === -1) return null;

	let depth = 0;
	for (let i = jsonStart; i < text.length; i++) {
		if (text[i] === open) depth++;
		else if (text[i] === close && --depth === 0) {
			try {
				return JSON.parse(text.slice(jsonStart, i + 1));
			} catch {
				return null;
			}
		}
	}
	return null;
}

/** Parse DisconSchedule data from page HTML */
function parseDisconSchedule(html: string) {
	return {
		// Try object format first (multi-city), then array (single-city like KEM)
		streets:
			extractJson(html, 'DisconSchedule.streets', '{', '}') ??
			extractJson(html, 'DisconSchedule.streets', '[', ']'),
		fact: extractJson(html, 'DisconSchedule.fact', '{', '}'),
		preset: extractJson(html, 'DisconSchedule.preset', '{', '}'),
	};
}

/** Get current day of week in Kyiv timezone (1=Monday, 7=Sunday) */
function getKyivDayOfWeek(date: Date = new Date()): string {
	const kyivDate = new Date(date.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' }));
	const jsDay = kyivDate.getDay(); // 0=Sunday, 1=Monday, ...
	// Convert to ISO: 1=Monday, 7=Sunday
	return String(jsDay === 0 ? 7 : jsDay);
}

/** Get tomorrow's day of week in Kyiv timezone */
function getKyivTomorrowDayOfWeek(): string {
	const tomorrow = new Date();
	tomorrow.setDate(tomorrow.getDate() + 1);
	return getKyivDayOfWeek(tomorrow);
}

// -----------------------------------------------------------------------------
// Schedule Compression
// -----------------------------------------------------------------------------

type NormalizedStatus = 'yes' | 'maybe' | 'no';

function normalizeStatus(status: ScheduleStatus): NormalizedStatus {
	if (status === 'yes') return 'yes';
	if (status === 'maybe' || status === 'mfirst' || status === 'msecond') return 'maybe';
	return 'no';
}

/** Check if all statuses across all groups are 'yes' (no real outage data) */
function isAllYesSchedule(data: Record<string, Record<string, ScheduleStatus>>): boolean {
	return Object.values(data).every((group) =>
		Object.values(group).every((status) => status === 'yes')
	);
}

function addRange(
	ranges: ScheduleRange[],
	from: number,
	to: number,
	status: NormalizedStatus
): void {
	const last = ranges[ranges.length - 1];
	if (last && last.to === from && last.status === status) {
		last.to = to;
	} else {
		ranges.push({ from, to, status });
	}
}

/**
 * Compress hourly schedule to ranges with normalized statuses
 * Hour key mapping: "1" → 00:00-01:00, "10" → 09:00-10:00
 */
function compressDaySchedule(dayData: HourlySchedule): ScheduleRange[] {
	const ranges: ScheduleRange[] = [];

	for (let hourKey = 1; hourKey <= 24; hourKey++) {
		const rawStatus = dayData[String(hourKey)];
		if (!rawStatus) continue;

		const hourStart = hourKey - 1;

		if (rawStatus === 'mfirst') {
			addRange(ranges, hourStart, hourStart + 0.5, 'maybe');
			addRange(ranges, hourStart + 0.5, hourStart + 1, 'yes');
		} else if (rawStatus === 'msecond') {
			addRange(ranges, hourStart, hourStart + 0.5, 'yes');
			addRange(ranges, hourStart + 0.5, hourStart + 1, 'maybe');
		} else if (rawStatus === 'first') {
			addRange(ranges, hourStart, hourStart + 0.5, 'no');
			addRange(ranges, hourStart + 0.5, hourStart + 1, 'yes');
		} else if (rawStatus === 'second') {
			addRange(ranges, hourStart, hourStart + 0.5, 'yes');
			addRange(ranges, hourStart + 0.5, hourStart + 1, 'no');
		} else {
			addRange(ranges, hourStart, hourStart + 1, normalizeStatus(rawStatus));
		}
	}

	return ranges;
}

/**
 * Resolve schedules from fact.data (real-time) and preset.data (static).
 * For today: use fact.data if available, else preset.data
 * For tomorrow: use fact.data if a second (larger) timestamp key exists, else preset.data
 * Returns pre-compressed ranges ready for storage.
 */
function resolveSchedules(
	presetData: unknown,
	factData: unknown,
	factToday: number | undefined
): ScheduleData | null {
	// Parse preset.data structure: groupId → dayOfWeek → hour → status
	const preset = presetData as Record<
		string,
		Record<string, Record<string, ScheduleStatus>>
	> | null;
	if (!preset || typeof preset !== 'object') {
		return null;
	}

	const todayDow = getKyivDayOfWeek();
	const tomorrowDow = getKyivTomorrowDayOfWeek();

	// Parse fact.data structure: timestamp → groupId → hour → status
	// fact.data can be [] (empty) or { timestamp: { groupId: { hour: status } } }
	// When two timestamps exist, the larger one (not matching factToday) is tomorrow's data
	const fact = factData as
		| Record<string, Record<string, Record<string, ScheduleStatus>>>
		| unknown[]
		| null;
	const factTodayData =
		fact && !Array.isArray(fact) && factToday
			? (fact[String(factToday)] as Record<string, Record<string, ScheduleStatus>> | undefined)
			: undefined;

	// Look for a tomorrow key in fact.data: the largest numeric key greater than factToday
	let factTomorrowData: Record<string, Record<string, ScheduleStatus>> | undefined;
	if (fact && !Array.isArray(fact) && factToday) {
		const tomorrowKey = Object.keys(fact)
			.map(Number)
			.filter((k) => !isNaN(k) && k > factToday)
			.sort((a, b) => b - a)[0];
		if (tomorrowKey !== undefined) {
			factTomorrowData = fact[String(tomorrowKey)] as
				| Record<string, Record<string, ScheduleStatus>>
				| undefined;
		}
	}

	// Collect all group IDs from all sources
	const groupIds = new Set<string>();
	for (const groupId of Object.keys(preset)) {
		groupIds.add(groupId);
	}
	if (factTodayData) {
		for (const groupId of Object.keys(factTodayData)) {
			groupIds.add(groupId);
		}
	}
	if (factTomorrowData) {
		for (const groupId of Object.keys(factTomorrowData)) {
			groupIds.add(groupId);
		}
	}

	// Build schedule data for each group with compressed ranges
	const groups: ScheduleData['groups'] = {};

	for (const groupId of Array.from(groupIds)) {
		// Today: prefer fact, fallback to preset
		const todayHourly: HourlySchedule =
			factTodayData?.[groupId] ?? preset[groupId]?.[todayDow] ?? {};

		// Tomorrow: prefer fact (if a second timestamp exists), fallback to preset
		const tomorrowHourly: HourlySchedule =
			factTomorrowData?.[groupId] ?? preset[groupId]?.[tomorrowDow] ?? {};

		// Compress hourly data to ranges
		groups[groupId] = {
			today: compressDaySchedule(todayHourly),
			tomorrow: compressDaySchedule(tomorrowHourly),
		};
	}

	return {
		todayDayOfWeek: todayDow,
		tomorrowDayOfWeek: tomorrowDow,
		todayUpdated: !!factTodayData,
		tomorrowUpdated: !!factTomorrowData && !isAllYesSchedule(factTomorrowData),
		groups,
	};
}

// -----------------------------------------------------------------------------
// Extraction
// -----------------------------------------------------------------------------

/**
 * Saves what the page showed when an attempt failed and returns a one-line description
 * of it, so a log line says more than "locator.waitFor: Timeout exceeded".
 */
async function describeFailure(
	page: Page,
	runDir: string,
	region: DtekRegion,
	attempt: number,
	httpStatus: number | null,
	failure: AttemptFailure
): Promise<string> {
	const base = `${runDir}/${region}-attempt${attempt}`;
	const facts = [`HTTP ${httpStatus ?? 'no response'}`, `at ${page.url()}`];
	try {
		facts.push(`title "${await page.title()}"`);
	} catch {
		// page may be mid-navigation or crashed
	}
	// Block pages (Imperva puts its message in an iframe) say why in their text
	const texts: string[] = [];
	for (const frame of page.frames()) {
		try {
			texts.push(await frame.locator('body').innerText({ timeout: 1_000 }));
		} catch {
			// detached or empty frame
		}
	}
	const text = texts.join(' ').replace(/\s+/g, ' ').trim();
	if (text) facts.push(`text "${text.length > 200 ? `${text.slice(0, 200)}…` : text}"`);
	try {
		await page.screenshot({ path: `${base}.png`, fullPage: true, timeout: 5_000 });
		facts.push(`screenshot ${base}.png`);
		failure.screenshot = `${base}.png`;
	} catch (error) {
		facts.push(`no screenshot (${errorSummary(error)})`);
	}
	try {
		writeFileSync(`${base}.html`, await page.content());
	} catch {
		// the screenshot is the important part
	}
	return facts.join(', ');
}

/**
 * One attempt at one region, in a fresh browser context: like a new incognito window,
 * nothing (cookies, storage, cache) carries over from other regions or attempts.
 */
async function extractRegion(
	browser: Browser,
	region: DtekRegion,
	runDir: string,
	attempt: number,
	onFailure: (failure: AttemptFailure) => void
): Promise<DtekCachedRegion> {
	const baseUrl = DTEK_REGION_URLS[region];
	const url = shutdownsUrl(region);

	const context = await browser.newContext({
		userAgent: userAgentFor(process.platform, browser.version()),
		recordVideo: { dir: `${runDir}/videos`, size: { width: 1280, height: 720 } },
	});
	const page = await context.newPage();

	// Chrome loads the page itself and we read the raw HTML (before its JS changes the
	// DOM) from the browser's own response. Fetching it through Playwright instead
	// (route.fetch) uses Node's HTTP client, whose non-browser TLS fingerprint Imperva
	// blocks with Error 15. The latest document response wins: Imperva's JS challenge
	// reloads the page.
	// A holder, not `let`s: TS cannot see the listener's assignments
	const seen: { status: number | null; response: Response | null; html: string } = {
		status: null,
		response: null,
		html: '',
	};
	page.on('response', (response) => {
		const request = response.request();
		if (request.isNavigationRequest() && request.resourceType() === 'document') {
			if (new URL(response.url()).pathname === new URL(url).pathname) {
				seen.status = response.status();
				seen.response = response;
			}
		}
	});
	const documentHtml = async (): Promise<string> => {
		try {
			seen.html = (await seen.response?.text()) ?? '';
		} catch {
			// body gone (e.g. the page navigated on): keep what was read before
		}
		return seen.html;
	};

	// A holder, not a `let`: TS would narrow a `let` to null inside `finally`
	const outcome: { failure: AttemptFailure | null } = { failure: null };
	try {
		try {
			return await readPage(page, context, region, baseUrl, url, documentHtml, () => seen.status);
		} catch (error) {
			// The 403 can be known while goto still fails: a block page may never reach
			// network idle. It is a block either way, and must not be retried. The same
			// goes for the maintenance stub and emergency outages.
			const html = seen.status !== null ? await documentHtml() : '';
			const blockReason =
				error instanceof ImpervaBlockError
					? error.message
					: seen.status !== null
						? detectImpervaBlock(seen.status, html)
						: null;
			let unavailable: ScheduleUnavailableError | null = null;
			if (blockReason === null) {
				if (error instanceof ScheduleUnavailableError) unavailable = error;
				else {
					const maintenance =
						detectMaintenance(html) ?? detectMaintenance(await page.content().catch(() => ''));
					const emergency = detectEmergency(html);
					if (maintenance) unavailable = new ScheduleUnavailableError('maintenance', maintenance);
					else if (emergency) unavailable = new ScheduleUnavailableError('emergency', emergency);
				}
			}
			const failure: AttemptFailure = {
				reason: blockReason ?? unavailable?.message ?? errorSummary(error),
				error: '',
				blocked: blockReason !== null,
				unavailable: unavailable?.kind,
			};
			outcome.failure = failure;
			const details = await describeFailure(page, runDir, region, attempt, seen.status, failure);
			failure.error = `${failure.reason} (${details})`;
			if (failure.blocked) throw new ImpervaBlockError(failure.error);
			if (unavailable) throw new ScheduleUnavailableError(unavailable.kind, failure.error);
			throw new Error(failure.error, { cause: error });
		}
	} finally {
		// These fail when the browser died; that must not hide the attempt's own error
		await page.close().catch(() => {});
		// Keep the video of a failed attempt under a findable name, drop the rest
		const video = page.video();
		const { failure } = outcome;
		if (video && failure) {
			const path = `${runDir}/${region}-attempt${attempt}.webm`;
			try {
				await video.saveAs(path);
				failure.video = path;
			} catch {
				// the screenshot usually says enough
			}
		}
		await video?.delete().catch(() => {});
		await context.close().catch(() => {});
		if (failure) onFailure(failure);
	}
}

async function readPage(
	page: Page,
	context: BrowserContext,
	region: DtekRegion,
	baseUrl: string,
	url: string,
	documentHtml: () => Promise<string>,
	documentStatus: () => number | null
): Promise<DtekCachedRegion> {
	await page.goto(url, { waitUntil: 'networkidle', timeout: PAGE_TIMEOUT });

	// Raw HTML of the latest shutdowns document, as the server sent it
	const rawHtml = await documentHtml();
	const status = documentStatus();
	const block = status === null ? null : detectImpervaBlock(status, rawHtml);
	if (block) throw new ImpervaBlockError(block);
	const maintenance = detectMaintenance(rawHtml);
	if (maintenance) throw new ScheduleUnavailableError('maintenance', maintenance);
	const emergency = detectEmergency(rawHtml);
	if (emergency) throw new ScheduleUnavailableError('emergency', emergency);

	// Wait for CSRF token
	const csrfLocator = page.locator('meta[name="csrf-token"]');
	await csrfLocator.waitFor({ state: 'attached', timeout: 5_000 });
	const csrf = await csrfLocator.getAttribute('content');
	if (!csrf) throw new Error('CSRF token is empty');

	// Parse DisconSchedule from RAW HTML (before JS modified/removed it)
	if (!rawHtml) throw new Error('Failed to capture raw HTML response');
	const raw = parseDisconSchedule(rawHtml);
	const validated = DisconScheduleSchema.parse(raw);

	// Normalize streets (can be array for single-city regions or object for multi-city)
	const streetsByCity: Record<string, string[]> = Array.isArray(validated.streets)
		? { [DTEK_REGION_CITY_NAMES[region]]: validated.streets }
		: (validated.streets as Record<string, string[]>);

	// Filter out invalid street entries (empty, whitespace-only, or placeholder like "*")
	for (const city of Object.keys(streetsByCity)) {
		streetsByCity[city] = streetsByCity[city].filter(
			(street) => street && street.trim() && street.trim() !== '*'
		);
	}

	// Extract cookies
	const cookies = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');

	// Resolve schedules from fact.data (real-time) and preset.data (static)
	const presetData = (validated.preset as { data?: unknown })?.data ?? null;
	const factData = validated.fact.data;
	const factToday = validated.fact.today;
	const scheduleData = resolveSchedules(presetData, factData, factToday);

	return {
		region,
		baseUrl,
		csrf,
		cookies,
		updateFact: validated.fact.update,
		cities: Object.keys(streetsByCity),
		streetsByCity,
		scheduleData,
		extractedAt: new Date().toISOString(),
	};
}

// -----------------------------------------------------------------------------
// Schedule experiment
// -----------------------------------------------------------------------------

/**
 * Logs this run's schedules and returns messages about the tracked groups' changes.
 * Never fails the run: the experiment must not cost a refresh.
 */
function recordSchedules(extracted: Partial<Record<DtekRegion, DtekCachedRegion>>): string[] {
	try {
		const now = new Date();
		for (const data of Object.values(extracted)) {
			if (data) appendFileSync(SCHEDULE_LOG_FILE, logLine(data, now) + '\n');
		}
		const tracked = parseTrackedGroups(process.env.TRACK_GROUPS, isDtekRegion);
		if (tracked.length === 0) return [];
		let state: TrackState = {};
		try {
			state = JSON.parse(readFileSync(SCHEDULE_STATE_FILE, 'utf8'));
		} catch {
			// first run, or a broken file: start over
		}
		const result = trackSchedules(state, tracked, extracted, now);
		writeFileSync(SCHEDULE_STATE_FILE, JSON.stringify(result.state));
		for (const m of result.messages) console.log(m);
		return result.messages;
	} catch (error) {
		console.error(`Schedule tracking failed: ${errorSummary(error)}`);
		return [];
	}
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------

async function main(): Promise<void> {
	// Parse CLI args
	const args = process.argv.slice(2);
	const headed = args.includes('--headed');
	const dryRun = args.includes('--dry-run');
	const regionArg = args.find((a) => a.startsWith('--region='))?.split('=')[1];
	const regionsToProcess: DtekRegion[] =
		regionArg && isDtekRegion(regionArg) ? [regionArg] : [...DTEK_REGIONS];

	// Validate environment
	const redisUrl = dryRun
		? null
		: z
				.string()
				.min(1, 'REDIS_URL is required')
				.refine((url) => url.startsWith('redis://') || url.startsWith('rediss://'))
				.parse(process.env.REDIS_URL);

	const runDir = `${RUNS_DIR}/${new Date().toISOString().replace(/[:.]/g, '-')}`;
	mkdirSync(runDir, { recursive: true });
	rmSync(LAST_RUN_FILE, { force: true });
	pruneRuns(RUNS_TO_KEEP);

	console.log(`DTEK Data Refresh (${headed ? 'headed' : 'headless'}), artifacts in ${runDir}`);
	for (const region of regionsToProcess) console.log(`  ${regionLabel(region)}`);

	const redis = redisUrl ? new Redis(redisUrl) : null;
	if (!redis) console.log('Dry run: nothing is written to Redis');
	let browser = await chromium.launch(launchOptions(!headed));
	// A browser that died (crash, OOM) would fail every attempt left in the run
	const liveBrowser = async (): Promise<Browser> => {
		if (!browser.isConnected()) {
			console.log('Browser is gone, launching a new one');
			browser = await chromium.launch(launchOptions(!headed));
		}
		return browser;
	};

	try {
		// One region after another, each in its own fresh context with its own retries:
		// a failing region does not stop the others, and the homelab PC runs one
		// browser window at a time.
		const extracted: Record<string, DtekCachedRegion> = {};
		const summary: RunSummary = {
			runDir,
			succeeded: [],
			failed: [],
			maintenance: [],
			scheduleChanges: [],
		};
		for (const [i, region] of regionsToProcess.entries()) {
			if (i > 0) {
				const [min, max] = REGION_GAP_MS;
				await sleep(min + Math.random() * (max - min));
			}
			const log = (message: string) => console.log(`${regionLabel(region)} ${message}`);
			let attempt = 0;
			let lastFailure: AttemptFailure | undefined;
			try {
				const data = await withRetry(
					async () =>
						extractRegion(await liveBrowser(), region, runDir, ++attempt, (f) => (lastFailure = f)),
					RETRY_ATTEMPTS,
					RETRY_DELAYS,
					sleep,
					log
				);
				await redis?.set(dtekDataKey(region), encodeRegionData(data), 'EX', DTEK_CACHE_TTL);
				log(`OK: ${data.cities.length} cities, updated ${data.updateFact}`);
				extracted[region] = data;
				summary.succeeded.push(region);
			} catch (error) {
				if (error instanceof ScheduleUnavailableError && lastFailure) {
					// Keep serving the last good data: without this it would expire
					// DTEK_CACHE_TTL after the last successful run
					const kept = await redis
						?.expire(dtekDataKey(region), DTEK_CACHE_TTL)
						.catch((e: unknown) => (log(`TTL extension failed: ${errorSummary(e)}`), 0));
					log(
						`WARNING: ${lastFailure.reason}, ${!redis ? 'dry run' : kept ? 'keeping the previous data' : 'no previous data in Redis'}`
					);
					summary.maintenance.push({
						region,
						kind: error.kind,
						url: shutdownsUrl(region),
						reason: lastFailure.reason,
						screenshot: lastFailure.screenshot,
					});
					continue;
				}
				// A failure outside an attempt (e.g. the Redis write) has no artifacts
				const failure = lastFailure ?? {
					reason: errorSummary(error),
					error: errorSummary(error),
					blocked: false,
				};
				summary.failed.push({ region, url: shutdownsUrl(region), ...failure });
			}
		}

		summary.scheduleChanges = recordSchedules(extracted);

		const summaryJson = JSON.stringify(summary, null, 2);
		writeFileSync(`${runDir}/summary.json`, summaryJson);
		writeFileSync(LAST_RUN_FILE, summaryJson);

		// Save extracted data to JSON file for debugging/artifacts
		const dataFile = `${runDir}/extracted-data.json`;
		writeFileSync(
			dataFile,
			JSON.stringify({ extractedAt: new Date().toISOString(), regions: extracted }, null, 2)
		);

		console.log(`Saved extracted data to ${dataFile}`);
		console.log(`Succeeded: ${summary.succeeded.join(', ') || 'none'}`);
		for (const m of summary.maintenance) {
			console.log(
				`No schedules on DTEK (warning, previous data kept): ${regionLabel(m.region)} ${m.reason}`
			);
		}
		if (summary.failed.length > 0) {
			console.log('Failed:');
			for (const f of summary.failed) console.log(`  ${regionLabel(f.region)} ${f.error}`);
			process.exitCode = summary.failed.some((f) => f.blocked) ? EXIT_BLOCKED : 1;
		} else {
			console.log('Done');
		}
	} finally {
		// Failed attempts' videos were saved next to their screenshots, the rest deleted
		rmSync(`${runDir}/videos`, { recursive: true, force: true });
		await browser.close();
		await redis?.quit();
	}
}

// The homelab loop's `timeout` sends SIGTERM. Playwright only closes the browser on it,
// so without this the script would go on for minutes without one, overlap the next run
// and overwrite its summary.
process.on('SIGTERM', () => {
	console.error('Stopped by SIGTERM');
	process.exit(143);
});

main().catch((error) => {
	console.error(`FATAL: ${error}`);
	process.exit(1);
});
