import { json } from '@sveltejs/kit';
import { getCronSecretVerifier } from '#lib/server/activities';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { importWeeklyRidesFeed } from '#lib/server/weeklyrides-imports';
import { importBtwPhxCalendar } from '#lib/server/btwphx-imports';
import { importMeetupRoadCyclingTopic } from '#lib/server/meetup-topic-imports';
import {
	reconcileImportedRideTaxonomy,
	refreshRideDirectoryMaterializedView
} from '#lib/server/ride-imports';

async function enforceCronSecret(request) {
	const providedSecret =
		request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
		request.headers.get('x-cron-secret') ||
		request.headers.get('x-vercel-secret');

	const verified = await getCronSecretVerifier('rides_import_weeklyrides', providedSecret || '');
	if (!verified) {
		return json({ error: 'Unauthorized cron request' }, { status: 401 });
	}

	return null;
}

function parseBoolean(value, fallback = false) {
	const normalized = String(value || '')
		.trim()
		.toLowerCase();
	if (!normalized) return fallback;
	if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
	if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
	return fallback;
}

/**
 * @param {unknown} value
 * @param {number | null} [fallback]
 * @returns {number | null}
 */
function parseInteger(value, fallback = null) {
	const parsed = Number.parseInt(String(value ?? '').trim(), 10);
	if (!Number.isFinite(parsed)) return fallback;
	return parsed;
}

function parseSources(query) {
	const raw = query.get('source') ?? query.get('sources') ?? 'all';
	const aliases = new Map([
		['weeklyrides', 'weeklyrides'],
		['btwphx', 'btwphx'],
		['meetup', 'meetup-road-cycling'],
		['meetup-road-cycling', 'meetup-road-cycling'],
		['meetup_road_cycling', 'meetup-road-cycling']
	]);
	const requested = raw
		.split(',')
		.map((value) => aliases.get(value.trim().toLowerCase()) || null)
		.filter(Boolean);
	if (!requested.length || raw.trim().toLowerCase().includes('all')) {
		return ['weeklyrides', 'btwphx', 'meetup-road-cycling'];
	}
	return Array.from(new Set(requested));
}

function parseMaintenanceMode(query) {
	const raw = String(query.get('maintenance') ?? '')
		.trim()
		.toLowerCase();
	if (!raw) return null;
	if (['taxonomy', 'images', 'geocoding'].includes(raw)) return raw;
	return 'invalid';
}

async function handleCron(event) {
	const unauthorized = await enforceCronSecret(event.request);
	if (unauthorized) return unauthorized;

	const supabase = createServiceSupabaseClient();
	if (!supabase) return json({ error: 'Ride import is not configured.' }, { status: 500 });

	const query = event.url.searchParams;
	const dryRun = parseBoolean(query.get('dry_run') ?? query.get('dryRun'), false);
	const onlyNew = parseBoolean(query.get('only_new') ?? query.get('onlyNew'), true);
	const publish = parseBoolean(query.get('publish'), true);
	const skipImageUpload = parseBoolean(
		query.get('skip_image_upload') ?? query.get('skipImageUpload'),
		false
	);
	const skipGeocoding = parseBoolean(
		query.get('skip_geocoding') ?? query.get('skipGeocoding'),
		false
	);
	const allowMissingGeocode = parseBoolean(
		query.get('allow_missing_geocode') ?? query.get('allowMissingGeocode'),
		false
	);
	const reconcileMissingImages = parseBoolean(
		query.get('reconcile_missing_images') ?? query.get('reconcileMissingImages'),
		true
	);
	const maintenance = parseMaintenanceMode(query);
	if (maintenance === 'invalid') {
		return json(
			{
				error: 'Invalid maintenance mode. Expected taxonomy, images, or geocoding.',
				meta: { requestedMaintenance: query.get('maintenance') }
			},
			{ status: 400 }
		);
	}
	const reconcileTaxonomy = parseBoolean(
		query.get('reconcile_taxonomy') ?? query.get('reconcileTaxonomy'),
		maintenance === 'taxonomy'
	);
	const taxonomyBatchSize = parseInteger(
		query.get('taxonomy_batch_size') ?? query.get('taxonomyBatchSize'),
		100
	);
	const taxonomyMaxBatches = parseInteger(
		query.get('taxonomy_max_batches') ?? query.get('taxonomyMaxBatches'),
		5
	);
	const taxonomyCursorId =
		String(query.get('taxonomy_cursor') ?? query.get('taxonomyCursor') ?? '').trim() || null;
	const taxonomyDbOnly = parseBoolean(
		query.get('taxonomy_db_only') ?? query.get('taxonomyDbOnly'),
		false
	);
	const meetupGroupLimit = parseInteger(
		query.get('meetup_group_limit') ?? query.get('meetupGroupLimit')
	);
	const sources = parseSources(query);
	if (!sources.length) {
		return json(
			{
				error: 'No valid import sources requested.',
				meta: { requestedSource: query.get('source') ?? query.get('sources') ?? null }
			},
			{ status: 400 }
		);
	}

	try {
		const result = {};
		const errors = [];

		if (sources.includes('weeklyrides')) {
			try {
				result.weeklyrides = await importWeeklyRidesFeed(supabase, {
					dryRun,
					onlyNew: maintenance ? false : onlyNew,
					publish,
					requireGeocoding: allowMissingGeocode ? false : undefined,
					skipGeocoding,
					skipImageUpload,
					reconcileMissingImages,
					reconcileTaxonomy,
					maintenance,
					taxonomyCursorId,
					taxonomyDbOnly,
					taxonomyMaxBatches,
					limit: maintenance === 'taxonomy' ? taxonomyBatchSize : null
				});
			} catch (error) {
				errors.push({
					source: 'weeklyrides',
					error: error?.message || 'Unable to import WeeklyRides feed.'
				});
			}
		}

		if (sources.includes('btwphx')) {
			try {
				result.btwphx = await importBtwPhxCalendar(supabase, {
					dryRun,
					onlyNew: maintenance ? false : onlyNew,
					publish,
					requireGeocoding: allowMissingGeocode ? false : undefined,
					skipGeocoding,
					skipImageUpload,
					reconcileMissingImages,
					reconcileTaxonomy,
					maintenance,
					taxonomyCursorId,
					taxonomyDbOnly,
					taxonomyMaxBatches,
					limit: maintenance === 'taxonomy' ? taxonomyBatchSize : null
				});
			} catch (error) {
				errors.push({
					source: 'btwphx',
					error: error?.message || 'Unable to import BTWPHX events.'
				});
			}
		}

		if (sources.includes('meetup-road-cycling')) {
			try {
				result.meetupRoadCycling = await importMeetupRoadCyclingTopic(supabase, {
					dryRun,
					onlyNew: maintenance ? false : onlyNew,
					publish,
					requireGeocoding: allowMissingGeocode ? false : undefined,
					skipGeocoding,
					skipImageUpload,
					reconcileMissingImages,
					reconcileTaxonomy,
					maintenance,
					taxonomyCursorId,
					taxonomyDbOnly,
					taxonomyMaxBatches,
					limit: maintenance === 'taxonomy' ? taxonomyBatchSize : null,
					groupLimit: meetupGroupLimit
				});
			} catch (error) {
				errors.push({
					source: 'meetup-road-cycling',
					error: error?.message || 'Unable to import Meetup Road Cycling events.'
				});
			}
		}

		if (reconcileTaxonomy && maintenance !== 'taxonomy') {
			try {
				const taxonomyScope = sources.length === 1 ? sources[0] : 'all';
				result.taxonomyReconciliation = await reconcileImportedRideTaxonomy(supabase, {
					source: taxonomyScope,
					batchSize: taxonomyBatchSize || 100,
					maxBatches: taxonomyMaxBatches || 5,
					cursorId: taxonomyCursorId,
					dryRun,
					refreshMv: false
				});
			} catch (error) {
				errors.push({
					source: 'taxonomy-reconciliation',
					error: error?.message || 'Unable to reconcile imported ride taxonomy.'
				});
			}
		}

		let mvRefreshed = false;
		if (!dryRun) {
			const mvRes = await refreshRideDirectoryMaterializedView(supabase);
			mvRefreshed = Boolean(mvRes.refreshed);
		}

		if (errors.length) {
			return json(
				{
					error: 'One or more source imports failed.',
					errors,
					data: result,
					meta: {
						dryRun,
						onlyNew,
						publish,
						skipImageUpload,
						skipGeocoding,
						allowMissingGeocode,
						reconcileMissingImages,
						reconcileTaxonomy,
						maintenance,
						mvRefreshed,
						sources
					}
				},
				{ status: 500 }
			);
		}

		return json({
			data: result,
			meta: {
				dryRun,
				onlyNew,
				publish,
				skipImageUpload,
				skipGeocoding,
				allowMissingGeocode,
				reconcileMissingImages,
				reconcileTaxonomy,
				maintenance,
				mvRefreshed,
				sources
			}
		});
	} catch (error) {
		console.error('Unable to import rides feed sources', error);
		return json(
			{
				error: error?.message || 'Unable to import ride sources.'
			},
			{ status: 500 }
		);
	}
}

export const GET = handleCron;
export const POST = handleCron;
