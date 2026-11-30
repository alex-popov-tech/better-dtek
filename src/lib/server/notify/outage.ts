/**
 * Outage change detection for Telegram notifications
 *
 * The notify script remembers the last outage it posted for an address in
 * Redis (one string key, no TTL) and posts only when the current one differs.
 *
 * The key prefix is `notify:last:` inside GitHub Actions and
 * `notify-dev:last:` everywhere else, because local runs share the production
 * database and would otherwise swallow a real notification.
 */

import { z } from 'zod';
import type { ActiveOutage } from '$lib/types/address';
import type { RegionCode } from '$lib/constants/regions';

export interface NotifyAddress {
	region: RegionCode;
	city: string;
	street: string;
	building: string;
}

/** What Redis says was posted last: nothing yet, or an outage / no outage */
export type LastOutage = { known: false } | { known: true; outage: ActiveOutage | null };

const storedSchema = z.object({
	outage: z
		.object({
			type: z.enum(['emergency', 'stabilization', 'planned']),
			from: z.string(),
			to: z.string(),
		})
		.nullable(),
});

/** Key prefix for the current environment (read at call time) */
export function lastOutageKeyPrefix(): string {
	return process.env.GITHUB_ACTIONS === 'true' ? 'notify:last:' : 'notify-dev:last:';
}

/** Redis key holding the last posted outage of an address */
export function lastOutageKey(address: NotifyAddress): string {
	const { region, city, street, building } = address;
	return `${lastOutageKeyPrefix()}${region}:${city}:${street}:${building}`;
}

export function encodeLastOutage(outage: ActiveOutage | null): string {
	const stored = outage ? { type: outage.type, from: outage.from, to: outage.to } : null;
	return JSON.stringify({ outage: stored });
}

/** A missing or unreadable value counts as "nothing posted yet" */
export function decodeLastOutage(raw: string | null): LastOutage {
	if (raw === null) return { known: false };
	try {
		const parsed = storedSchema.safeParse(JSON.parse(raw));
		return parsed.success ? { known: true, outage: parsed.data.outage } : { known: false };
	} catch {
		return { known: false };
	}
}

export function sameOutage(a: ActiveOutage | null, b: ActiveOutage | null): boolean {
	if (a === null || b === null) return a === b;
	return a.type === b.type && a.from === b.from && a.to === b.to;
}

/** "19:04 28.11.2026" (DTEK) -> "28.11.2026 19:04" */
function dateFirst(dtekDate: string): string {
	const [time, date] = dtekDate.split(' ');
	return date ? `${date} ${time}` : dtekDate;
}

/** Message text for a new status, same wording as the acapulko bot */
export function outageMessage(outage: ActiveOutage | null): string {
	if (!outage) return '👷✅ ДТЕК: аварійне відключення за адресою відсутнє';
	return `👷⚠️ ДТЕК: зафіксоване аварійне відключення з ${dateFirst(outage.from)} до ${dateFirst(outage.to)}`;
}
