/**
 * Helpers that keep the refresh script looking like one ordinary browser and stop it
 * from hammering DTEK once Imperva blocks it.
 *
 * Shared with the refresh script (run with tsx), so imports here must stay relative.
 */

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
 * The block ("Error 15") is served with 403; the JS challenge a fresh visitor gets
 * first is a 200 the browser solves on its own.
 */
export function detectImpervaBlock(status: number): string | null {
	return status === 403 ? 'Imperva block (HTTP 403 on the shutdowns page)' : null;
}

/**
 * Runs fn up to `attempts` times, waiting delays[i] (the last one repeats) between
 * tries. An ImpervaBlockError ends it at once. Progress goes to `log`.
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
			if (error instanceof ImpervaBlockError || i === attempts) throw error;
			const delay = delays[Math.min(i - 1, delays.length - 1)];
			log(`Waiting ${delay / 1000}s before retry...`);
			await sleep(delay);
		}
	}
	throw lastError ?? new Error('unreachable');
}
