/**
 * Helpers that keep the refresh script looking like one ordinary browser and stop it
 * from hammering DTEK once Imperva blocks it.
 *
 * Shared with the refresh script (run with tsx), so imports here must stay relative.
 */

import { ZodError } from 'zod';

const OS_TOKENS: Partial<Record<NodeJS.Platform, string>> = {
	linux: 'X11; Linux x86_64',
	darwin: 'Macintosh; Intel Mac OS X 10_15_7',
	win32: 'Windows NT 10.0; Win64; x64',
};

/**
 * User agent of a regular desktop Chrome of this version on this OS, in Chrome's own
 * reduced form (minor version zeroed). Headless Chromium otherwise says
 * "HeadlessChrome", and a hard-coded UA for another OS disagrees with
 * navigator.platform: both are classic bot signals.
 */
export function userAgentFor(platform: NodeJS.Platform, chromeVersion: string): string {
	const os = OS_TOKENS[platform] ?? OS_TOKENS.linux;
	const major = chromeVersion.split('.')[0];
	return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Thrown when Imperva blocks the page: retrying would only deepen the block */
export class ImpervaBlockError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ImpervaBlockError';
	}
}

/**
 * Reason when the shutdowns page response is an Imperva block, else null.
 * The block ("Error 15", edet=15) is served with 403. The hCaptcha page ("Additional
 * security check is required", edet=12) comes with 200 but no retry passes it, so it
 * counts as a block too. The JS challenge a fresh visitor gets first (a script from
 * /_Incapsula_Resource, no edet) is a 200 the browser solves on its own.
 */
export function detectImpervaBlock(status: number, html: string): string | null {
	if (status === 403) return 'Imperva block (HTTP 403 on the shutdowns page)';
	if (/_Incapsula_Resource\?[^"']*edet=12\b/.test(html))
		return 'Imperva captcha (security check page)';
	return null;
}

/** Why DTEK itself shows no schedules: its site is down, or emergency outages are on */
export type UnavailableKind = 'maintenance' | 'emergency';

/**
 * Thrown when DTEK's page has no schedule data on purpose (see detectMaintenance and
 * detectEmergency). Not a failure of ours: the region keeps its previous data, and
 * retrying within the run is pointless (either state lasts for hours).
 */
export class ScheduleUnavailableError extends Error {
	constructor(
		readonly kind: UnavailableKind,
		message: string
	) {
		super(message);
		this.name = 'ScheduleUnavailableError';
	}
}

/**
 * Reason when the page is DTEK's maintenance stub, else null. The stub comes with
 * HTTP 200 and replaces the whole page body with a <section class="global-stub">
 * ("Наразі ми проводимо технічні роботи…", seen on DNEM 2026-12-16).
 *
 * Only the stub section counts, never the wording: since 2026-12-19 every region's
 * normal page carries a closable popup ("Ми проводимо технічні роботи, деякі сервіси
 * тимчасово недоступні…") with the schedules still underneath. A page that has the
 * DisconSchedule data is never the stub.
 */
export function detectMaintenance(html: string): string | null {
	if (/DisconSchedule\.(fact|streets)/.test(html)) return null;
	if (/class="global-stub"/.test(html)) return 'DTEK site under maintenance (технічні роботи)';
	return null;
}

/**
 * Reason when DTEK took the schedules down for emergency outages, else null. The page
 * is the normal one, but its popup says "введені екстрені відключення… Графіки
 * відключень при цьому не діють" and DisconSchedule is gone (KEM and KREM, 2026-12-29).
 *
 * Takes the HTML as the server sent it: the page's own JS removes DisconSchedule from
 * the DOM. Only the popup counts, because every page's FAQ mentions emergency outages.
 */
export function detectEmergency(rawHtml: string): string | null {
	if (/DisconSchedule\.(fact|streets)/.test(rawHtml)) return null;
	const popup = rawHtml.match(/class="m-attention__text"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
	const text = popup.replace(/<[^>]+>|&nbsp;/g, ' ').replace(/\s+/g, ' ');
	if (/введен[оі] екстрені відключення/i.test(text))
		return 'екстрені відключення, графіки не діють';
	return null;
}

/**
 * One-line message of an error. Playwright's carry a multi-line call log after the first
 * line; a ZodError's message is pretty-printed JSON, so its issues are listed instead.
 */
export function errorSummary(error: unknown): string {
	if (error instanceof ZodError) {
		const issues = error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
		return `Unexpected page data: ${issues.join('; ')}`;
	}
	const message = error instanceof Error ? error.message : String(error);
	return message.split('\n')[0];
}

/**
 * Browser launch options. Imperva blocks (edet=15) a browser that carries
 * Playwright's automation markers: the --enable-automation switch and Blink's
 * AutomationControlled feature, which also sets navigator.webdriver. Without them the
 * same browser gets the real page (tested 2026-12-11, bundled Chromium and Chrome).
 */
export function launchOptions(headless: boolean) {
	return {
		headless,
		ignoreDefaultArgs: ['--enable-automation'],
		args: ['--disable-blink-features=AutomationControlled'],
	};
}

/**
 * Runs fn up to `attempts` times, waiting delays[i] (the last one repeats) between
 * tries. An ImpervaBlockError or ScheduleUnavailableError ends it at once. Progress goes to `log`.
 */
export async function withRetry<T>(
	fn: () => Promise<T>,
	attempts: number,
	delays: number[],
	sleep: (ms: number) => Promise<void>,
	log: (message: string) => void = (m) => console.log(`  ${m}`)
): Promise<T> {
	let lastError: unknown;
	for (let i = 1; i <= attempts; i++) {
		try {
			return await fn();
		} catch (error) {
			lastError = error;
			log(`Attempt ${i}/${attempts} failed: ${error}`);
			if (
				error instanceof ImpervaBlockError ||
				error instanceof ScheduleUnavailableError ||
				i === attempts
			)
				throw error;
			const delay = delays[Math.min(i - 1, delays.length - 1)];
			log(`Waiting ${delay / 1000}s before retry...`);
			await sleep(delay);
		}
	}
	throw lastError ?? new Error('unreachable');
}
