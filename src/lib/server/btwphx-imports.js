import { isExternalRegistrationUrl, normalizeExternalRideUrl } from '#lib/rides/externalLinks.js';
import {
	DEFAULT_CREATED_BY_USER_ID,
	classifyRideBikeCategoryOptionIds,
	fetchExistingRideEventsBySourceId,
	importRideSeedData,
	reconcileImportedRideTaxonomy
} from './ride-imports.js';
import { isNonCyclingRideEvent } from './rideReadProjection.js';
import { fetchPublicHttp, readResponseBuffer } from './security.js';
import { inferGeocodeCountryCodeFromLocation } from './weeklyrides-imports.js';

const BTWPHX_PROJECT_ID = 'proj_W0ZyzxfO5LSngvzL903Xy';
const BTWPHX_USER_ID = 'user_nzH4OBAFtFGvSeB5rBCCW';
const BTWPHX_REFERRER = 'https://www.btwphx.com/';
const BTWPHX_ORIGIN =
	'https://www-btwphx-com.filesusr.com/html/016e89_91ab43d54ab2e399e745bd0b06c37753.html';
const BTWPHX_PLATFORM = 'web';
const BTWPHX_APP = 'calendar';
const BTWPHX_DATA_URL = `https://inffuse.eventscalendar.co/api/v0.1/projects/${BTWPHX_PROJECT_ID}/data/public/events?user=${BTWPHX_USER_ID}&app=${BTWPHX_APP}`;
const BTWPHX_LEGACY_DATA_URL = `https://inffuse.eventscalendar.co/js/v0.1/calendar/data?id=${BTWPHX_PROJECT_ID}&_referrer=${BTWPHX_REFERRER}&platform=${BTWPHX_PLATFORM}`;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function hasCoordinates(row) {
	if (row?.start_latitude === null || row?.start_latitude === undefined) return false;
	if (row?.start_longitude === null || row?.start_longitude === undefined) return false;
	const latitude = Number(row?.start_latitude);
	const longitude = Number(row?.start_longitude);
	return (
		Number.isFinite(latitude) && Number.isFinite(longitude) && !(latitude === 0 && longitude === 0)
	);
}

function uniq(values) {
	return Array.from(new Set(values.filter((value) => value !== null && value !== undefined)));
}

function normalizeLinkUrl(url) {
	const raw = safeTrim(url);
	if (!raw) return '';
	if (/^https?:\/\//i.test(raw)) return raw;
	if (raw.startsWith('//')) return `https:${raw}`;
	if (/^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(raw)) return `https://${raw}`;
	return raw;
}

function toArray(value) {
	return Array.isArray(value) ? value : [];
}

function normalizeBtwPhxEvent(rawEvent, { allowNonCycling = false } = {}) {
	const sourceEventId = safeTrim(rawEvent?.id);
	const title = safeTrim(rawEvent?.title);
	if (!sourceEventId || !title) return null;

	const location = safeTrim(rawEvent?.location);
	const description = safeTrim(rawEvent?.description);
	const summary = safeTrim(rawEvent?.summary ?? rawEvent?.subtitle) || null;
	const paceNotes = safeTrim(rawEvent?.paceNotes ?? rawEvent?.pace_notes ?? rawEvent?.pace) || null;

	if (
		!allowNonCycling &&
		isNonCyclingRideEvent({
			title,
			summary,
			description,
			paceNotes
		})
	) {
		return null;
	}

	const linkItems = uniq(
		toArray(rawEvent?.links)
			.map((link) => {
				const candidateUrl = normalizeLinkUrl(link?.url);
				const url = normalizeExternalRideUrl(candidateUrl);
				if (!url) return null;
				return {
					url,
					text: safeTrim(link?.text)
				};
			})
			.filter(Boolean)
			.map((link) => JSON.stringify(link))
	).map((value) => JSON.parse(value));

	const imageUrl =
		safeTrim(rawEvent?.image?.url) ||
		safeTrim(rawEvent?.image?.sizes?.['800']) ||
		safeTrim(rawEvent?.image?.source);

	const timezone = safeTrim(rawEvent?.timezone) || 'America/Phoenix';
	const geocodeCountryCodes = inferGeocodeCountryCodeFromLocation(location) || 'us';
	const primaryHttpLink = linkItems[0] || null;
	const registrationLink = linkItems.find((item) => isExternalRegistrationUrl(item.url)) || null;
	const externalEventUrl = registrationLink?.url || null;
	const nonRegistrationLink =
		linkItems.find(
			(item) =>
				!isExternalRegistrationUrl(item.url) &&
				item.url.toLowerCase() !== safeTrim(externalEventUrl).toLowerCase()
		) || null;
	const externalGroupUrl = nonRegistrationLink?.url || null;
	const externalOrganizerName =
		primaryHttpLink?.text || (externalEventUrl || externalGroupUrl ? 'Bike To Work PHX' : null);
	const venueName =
		safeTrim(rawEvent?.venue) ||
		location
			.split(',')
			.map((segment) => safeTrim(segment))
			.find(Boolean) ||
		'';

	const rawCategories =
		rawEvent?.categories && typeof rawEvent.categories === 'object'
			? { ...rawEvent.categories }
			: {};
	const existingBikeCategoryIds = Array.isArray(rawCategories.cat_L7VpwwziHgCs0DV1r7T6p)
		? rawCategories.cat_L7VpwwziHgCs0DV1r7T6p
		: [];
	if (!existingBikeCategoryIds.length) {
		const classifiedBikes = classifyRideBikeCategoryOptionIds(
			{
				title,
				summary,
				description,
				paceNotes,
				externalOrganizerName
			},
			{ defaultToRoad: false }
		);
		if (classifiedBikes.length) {
			rawCategories.cat_L7VpwwziHgCs0DV1r7T6p = classifiedBikes;
		}
	}

	return {
		id: sourceEventId,
		title,
		summary,
		description,
		paceNotes,
		location,
		venueName,
		externalEventUrl,
		externalGroupUrl,
		externalOrganizerName,
		timezone,
		start: rawEvent?.start,
		end: rawEvent?.end,
		startDate: safeTrim(rawEvent?.startDate),
		endDate: safeTrim(rawEvent?.endDate),
		startHour: rawEvent?.startHour,
		startMinutes: rawEvent?.startMinutes,
		endHour: rawEvent?.endHour,
		endMinutes: rawEvent?.endMinutes,
		repeat: rawEvent?.repeat && typeof rawEvent.repeat === 'object' ? rawEvent.repeat : null,
		categories: rawCategories,
		links: linkItems,
		image: imageUrl ? { url: imageUrl } : null,
		geocodeCountryCodes
	};
}

export function parseBtwPhxCalendarData(payload, { allowNonCycling = false } = {}) {
	const events = Array.isArray(payload?.value) ? payload.value : payload?.project?.data?.events;
	if (!Array.isArray(events)) {
		throw new Error('Invalid BTWPHX calendar response payload.');
	}

	const normalized = events
		.map((event) => normalizeBtwPhxEvent(event, { allowNonCycling }))
		.filter((event) => event !== null);
	return {
		projectId: safeTrim(payload?.project?.id) || BTWPHX_PROJECT_ID,
		events: normalized
	};
}

function isLegacyDataUrl(dataUrl) {
	try {
		return new URL(dataUrl).pathname === '/js/v0.1/calendar/data';
	} catch {
		return false;
	}
}

async function fetchCalendarPayload(
	dataUrl,
	{ referrer, origin, projectId, platform, app },
	fetchHttp = fetchPublicHttp
) {
	const legacyRequest = isLegacyDataUrl(dataUrl);
	const request = {
		method: legacyRequest ? 'POST' : 'GET',
		headers: {
			accept: 'application/json, text/plain, */*',
			...(legacyRequest
				? {
						'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
						origin: 'https://www.btwphx.com'
					}
				: {}),
			referer: referrer
		}
	};
	if (legacyRequest) {
		request.body = new URLSearchParams({
			id: projectId,
			_referrer: referrer,
			platform,
			_origin: origin,
			app
		});
	}

	const response = await fetchHttp(dataUrl, request, {
		timeoutMs: 12_000,
		maxRedirects: 2,
		maxResponseBytes: 8 * 1024 * 1024,
		allowedHosts: ['inffuse.eventscalendar.co']
	});
	if (!response) throw new Error('BTWPHX calendar request was blocked or timed out.');
	if (!response.ok) {
		throw new Error(`BTWPHX calendar request failed: ${response.status} ${response.statusText}`);
	}
	const responseBuffer = await readResponseBuffer(response, 8 * 1024 * 1024);
	if (!responseBuffer) throw new Error('BTWPHX calendar response was too large.');
	return JSON.parse(responseBuffer.toString('utf8'));
}

/**
 * @param {any} supabase
 * @param {{ dataUrl?: string, projectId?: string, referrer?: string, origin?: string, platform?: string, app?: string, fetchHttp?: typeof fetchPublicHttp, createdByUserId?: string, publish?: boolean, dryRun?: boolean, onlyNew?: boolean, slugPrefix?: string, requireGeocoding?: boolean, skipGeocoding?: boolean, skipImageUpload?: boolean, reconcileMissingImages?: boolean, reconcileTaxonomy?: boolean, existingOnly?: boolean, maintenance?: string | null, taxonomyCursorId?: string | null, taxonomyDbOnly?: boolean, taxonomyMaxBatches?: number | null, limit?: number | null }} [options]
 */
export async function importBtwPhxCalendar(
	supabase,
	{
		dataUrl = BTWPHX_DATA_URL,
		projectId = BTWPHX_PROJECT_ID,
		referrer = BTWPHX_REFERRER,
		origin = BTWPHX_ORIGIN,
		platform = BTWPHX_PLATFORM,
		app = BTWPHX_APP,
		fetchHttp = fetchPublicHttp,
		createdByUserId = DEFAULT_CREATED_BY_USER_ID,
		publish = true,
		dryRun = false,
		onlyNew = true,
		slugPrefix = '',
		requireGeocoding = false,
		skipGeocoding = false,
		skipImageUpload = false,
		reconcileMissingImages = false,
		reconcileTaxonomy = false,
		existingOnly = false,
		maintenance = null,
		taxonomyCursorId = null,
		taxonomyDbOnly = false,
		taxonomyMaxBatches = 1,
		limit = null
	} = {}
) {
	const isTaxonomyMaintenance = maintenance === 'taxonomy';
	const effectiveReconcileTaxonomy = Boolean(reconcileTaxonomy || isTaxonomyMaintenance);

	if (isTaxonomyMaintenance && taxonomyDbOnly) {
		const dbTaxonomy = await reconcileImportedRideTaxonomy(supabase, {
			source: 'btwphx',
			batchSize: limit || 100,
			maxBatches: taxonomyMaxBatches || 1,
			cursorId: taxonomyCursorId,
			dryRun,
			refreshMv: true
		});
		return {
			dataUrl,
			projectId,
			feedEventCount: 0,
			candidateEventCount: dbTaxonomy.scannedCount,
			scannedCount: dbTaxonomy.scannedCount,
			batchesProcessed: dbTaxonomy.batchesProcessed,
			hasMore: dbTaxonomy.hasMore,
			nextCursorId: dbTaxonomy.nextCursorId,
			inserted: [],
			skipped: 0,
			skippedExisting: [],
			skippedGeocoding: [],
			skippedInvalid: [],
			skippedEquivalent: [],
			reconciledImages: [],
			reconciledTaxonomy: dbTaxonomy.reconciledTaxonomy,
			unpublishedNonCycling: dbTaxonomy.unpublishedNonCycling,
			skippedClaimed: dbTaxonomy.skippedClaimed,
			coordinatesUpdated: [],
			mvRefreshed: dbTaxonomy.mvRefreshed,
			maintenance
		};
	}

	let requestedDataUrl = dataUrl;
	let payload;
	try {
		payload = await fetchCalendarPayload(
			dataUrl,
			{ referrer, origin, projectId, platform, app },
			fetchHttp
		);
	} catch (error) {
		if (dataUrl !== BTWPHX_DATA_URL) throw error;
		requestedDataUrl = BTWPHX_LEGACY_DATA_URL;
		payload = await fetchCalendarPayload(
			requestedDataUrl,
			{
				referrer,
				origin,
				projectId,
				platform,
				app
			},
			fetchHttp
		);
	}
	const parsedData = parseBtwPhxCalendarData(payload, {
		allowNonCycling: effectiveReconcileTaxonomy
	});

	if (!parsedData.events.length) {
		return {
			dataUrl: requestedDataUrl,
			projectId: parsedData.projectId,
			feedEventCount: 0,
			candidateEventCount: 0,
			inserted: [],
			skipped: 0,
			skippedExisting: [],
			skippedGeocoding: [],
			skippedInvalid: [],
			skippedEquivalent: [],
			reason: 'BTWPHX calendar returned zero events.'
		};
	}

	let candidateEvents = parsedData.events;
	let preSkippedExisting = [];
	if (maintenance === 'images' || maintenance === 'geocoding' || maintenance === 'taxonomy') {
		const existingBySourceId = await fetchExistingRideEventsBySourceId(
			supabase,
			parsedData.events.map((event) => event.id),
			{ includeClaimFields: maintenance === 'taxonomy' }
		);
		candidateEvents = parsedData.events.filter((event) => {
			const existing = existingBySourceId.get(event.id);
			if (!existing) return false;
			if (maintenance === 'images') return !existing.hasImage && Boolean(event.image?.url);
			if (maintenance === 'geocoding') return !hasCoordinates(existing);
			return !existing.host_user_id && !existing.host_group_id;
		});
	} else if (onlyNew && !reconcileMissingImages && !effectiveReconcileTaxonomy) {
		const existingBySourceId = await fetchExistingRideEventsBySourceId(
			supabase,
			parsedData.events.map((event) => event.id)
		);
		preSkippedExisting = parsedData.events
			.map((event) => existingBySourceId.get(event.id))
			.filter(Boolean);
		candidateEvents = parsedData.events.filter((event) => !existingBySourceId.has(event.id));
	}

	const dbTaxonomy = isTaxonomyMaintenance
		? await reconcileImportedRideTaxonomy(supabase, {
				source: 'btwphx',
				batchSize: limit || 100,
				maxBatches: taxonomyMaxBatches || 1,
				cursorId: taxonomyCursorId,
				dryRun,
				refreshMv: true
			})
		: null;

	if (!candidateEvents.length) {
		return {
			dataUrl: requestedDataUrl,
			projectId: parsedData.projectId,
			feedEventCount: parsedData.events.length,
			candidateEventCount: dbTaxonomy?.scannedCount ?? 0,
			...(dbTaxonomy
				? {
						scannedCount: dbTaxonomy.scannedCount,
						batchesProcessed: dbTaxonomy.batchesProcessed,
						hasMore: dbTaxonomy.hasMore,
						nextCursorId: dbTaxonomy.nextCursorId,
						reconciledTaxonomy: dbTaxonomy.reconciledTaxonomy,
						unpublishedNonCycling: dbTaxonomy.unpublishedNonCycling,
						skippedClaimed: dbTaxonomy.skippedClaimed,
						mvRefreshed: dbTaxonomy.mvRefreshed
					}
				: {}),
			inserted: [],
			skipped: 0,
			skippedExisting: preSkippedExisting,
			skippedGeocoding: [],
			skippedInvalid: [],
			skippedEquivalent: [],
			reason:
				maintenance === 'images' || maintenance === 'geocoding' || maintenance === 'taxonomy'
					? `No BTWPHX ${maintenance} maintenance work is pending.`
					: 'No new BTWPHX events to import.',
			maintenance
		};
	}

	const effectiveSkipGeocoding = requireGeocoding ? false : skipGeocoding;
	const skipGeocodeForMaintenance = maintenance === 'images' || maintenance === 'taxonomy';
	const importResult = await importRideSeedData(
		supabase,
		{ events: candidateEvents },
		{
			createdByUserId,
			publish,
			dryRun,
			slugPrefix,
			limit,
			requireGeocoding: skipGeocodeForMaintenance ? false : requireGeocoding,
			skipGeocoding: skipGeocodeForMaintenance ? true : effectiveSkipGeocoding,
			skipImageUpload:
				maintenance === 'images'
					? false
					: maintenance === 'geocoding' || maintenance === 'taxonomy' || skipImageUpload,
			reconcileMissingImages: maintenance === 'images' ? true : reconcileMissingImages,
			reconcileTaxonomy: effectiveReconcileTaxonomy,
			existingOnly: maintenance ? true : existingOnly,
			updateExistingCoordinates: maintenance === 'geocoding'
		}
	);

	const existingFromImport = Array.isArray(importResult.skippedExisting)
		? importResult.skippedExisting
		: [];
	return {
		...importResult,
		...(dbTaxonomy
			? {
					scannedCount: dbTaxonomy.scannedCount,
					batchesProcessed: dbTaxonomy.batchesProcessed,
					hasMore: dbTaxonomy.hasMore,
					nextCursorId: dbTaxonomy.nextCursorId,
					reconciledTaxonomy: [
						...(importResult.reconciledTaxonomy || []),
						...dbTaxonomy.reconciledTaxonomy
					],
					unpublishedNonCycling: [
						...(importResult.unpublishedNonCycling || []),
						...dbTaxonomy.unpublishedNonCycling
					],
					skippedClaimed: [...(importResult.skippedClaimed || []), ...dbTaxonomy.skippedClaimed],
					mvRefreshed: Boolean(importResult.mvRefreshed || dbTaxonomy.mvRefreshed)
				}
			: {}),
		dataUrl: requestedDataUrl,
		projectId: parsedData.projectId,
		feedEventCount: parsedData.events.length,
		candidateEventCount: candidateEvents.length + (dbTaxonomy?.scannedCount ?? 0),
		skippedExisting: [...preSkippedExisting, ...existingFromImport],
		maintenance
	};
}
