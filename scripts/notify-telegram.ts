#!/usr/bin/env npx tsx

/**
 * DTEK Telegram Notify Script
 *
 * Fetches the current outage of one address and posts to Telegram when it
 * differs from the last posted one (kept in Redis). Runs right after the data
 * refresh, so the DTEK session stored in Redis is fresh.
 *
 * The first run for an address only records the status and posts nothing.
 *
 * Usage:
 *   npx tsx scripts/notify-telegram.ts             # Uses .env file
 *   npx tsx scripts/notify-telegram.ts --dry-run   # Print, don't post or save
 *
 * Environment: REDIS_URL, DTEK_REGION, DTEK_CITY, DTEK_STREET, DTEK_BUILDING,
 * TG_BOT_TOKEN, TG_CHAT_ID (the last two are not needed for --dry-run).
 *
 * The address is never logged: this runs in a public repository.
 */

import 'dotenv/config';
import { z } from 'zod';
import { REGION_CODES, type RegionCode } from '../src/lib/constants/regions.js';
import { getRedis, getDtekRegionData } from '../src/lib/server/kv/client.js';
import { CookieJar, fetchBuildingStatuses } from '../src/lib/server/dtek/client.js';
import { transformBuildingStatus } from '../src/lib/server/dtek/transform.js';
import { withRetry, DEFAULT_RETRY_DELAYS } from '../src/lib/utils/retry.js';
import { formatErrorForLog } from '../src/lib/types/index.js';
import type { ActiveOutage } from '../src/lib/types/address.js';
import {
	lastOutageKey,
	encodeLastOutage,
	decodeLastOutage,
	sameOutage,
	outageMessage,
	type NotifyAddress,
} from '../src/lib/server/notify/outage.js';

const TELEGRAM_TIMEOUT_MS = 10_000;

const required = (name: string) => z.string().trim().min(1, `${name} is required`);

function readEnv<T extends string>(names: readonly T[]): Record<T, string> {
	const shape = Object.fromEntries(names.map((n) => [n, required(n)]));
	const result = z.object(shape).safeParse(process.env);
	if (!result.success) {
		throw new Error(result.error.issues.map((i) => i.message).join(', '));
	}
	return result.data as Record<T, string>;
}

function readAddress(): NotifyAddress {
	const env = readEnv(['DTEK_REGION', 'DTEK_CITY', 'DTEK_STREET', 'DTEK_BUILDING'] as const);
	if (!REGION_CODES.includes(env.DTEK_REGION as RegionCode)) {
		throw new Error(`DTEK_REGION must be one of: ${REGION_CODES.join(', ')}`);
	}
	return {
		region: env.DTEK_REGION as RegionCode,
		city: env.DTEK_CITY,
		street: env.DTEK_STREET,
		building: env.DTEK_BUILDING,
	};
}

async function fetchCurrentOutage(address: NotifyAddress): Promise<ActiveOutage | null> {
	const regionResult = await getDtekRegionData(address.region);
	if (!regionResult.ok) {
		throw new Error(`Cannot read region data: ${formatErrorForLog(regionResult.error)}`);
	}
	const regionData = regionResult.value;

	const statusResult = await withRetry(
		() =>
			fetchBuildingStatuses({
				region: address.region,
				city: address.city,
				street: address.street,
				updateFact: regionData.updateFact,
				csrf: regionData.csrf,
				cookies: CookieJar.fromString(regionData.cookies),
			}),
		{
			delays: DEFAULT_RETRY_DELAYS,
			onRetry: (attempt, _, delay) => console.log(`DTEK retry ${attempt}, waiting ${delay}ms`),
		}
	);
	if (!statusResult.ok) {
		throw new Error(`Cannot fetch building status: ${JSON.stringify(statusResult.error)}`);
	}

	// A missing building must fail rather than read as "no outage"
	const raw = statusResult.value.data[address.building];
	if (!raw) {
		const count = Object.keys(statusResult.value.data).length;
		throw new Error(`DTEK_BUILDING not found among ${count} buildings of the street`);
	}

	return transformBuildingStatus(raw).outage ?? null;
}

async function sendTelegramMessage(token: string, chatId: string, text: string): Promise<void> {
	let response: Response;
	try {
		response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ chat_id: chatId, text }),
			signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
		});
	} catch (cause) {
		// Never rethrow as is: the request URL contains the bot token
		const reason = cause instanceof Error ? cause.name : 'unknown error';
		throw new Error(`Telegram request failed: ${reason}`);
	}
	if (!response.ok) {
		throw new Error(`Telegram returned HTTP ${response.status}: ${await response.text()}`);
	}
}

async function main(): Promise<void> {
	const dryRun = process.argv.slice(2).includes('--dry-run');
	const address = readAddress();
	const telegram = dryRun ? null : readEnv(['TG_BOT_TOKEN', 'TG_CHAT_ID'] as const);

	const redis = getRedis();
	try {
		const current = await fetchCurrentOutage(address);
		const key = lastOutageKey(address);
		const last = decodeLastOutage(await redis.get(key));

		if (last.known && sameOutage(last.outage, current)) {
			console.log('No change');
			return;
		}

		if (!last.known) {
			console.log(`First run, recording status without posting (outage: ${current !== null})`);
		} else {
			const message = outageMessage(current);
			console.log(`Changed: ${message}`);
			if (telegram) await sendTelegramMessage(telegram.TG_BOT_TOKEN, telegram.TG_CHAT_ID, message);
		}

		if (dryRun) {
			console.log('Dry run: nothing posted or saved');
			return;
		}

		// Saved only after Telegram accepted the message, so a failed send is retried next run
		await redis.set(key, encodeLastOutage(current));
	} finally {
		redis.disconnect();
	}
}

main().catch((error) => {
	console.error(`FATAL: ${error instanceof Error ? error.message : error}`);
	process.exit(1);
});
