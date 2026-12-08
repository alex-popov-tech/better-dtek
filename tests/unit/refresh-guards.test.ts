/**
 * Unit tests for the refresh script's anti-detection and anti-hammering helpers
 */

import { describe, it, expect, vi } from 'vitest';
import {
	userAgentFor,
	detectImpervaBlock,
	ImpervaBlockError,
	withRetry,
} from '../../scripts/refresh-guards';

describe('userAgentFor()', () => {
	it('matches the OS the browser really runs on, so UA and navigator.platform agree', () => {
		expect(userAgentFor('linux', '143.0.7499.4')).toBe(
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'
		);
		expect(userAgentFor('darwin', '143.0.7499.4')).toBe(
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'
		);
	});

	it('never says Headless', () => {
		expect(userAgentFor('linux', '143.0.7499.4')).not.toMatch(/headless/i);
	});
});

describe('detectImpervaBlock()', () => {
	it('treats a 403 document as a block', () => {
		expect(detectImpervaBlock(403)).toBe('Imperva block (HTTP 403 on the shutdowns page)');
	});

	it('does not treat the normal page or the 200 JS challenge as a block', () => {
		expect(detectImpervaBlock(200)).toBeNull();
	});
});

describe('withRetry()', () => {
	const noSleep = vi.fn(async () => {});

	it('retries ordinary failures up to the attempt limit', async () => {
		const fn = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce('ok');
		await expect(withRetry(fn, 3, [1], noSleep)).resolves.toBe('ok');
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it('stops at once on an Imperva block instead of hammering DTEK', async () => {
		const fn = vi.fn().mockRejectedValue(new ImpervaBlockError('Imperva block (HTTP 403)'));
		await expect(withRetry(fn, 10, [1], noSleep)).rejects.toBeInstanceOf(ImpervaBlockError);
		expect(fn).toHaveBeenCalledTimes(1);
	});
});
