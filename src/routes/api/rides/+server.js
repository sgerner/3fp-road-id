import { json } from '@sveltejs/kit';
import {
	ensureUniqueActivitySlug,
	getActivityClient,
	getActivityServiceClient,
	isValidExternalEventUrlInput
} from '#lib/server/activities';
import { queryPublishedUpcomingRides } from '#lib/server/rideDirectory';
import {
	authorizeRideHostGroup,
	buildRideActivityEventFields,
	finalizeRideMutation,
	parseRideRequestJson,
	prepareRideMutationPayload,
	rideErrorResponse,
	writeRideDetails
} from '#lib/server/rideMutations';

const RIDE_LIST_CACHE_TTL_MS = 30_000;
const RIDE_LIST_CACHE_MAX_ENTRIES = 32;
const RIDE_LIST_CACHE_CONTROL = 'public, max-age=30, stale-while-revalidate=60';
const rideListCache = new Map();

function buildRideListCacheKey(searchParams) {
	const entries = Array.from(searchParams.entries()).sort(([aKey, aVal], [bKey, bVal]) =>
		aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)
	);
	return new URLSearchParams(entries).toString();
}

function getCachedRideList(cacheKey) {
	const entry = rideListCache.get(cacheKey);
	if (!entry) return null;
	if (Date.now() < entry.expiresAt) return entry.promise;
	rideListCache.delete(cacheKey);
	return null;
}

function setCachedRideList(cacheKey, promise) {
	if (rideListCache.size >= RIDE_LIST_CACHE_MAX_ENTRIES) {
		rideListCache.clear();
	}
	rideListCache.set(cacheKey, {
		expiresAt: Date.now() + RIDE_LIST_CACHE_TTL_MS,
		promise
	});
}

/**
 * @param {any} param0
 */
export async function GET({ url, cookies }) {
	const cacheKey = buildRideListCacheKey(url.searchParams);
	let pending = getCachedRideList(cacheKey);

	if (!pending) {
		pending = (async () => {
			const serviceSupabase = getActivityServiceClient();
			const supabase = serviceSupabase ?? (await getActivityClient(cookies)).supabase;
			return queryPublishedUpcomingRides(supabase, url.searchParams, {
				useMaterializedView: true
			});
		})();
		setCachedRideList(cacheKey, pending);
		pending.catch(() => {
			const current = rideListCache.get(cacheKey);
			if (current?.promise === pending) {
				rideListCache.delete(cacheKey);
			}
		});
	}

	try {
		const result = await pending;
		return json(result, {
			headers: { 'cache-control': RIDE_LIST_CACHE_CONTROL }
		});
	} catch (error) {
		console.error('Unable to load rides', error);
		return rideErrorResponse(error?.message || 'Unable to load rides.', 500);
	}
}

/**
 * @param {any} event
 */
export async function POST(event) {
	const { request, cookies } = event;
	const { supabase, user } = await getActivityClient(cookies);
	if (!user?.id) {
		return rideErrorResponse('Authentication required.', 401);
	}
	const writeSupabase = getActivityServiceClient();
	if (!writeSupabase) {
		return rideErrorResponse('Ride creation is not configured.', 500);
	}

	const rawPayload = await parseRideRequestJson(request);
	if (!rawPayload) return rideErrorResponse('Invalid request body.');
	if (!isValidExternalEventUrlInput(rawPayload.externalEventUrl ?? rawPayload.external_event_url)) {
		return rideErrorResponse('External registration link must be a valid http:// or https:// URL.');
	}

	const prepared = await prepareRideMutationPayload({
		event,
		userId: user.id,
		rawPayload,
		serviceSupabase: writeSupabase
	});
	if (!prepared.ok) return prepared.response;
	const { payload } = prepared;

	if (!payload.activity.title) return rideErrorResponse('Ride title is required.');
	if (!payload.activity.starts_at || !payload.activity.ends_at) {
		return rideErrorResponse('Ride start and end time are required.');
	}
	if (!payload.activity.start_location_name) {
		return rideErrorResponse('Start location is required.');
	}

	const hostGroupAuth = await authorizeRideHostGroup(supabase, payload.activity.host_group_id, {
		mode: 'create'
	});
	if (!hostGroupAuth.ok) return hostGroupAuth.response;

	const nowIso = new Date().toISOString();
	const slug = await ensureUniqueActivitySlug(
		writeSupabase,
		payload.activity.slug || payload.activity.title
	);

	const activityInsert = buildRideActivityEventFields({
		mode: 'create',
		activity: payload.activity,
		userId: user.id,
		slug,
		nowIso
	});

	const { data: activity, error: activityError } = await writeSupabase
		.from('activity_events')
		.insert(activityInsert)
		.select('*')
		.single();
	if (activityError) {
		console.error('Unable to create ride', activityError);
		return rideErrorResponse(activityError.message, 400);
	}

	const { error: rideError } = await writeRideDetails({
		writeClient: writeSupabase,
		mode: 'create',
		activityEventId: activity.id,
		rideFields: payload.ride,
		nowIso
	});
	if (rideError) {
		console.error('Unable to create ride details', rideError);
		return rideErrorResponse(rideError.message, 400);
	}

	rideListCache.clear();
	if (typeof writeSupabase.rpc === 'function') {
		void Promise.resolve(writeSupabase.rpc('refresh_ride_directory_upcoming_mv')).catch(() => {});
	}
	return finalizeRideMutation({
		mode: 'create',
		order: 'create',
		writeClient: writeSupabase,
		supabase,
		serviceSupabase: writeSupabase,
		user,
		activityEventId: activity.id,
		slug,
		nowIso,
		prepared,
		scheduleActivity: activityInsert,
		includeSponsorshipWarning: true,
		allowCancelPending: false,
		status: 201,
		fetchImpl: event.fetch
	});
}
