import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDtekService, transformBuildingStatus } from '$lib/server';
import { handleServiceError, unwrapRetryError } from '$lib/server/route-utils';
import { validateQuery } from '$lib/server/validate';
import { statusQuerySchema } from '$lib/schemas';
import type { BuildingStatus } from '$lib/types/address';
import type { RegionCode } from '$lib/constants/regions';
import { withRetry, DEFAULT_RETRY_DELAYS } from '$lib/utils/retry';

export const GET: RequestHandler = async ({ url }) => {
	const validation = validateQuery(url, statusQuerySchema);
	if (!validation.ok) return validation.error.response;

	const { region, city, street, building } = validation.value;

	const start = Date.now();
	console.log(`[API] GET /api/status region=${region} city=${city} street=${street}`);

	const service = getDtekService(region as RegionCode);

	const result = await withRetry(() => service.getStatus(city, street), {
		delays: DEFAULT_RETRY_DELAYS,
		onRetry: (attempt, _, delay) => {
			console.log(`[API] /api/status retry ${attempt}, waiting ${delay}ms`);
		},
	});

	const fetchedAt = Date.now();
	console.log(`[API] GET /api/status completed in ${fetchedAt - start}ms`);

	if (!result.ok) {
		return handleServiceError(
			`[API] GET /api/status?region=${region}&city=${city}&street=${street} failed:`,
			unwrapRetryError(result.error)
		);
	}

	const response = result.value;

	// Validate response structure
	if (!response || !response.data || typeof response.data !== 'object') {
		console.error('[API] Invalid response structure from dtekService:', response);
		return json(
			{ error: 'PARSE_ERROR', message: 'Сервер ДТЕК повернув некоректні дані' },
			{ status: 502 }
		);
	}

	// With ?building= only that building is returned. An unknown building is a 404,
	// so a caller never mistakes it for "no outage".
	if (building !== undefined && !Object.hasOwn(response.data, building)) {
		return json(
			{ error: 'BUILDING_NOT_FOUND', message: 'Будинок не знайдено на цій вулиці' },
			{ status: 404, headers: { 'Cache-Control': 'private, no-store, must-revalidate' } }
		);
	}
	const rawBuildings =
		building !== undefined
			? ([[building, response.data[building]]] as const)
			: Object.entries(response.data);

	// Transform buildings and collect groups
	const buildings: Record<string, BuildingStatus> = {};
	const groupIds = new Set<string>();

	for (const [num, raw] of rawBuildings) {
		const status = transformBuildingStatus(raw);
		buildings[num] = status;
		if (status.group) groupIds.add(status.group);
	}

	// Fetch schedules for referenced groups
	const schedulesResult = await service.getSchedules([...groupIds]);
	const schedules = schedulesResult.ok ? schedulesResult.value.schedules : {};
	const tomorrowUpdated = schedulesResult.ok ? schedulesResult.value.tomorrowUpdated : undefined;

	// Return all buildings with transformed status and schedules
	return json(
		{
			city,
			street,
			buildings,
			schedules,
			tomorrowUpdated,
			fetchedAt,
		},
		{
			headers: {
				'Cache-Control': 'private, no-store, must-revalidate',
			},
		}
	);
};
