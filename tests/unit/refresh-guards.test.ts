/**
 * Unit tests for the refresh script's anti-detection and anti-hammering helpers
 */

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
	userAgentFor,
	detectImpervaBlock,
	detectMaintenance,
	detectEmergency,
	errorSummary,
	launchOptions,
	ImpervaBlockError,
	ScheduleUnavailableError,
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
	const interstitial = (edet: number) =>
		`<html><body><iframe id="main-iframe" src="/_Incapsula_Resource?SWUDNSAI=31&amp;xinfo=57&amp;incident_id=1-2&amp;edet=${edet}&amp;cinfo=04"></iframe></body></html>`;

	it('treats a 403 document as a block', () => {
		expect(detectImpervaBlock(403, interstitial(15))).toBe(
			'Imperva block (HTTP 403 on the shutdowns page)'
		);
	});

	it('treats the hCaptcha page as a block too: it is served with 200, and retrying cannot pass it', () => {
		expect(detectImpervaBlock(200, interstitial(12))).toBe('Imperva captcha (security check page)');
	});

	it('does not treat the normal page or the JS challenge as a block', () => {
		expect(detectImpervaBlock(200, '<meta name="csrf-token" content="x">')).toBeNull();
		expect(
			detectImpervaBlock(
				200,
				'<script src="/_Incapsula_Resource?SWJIYLWA=719d34d31c8e3a6e"></script>'
			)
		).toBeNull();
	});
});

describe('detectMaintenance()', () => {
	it('recognises the "технічні роботи" stub DTEK shows instead of the page', () => {
		const stub = `<section class="global-stub">
    <div>
        <img src="data:image/png;base64,iVBOR" alt="">
        <p>Шановні клієнти!<br>
            Наразі ми проводимо технічні роботи для підвищення надійності сайту.<br>
            Наша команда намагатиметься зробити все якнайшвидше.<br>
            Вибачте за незручності.</p>
    </div>
</section>`;
		expect(detectMaintenance(stub)).toBe('DTEK site under maintenance (технічні роботи)');
	});

	it('does not flag the normal page that only shows the "технічні роботи" popup', () => {
		const page = `<div class="modal"><p>Шановні клієнти! Ми проводимо технічні роботи, деякі сервіси тимчасово недоступні.</p></div>
<meta name="csrf-token" content="x"><script>DisconSchedule.streets = []; DisconSchedule.fact = {}</script>`;
		expect(detectMaintenance(page)).toBeNull();
		// the popup wording alone (e.g. the DOM after DTEK's JS dropped the script) is not the stub either
		expect(
			detectMaintenance('<p>Ми проводимо технічні роботи, деякі сервіси тимчасово недоступні.</p>')
		).toBeNull();
	});

	it('does not flag the normal shutdowns page', () => {
		expect(
			detectMaintenance(
				'<meta name="csrf-token" content="x"><script>DisconSchedule.fact = {}</script>'
			)
		).toBeNull();
	});
});

describe('detectEmergency()', () => {
	// Popup markup as served 2026-12-29; the <strong> placement differs per region
	const popup = (text: string) =>
		`<meta name="csrf-token" content="x"><div class="m-attention__body"><div class="m-attention__text">${text}</div></div>`;
	const KEM =
		'<p>За наказом НЕК Укренерго введені <strong>екстрені відключення електроенергії</strong>.\u00a0</p>\n<p>Графіки відключень при цьому не діють.</p>';
	const KREM =
		'<p>За наказом НЕК Укренерго введені<strong> екстрені відключення</strong> <strong>електроенергії</strong>.<br />Графіки відключень при цьому не діють.</p>';

	it('recognises the popup shown while the schedules are taken down', () => {
		expect(detectEmergency(popup(KEM))).toBe('екстрені відключення, графіки не діють');
		expect(detectEmergency(popup(KREM))).toBe('екстрені відключення, графіки не діють');
	});

	it('uses the schedules when the page still has them', () => {
		expect(detectEmergency(`${popup(KEM)}<script>DisconSchedule.fact = {}</script>`)).toBeNull();
	});

	it("ignores the FAQ's mention of emergency outages and other popups", () => {
		const faq = '<div class="accordion__content">НЕК Укренерго: введені екстрені відключення</div>';
		expect(detectEmergency(popup('Ми проводимо технічні роботи') + faq)).toBeNull();
		expect(detectEmergency('')).toBeNull();
	});
});

describe('errorSummary()', () => {
	it('names what is wrong with the page data instead of the "[" a ZodError starts with', () => {
		const { error } = z.object({ fact: z.object({}) }).safeParse({ fact: null });
		expect(errorSummary(error)).toMatch(/^Unexpected page data: fact: .+/);
	});

	it("keeps only the first line of Playwright's errors", () => {
		expect(errorSummary(new Error('page.goto: Timeout\nCall log:\n - x'))).toBe(
			'page.goto: Timeout'
		);
	});
});

describe('launchOptions()', () => {
	it('hides the automation markers that get the browser blocked', () => {
		const options = launchOptions(true);
		expect(options.headless).toBe(true);
		expect(options.ignoreDefaultArgs).toContain('--enable-automation');
		expect(options.args).toContain('--disable-blink-features=AutomationControlled');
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

	it('stops at once on the maintenance stub: it stays for hours, retries only add load', async () => {
		const fn = vi.fn().mockRejectedValue(new ScheduleUnavailableError('maintenance', 'DTEK down'));
		await expect(withRetry(fn, 10, [1], noSleep)).rejects.toBeInstanceOf(ScheduleUnavailableError);
		expect(fn).toHaveBeenCalledTimes(1);
	});
});
