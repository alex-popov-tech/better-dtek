/**
 * GET /api/a/<code> - one shared address as structured JSON: the API side of the
 * /a/<code> page. The code is the address itself (see share-link.ts).
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDtekService, transformBuildingStatus } from '$lib/server';
import { handleServiceError, unwrapRetryError } from '$lib/server/route-utils';
import { buildAddressReport } from '$lib/server/address-report';
import { decodeAddressCode } from '$lib/utils/share-link';
import { withRetry, DEFAULT_RETRY_DELAYS } from '$lib/utils/retry';

const NO_STORE = { 'Cache-Control': 'private, no-store, must-revalidate' };

export const GET: RequestHandler = async ({ params }) => {
	const address = decodeAddressCode(params.code);
	if (!address) {
		return json(
			{ error: 'INVALID_CODE', message: 'Посилання на адресу некоректне' },
			{ status: 404, headers: NO_STORE }
		);
	}

	const { region, city, street, building } = address;
	const service = getDtekService(region);

	const result = await withRetry(() => service.getStatus(city, street), {
		delays: DEFAULT_RETRY_DELAYS,
		onRetry: (attempt, _, delay) => {
			console.log(`[API] /api/a retry ${attempt}, waiting ${delay}ms`);
		},
	});
	const fetchedAt = Date.now();

	if (!result.ok) {
		return handleServiceError(
			`[API] GET /api/a region=${region} city=${city} street=${street} failed:`,
			unwrapRetryError(result.error)
		);
	}

	const data = result.value?.data;
	if (!data || typeof data !== 'object') {
		console.error('[API] /api/a: invalid response structure from dtekService:', result.value);
		return json(
			{ error: 'PARSE_ERROR', message: 'Сервер ДТЕК повернув некоректні дані' },
			{ status: 502 }
		);
	}
	// A building missing from the street is a 404, so it is never read as "no outage"
	if (!Object.hasOwn(data, building)) {
		return json(
			{ error: 'BUILDING_NOT_FOUND', message: 'Будинок не знайдено на цій вулиці' },
			{ status: 404, headers: NO_STORE }
		);
	}

	const status = transformBuildingStatus(data[building]);
	// Without schedules the live status still stands: the days come back null
	const schedulesResult = status.group ? await service.getSchedules([status.group]) : null;

	return json(
		buildAddressReport({
			address,
			status,
			schedules: schedulesResult?.ok ? schedulesResult.value : null,
			now: Date.now(),
			fetchedAt,
		}),
		{ headers: NO_STORE }
	);
};
