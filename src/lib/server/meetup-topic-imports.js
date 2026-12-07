import { isExternalRegistrationUrl, normalizeExternalRideUrl } from '#lib/rides/externalLinks.js';
import { inferRideCountry } from './proximity.js';
import {
	DEFAULT_CREATED_BY_USER_ID,
	classifyRideBikeCategoryOptionIds,
	fetchExistingRideEventsBySourceId,
	importRideSeedData,
	reconcileImportedRideTaxonomy
} from './ride-imports.js';
import {
	buildRideSeriesKey,
	deriveVenueNameFromAddress,
	isCommercialRideTour,
	isNonCyclingRideEvent,
	isUsOrTerritoryCountryCode,
	isUsRideTimezone,
	sanitizeCoordinatePair,
	sanitizeRideLocationName
} from './rideReadProjection.js';
import { fetchPublicHttp, readResponseBuffer } from './security.js';
import { normalizeCountryCode } from './visitorLocation.js';

const MEETUP_ORIGIN = 'https://www.meetup.com';
const MEETUP_GQL2_URL = `${MEETUP_ORIGIN}/gql2`;
const MEETUP_TOPIC_URLKEY = 'road-cycling';
const MEETUP_GROUPS_PAGE_SIZE = 50;
const MEETUP_WEEKDAY_TO_ISO = new Map([
	['MONDAY', 1],
	['MON', 1],
	['TUESDAY', 2],
	['TUE', 2],
	['TUES', 2],
	['WEDNESDAY', 3],
	['WED', 3],
	['THURSDAY', 4],
	['THU', 4],
	['THUR', 4],
	['THURS', 4],
	['FRIDAY', 5],
	['FRI', 5],
	['SATURDAY', 6],
	['SAT', 6],
	['SUNDAY', 7],
	['SUN', 7]
]);

const GET_TOPIC_GROUPS_QUERY = `
query getAllTopicGroupsByUrlkey($first: Int!, $urlkey: String!, $after: String) {
  topicByUrlkey(urlkey: $urlkey) {
    id
    name
    groups(first: $first, after: $after) {
      edges {
        node {
          id
          name
          city
          state
          country
          urlname
        }
      }
      pageInfo {
        endCursor
        hasNextPage
      }
    }
  }
}`;

const GET_GROUP_ACTIVE_EVENTS_QUERY = `
query getGroupUpcomingEvents($urlname: String!, $first: Int!, $after: String) {
  groupByUrlname(urlname: $urlname) {
    id
    name
    urlname
    city
    state
    country
    timezone
    events(filter: { status: [ACTIVE] }, first: $first, after: $after, sort: ASC) {
      totalCount
      pageInfo {
        endCursor
        hasNextPage
      }
      edges {
        node {
          id
          title
          eventUrl
          description
          dateTime
          endTime
          status
          isOnline
          eventType
          venue {
            id
            name
            lat
            lon
            address
            city
            state
            country
          }
          displayPhoto {
            id
            highResUrl
            baseUrl
          }
          series {
            description
            weeklyRecurrence {
              weeklyDaysOfWeek
              weeklyInterval
            }
          }
        }
      }
    }
  }
}`;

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

function clampPositiveInteger(value, fallback) {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
	return parsed;
}

function sleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function normalizeMeetupUrl(url) {
	const raw = safeTrim(url);
	if (!raw) return '';
	try {
		if (/^https?:\/\//i.test(raw)) return new URL(raw).toString();
		if (raw.startsWith('/')) return new URL(raw, MEETUP_ORIGIN).toString();
		return new URL(`/${raw}`, MEETUP_ORIGIN).toString();
	} catch {
		return raw;
	}
}

function toMeetupGroupUrl(urlname) {
	const key = safeTrim(urlname).replace(/^\/+|\/+$/g, '');
	if (!key) return '';
	return `${MEETUP_ORIGIN}/${encodeURIComponent(key)}/`;
}

async function fetchMeetupGraphql({
	operationName,
	query,
	variables,
	referer,
	attempts = 3,
	fetchHttp = fetchPublicHttp
}) {
	let lastError = null;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const response = await fetchHttp(
				MEETUP_GQL2_URL,
				{
					method: 'POST',
					headers: {
						accept: 'application/json, text/plain, */*',
						'content-type': 'application/json',
						origin: MEETUP_ORIGIN,
						referer: safeTrim(referer) || MEETUP_ORIGIN
					},
					body: JSON.stringify({ operationName, query, variables })
				},
				{
					timeoutMs: 15_000,
					maxRedirects: 0,
					maxResponseBytes: 12 * 1024 * 1024,
					allowedHosts: ['www.meetup.com']
				}
			);

			if (!response) throw new Error(String(operationName) + ' request was blocked or timed out.');
			if (!response.ok) {
				throw new Error(
					`${operationName} request failed (${response.status} ${response.statusText})`
				);
			}

			const responseBuffer = await readResponseBuffer(response, 12 * 1024 * 1024);
			if (!responseBuffer) throw new Error(String(operationName) + ' response was too large.');
			const payload = JSON.parse(responseBuffer.toString('utf8'));
			if (Array.isArray(payload?.errors) && payload.errors.length) {
				throw new Error(
					`${operationName} GraphQL error: ${safeTrim(payload.errors[0]?.message) || 'Unknown error'}`
				);
			}

			return payload?.data || null;
		} catch (error) {
			lastError = error;
			if (attempt < attempts) {
				await sleep(200 * attempt);
				continue;
			}
		}
	}
	throw lastError || new Error(`${operationName} request failed`);
}

function parseDateAndTime(isoString) {
	const raw = safeTrim(isoString);
	if (!raw) return null;
	const directMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(raw);
	if (directMatch) {
		return {
			dateOnly: directMatch[1],
			hour: Number.parseInt(directMatch[2], 10),
			minute: Number.parseInt(directMatch[3], 10)
		};
	}
	const fallbackDate = new Date(raw);
	if (Number.isNaN(fallbackDate.getTime())) return null;
	return {
		dateOnly: `${fallbackDate.getUTCFullYear()}-${String(fallbackDate.getUTCMonth() + 1).padStart(2, '0')}-${String(
			fallbackDate.getUTCDate()
		).padStart(2, '0')}`,
		hour: fallbackDate.getUTCHours(),
		minute: fallbackDate.getUTCMinutes()
	};
}

function fallbackEndDateTime(startIso, durationMinutes = 120) {
	const start = new Date(startIso);
	if (Number.isNaN(start.getTime())) return null;
	const end = new Date(start.getTime() + durationMinutes * 60_000);
	return end.toISOString();
}

function formatLocation(venue, group) {
	const name = safeTrim(venue?.name);
	const address = safeTrim(venue?.address);
	const city = safeTrim(venue?.city || group?.city);
	const state = safeTrim(venue?.state || group?.state);
	const country = safeTrim(venue?.country || group?.country).toUpperCase();
	const cityState = [city, state].filter(Boolean).join(', ');
	return [name, address, cityState, country].filter(Boolean).join(', ');
}

function buildDescription(event) {
	return safeTrim(event?.description);
}

function toMeetupIsoWeekday(value) {
	if (typeof value === 'number' && Number.isInteger(value)) {
		if (value === 0) return 7;
		if (value >= 1 && value <= 7) return value;
		return null;
	}
	const raw = safeTrim(value).toUpperCase();
	if (!raw) return null;
	if (/^\d+$/.test(raw)) {
		const num = Number.parseInt(raw, 10);
		if (num === 0) return 7;
		if (num >= 1 && num <= 7) return num;
		return null;
	}
	return MEETUP_WEEKDAY_TO_ISO.get(raw) ?? null;
}

function dateOnlyToIsoWeekday(dateOnly) {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(safeTrim(dateOnly));
	if (!match) return null;
	const day = new Date(
		Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
	).getUTCDay();
	return day === 0 ? 7 : day;
}

function mapMeetupWeeklyRecurrence(event, startParts) {
	const weekly = event?.series?.weeklyRecurrence;
	if (!weekly || typeof weekly !== 'object') return null;

	const rawDays = Array.isArray(weekly.weeklyDaysOfWeek) ? weekly.weeklyDaysOfWeek : [];
	const mappedDays = Array.from(
		new Set(rawDays.map(toMeetupIsoWeekday).filter((day) => day !== null))
	);
	const fallbackDay = dateOnlyToIsoWeekday(startParts?.dateOnly);
	const days = mappedDays.length ? mappedDays : fallbackDay ? [fallbackDay] : [];
	if (!days.length) return null;

	const interval = clampPositiveInteger(weekly.weeklyInterval, 1);
	return {
		period: 'week',
		value: interval,
		week: {
			days
		}
	};
}

function compareSeedEventStart(left, right) {
	const leftDate = safeTrim(left?.startDate);
	const rightDate = safeTrim(right?.startDate);
	if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);
	const leftMins = (Number(left?.startHour) || 0) * 60 + (Number(left?.startMinutes) || 0);
	const rightMins = (Number(right?.startHour) || 0) * 60 + (Number(right?.startMinutes) || 0);
	return leftMins - rightMins;
}

export function mapGroupEventToSeedEvent(group, event, { allowNonCycling = false } = {}) {
	const groupUrl = normalizeExternalRideUrl(toMeetupGroupUrl(group?.urlname)) || '';
	const rawEventUrl = normalizeExternalRideUrl(normalizeMeetupUrl(event?.eventUrl)) || '';
	const eventUrl = rawEventUrl && isExternalRegistrationUrl(rawEventUrl) ? rawEventUrl : '';
	const resolvedGroupUrl = groupUrl || (!eventUrl ? rawEventUrl : '');
	const sourceEventId = safeTrim(
		rawEventUrl || `meetup:${safeTrim(group?.urlname)}:${safeTrim(event?.id)}`
	);
	const title = safeTrim(event?.title);
	if (!sourceEventId || !title) return null;

	const isOnline =
		Boolean(event?.isOnline) || safeTrim(event?.eventType).toUpperCase() === 'ONLINE';
	if (isOnline) return null;

	const groupCountry = normalizeCountryCode(group?.country);
	const venueCountry = normalizeCountryCode(event?.venue?.country);
	if (
		(groupCountry && !isUsOrTerritoryCountryCode(groupCountry)) ||
		(venueCountry && !isUsOrTerritoryCountryCode(venueCountry))
	) {
		return null;
	}

	const timezone = safeTrim(group?.timezone) || 'America/Phoenix';
	if (!isUsRideTimezone(timezone)) return null;

	const startParts = parseDateAndTime(event?.dateTime);
	if (!startParts) return null;
	const fallbackEndIso = fallbackEndDateTime(event?.dateTime);
	const endParts = parseDateAndTime(event?.endTime) || parseDateAndTime(fallbackEndIso);
	if (!endParts) return null;

	const location = formatLocation(event?.venue, group);
	const { latitude: startLatitude, longitude: startLongitude } = sanitizeCoordinatePair(
		event?.venue?.lat,
		event?.venue?.lon
	);
	const startLocationName =
		sanitizeRideLocationName({
			startLocationName: event?.venue?.name,
			startLocationAddress: location,
			title,
			group: {
				city: safeTrim(event?.venue?.city || group?.city),
				state_region: safeTrim(event?.venue?.state || group?.state)
			}
		}) || deriveVenueNameFromAddress(location);
	const externalOrganizerName = safeTrim(group?.name) || null;

	const inferredCountry = inferRideCountry({
		timezone,
		startLocationName,
		startLocationAddress: location,
		startLatitude,
		startLongitude
	});
	if (inferredCountry !== 'US') return null;

	const description = buildDescription(event);
	const bikeCategoryOptionIds = classifyRideBikeCategoryOptionIds(
		{
			title,
			description,
			externalOrganizerName,
			groupUrlname: safeTrim(group?.urlname),
			externalEventUrl: eventUrl || rawEventUrl,
			externalGroupUrl: resolvedGroupUrl
		},
		{ defaultToRoad: true }
	);
	const repeat = mapMeetupWeeklyRecurrence(event, startParts);

	const seedEvent = {
		id: sourceEventId,
		title,
		description,
		location,
		venueName: startLocationName,
		externalEventUrl: eventUrl || null,
		externalGroupUrl: resolvedGroupUrl || null,
		externalOrganizerName,
		startLocationName,
		timezone,
		startDate: startParts.dateOnly,
		endDate: endParts.dateOnly,
		startHour: startParts.hour,
		startMinutes: startParts.minute,
		endHour: endParts.hour,
		endMinutes: endParts.minute,
		...(repeat ? { repeat } : {}),
		links: [
			eventUrl ? { url: eventUrl, text: externalOrganizerName || '' } : null,
			resolvedGroupUrl ? { url: resolvedGroupUrl, text: externalOrganizerName || '' } : null
		].filter(Boolean),
		categories: {
			cat_L7VpwwziHgCs0DV1r7T6p: bikeCategoryOptionIds
		},
		image:
			safeTrim(event?.displayPhoto?.highResUrl) || safeTrim(event?.displayPhoto?.baseUrl)
				? {
						url: safeTrim(event?.displayPhoto?.highResUrl) || safeTrim(event?.displayPhoto?.baseUrl)
					}
				: null,
		geocodeCountryCodes: 'us',
		startLatitude,
		startLongitude
	};

	if (
		!allowNonCycling &&
		isNonCyclingRideEvent({
			title,
			description
		})
	) {
		return null;
	}

	if (
		isCommercialRideTour({
			...seedEvent,
			starts_at: event?.dateTime,
			ends_at: event?.endTime,
			group_name: safeTrim(group?.name)
		})
	) {
		return null;
	}

	return seedEvent;
}

async function fetchTopicGroups(topicUrlkey, fetchHttp = fetchPublicHttp) {
	let cursor = null;
	const groupsByUrlname = new Map();
	const topicPageUrl = `${MEETUP_ORIGIN}/topics/${topicUrlkey}/all/`;

	while (true) {
		const payload = await fetchMeetupGraphql({
			operationName: 'getAllTopicGroupsByUrlkey',
			query: GET_TOPIC_GROUPS_QUERY,
			variables: {
				first: MEETUP_GROUPS_PAGE_SIZE,
				urlkey: topicUrlkey,
				after: cursor
			},
			referer: topicPageUrl,
			fetchHttp
		});

		const groupsConnection = payload?.topicByUrlkey?.groups;
		const edges = Array.isArray(groupsConnection?.edges) ? groupsConnection.edges : [];
		for (const edge of edges) {
			const node = edge?.node;
			const urlname = safeTrim(node?.urlname).toLowerCase();
			if (!urlname) continue;
			const groupCountry = normalizeCountryCode(node?.country);
			if (!isUsOrTerritoryCountryCode(groupCountry)) continue;
			groupsByUrlname.set(urlname, {
				id: safeTrim(node?.id),
				name: safeTrim(node?.name),
				city: safeTrim(node?.city),
				state: safeTrim(node?.state),
				country: safeTrim(node?.country),
				urlname
			});
		}

		const pageInfo = groupsConnection?.pageInfo;
		if (!pageInfo?.hasNextPage || !safeTrim(pageInfo?.endCursor)) break;
		cursor = safeTrim(pageInfo.endCursor);
	}

	return Array.from(groupsByUrlname.values());
}

async function fetchGroupActiveEvents({
	urlname,
	eventsPerGroup,
	maxPagesPerGroup,
	horizonDate,
	fetchHttp = fetchPublicHttp
}) {
	const normalizedUrlname = safeTrim(urlname).toLowerCase();
	if (!normalizedUrlname) return { group: null, events: [] };

	const referer = toMeetupGroupUrl(normalizedUrlname);
	let cursor = null;
	let page = 0;
	let group = null;
	const events = [];

	while (page < maxPagesPerGroup) {
		page += 1;
		const payload = await fetchMeetupGraphql({
			operationName: 'getGroupUpcomingEvents',
			query: GET_GROUP_ACTIVE_EVENTS_QUERY,
			variables: {
				urlname: normalizedUrlname,
				first: eventsPerGroup,
				after: cursor
			},
			referer,
			fetchHttp
		});

		const groupNode = payload?.groupByUrlname;
		if (!groupNode) break;
		if (!group) {
			group = {
				id: safeTrim(groupNode?.id),
				name: safeTrim(groupNode?.name),
				urlname: safeTrim(groupNode?.urlname || normalizedUrlname),
				city: safeTrim(groupNode?.city),
				state: safeTrim(groupNode?.state),
				country: safeTrim(groupNode?.country),
				timezone: safeTrim(groupNode?.timezone)
			};
		}

		const eventsConnection = groupNode?.events;
		const edges = Array.isArray(eventsConnection?.edges) ? eventsConnection.edges : [];
		for (const edge of edges) {
			const event = edge?.node;
			if (!event) continue;
			if (horizonDate) {
				const startsAt = new Date(event?.dateTime);
				if (Number.isFinite(startsAt.getTime()) && startsAt > horizonDate) {
					return { group, events };
				}
			}
			events.push(event);
		}

		const pageInfo = eventsConnection?.pageInfo;
		if (!pageInfo?.hasNextPage || !safeTrim(pageInfo?.endCursor)) break;
		cursor = safeTrim(pageInfo.endCursor);
	}

	return { group, events };
}

async function mapWithConcurrency(items, concurrency, worker) {
	const cap = Math.max(1, Number.parseInt(concurrency, 10) || 1);
	let nextIndex = 0;
	const results = new Array(items.length);

	async function runWorker() {
		while (nextIndex < items.length) {
			const index = nextIndex;
			nextIndex += 1;
			results[index] = await worker(items[index]);
		}
	}

	await Promise.all(Array.from({ length: Math.min(cap, items.length || 1) }, () => runWorker()));
	return results;
}

/**
 * @param {any} supabase
 * @param {{ topicUrlkey?: string, createdByUserId?: string, publish?: boolean, dryRun?: boolean, onlyNew?: boolean, slugPrefix?: string, requireGeocoding?: boolean, skipGeocoding?: boolean, skipImageUpload?: boolean, reconcileMissingImages?: boolean, reconcileTaxonomy?: boolean, existingOnly?: boolean, groupLimit?: number | null, groupFetchConcurrency?: number, eventsPerGroup?: number, maxEventPagesPerGroup?: number, horizonDays?: number, maintenance?: string | null, taxonomyCursorId?: string | null, taxonomyDbOnly?: boolean, taxonomyMaxBatches?: number | null, limit?: number | null, fetchHttp?: typeof fetchPublicHttp }} [options]
 */
export async function importMeetupRoadCyclingTopic(
	supabase,
	{
		topicUrlkey = MEETUP_TOPIC_URLKEY,
		createdByUserId = DEFAULT_CREATED_BY_USER_ID,
		publish = true,
		dryRun = false,
		onlyNew = true,
		slugPrefix = 'meetup-',
		requireGeocoding = false,
		skipGeocoding = false,
		skipImageUpload = false,
		reconcileMissingImages = false,
		reconcileTaxonomy = false,
		existingOnly = false,
		groupLimit = null,
		groupFetchConcurrency = 10,
		eventsPerGroup = 20,
		maxEventPagesPerGroup = 3,
		horizonDays = 365,
		maintenance = null,
		taxonomyCursorId = null,
		taxonomyDbOnly = false,
		taxonomyMaxBatches = 1,
		limit = null,
		fetchHttp = fetchPublicHttp
	} = {}
) {
	const normalizedTopicUrlkey = safeTrim(topicUrlkey) || MEETUP_TOPIC_URLKEY;
	const isTaxonomyMaintenance = maintenance === 'taxonomy';
	const effectiveReconcileTaxonomy = Boolean(reconcileTaxonomy || isTaxonomyMaintenance);

	if (isTaxonomyMaintenance && taxonomyDbOnly) {
		const dbTaxonomy = await reconcileImportedRideTaxonomy(supabase, {
			source: 'meetup-road-cycling',
			batchSize: limit || 100,
			maxBatches: taxonomyMaxBatches || 1,
			cursorId: taxonomyCursorId,
			dryRun,
			refreshMv: true
		});
		return {
			topicUrlkey: normalizedTopicUrlkey,
			groupCount: 0,
			groupErrorCount: 0,
			groupErrors: [],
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

	let groups = await fetchTopicGroups(normalizedTopicUrlkey, fetchHttp);
	if (typeof groupLimit === 'number' && Number.isInteger(groupLimit) && groupLimit > 0) {
		groups = groups.slice(0, groupLimit);
	}

	const horizonDate =
		Number.isFinite(Number(horizonDays)) && Number(horizonDays) > 0
			? new Date(Date.now() + Number(horizonDays) * 86_400_000)
			: null;

	const groupErrors = [];
	const groupEventCollections = await mapWithConcurrency(
		groups,
		groupFetchConcurrency,
		async (group) => {
			try {
				const payload = await fetchGroupActiveEvents({
					urlname: group.urlname,
					eventsPerGroup: clampPositiveInteger(eventsPerGroup, 20),
					maxPagesPerGroup: clampPositiveInteger(maxEventPagesPerGroup, 3),
					horizonDate,
					fetchHttp
				});
				const activeGroup = payload.group || group;
				const mappedEvents = (payload.events || [])
					.map((event) =>
						mapGroupEventToSeedEvent(activeGroup, event, {
							allowNonCycling: effectiveReconcileTaxonomy
						})
					)
					.filter(Boolean);
				return {
					group: activeGroup,
					events: mappedEvents
				};
			} catch (error) {
				groupErrors.push({
					urlname: group.urlname,
					message: error?.message || 'Unknown Meetup fetch error.'
				});
				return {
					group,
					events: []
				};
			}
		}
	);

	const sourceEventsById = new Map();
	/** @type {Map<string, any>} */
	const sourceEventsBySeriesKey = new Map();
	/** @type {any[]} */
	const sourceEvents = [];
	for (const collection of groupEventCollections) {
		for (const event of collection.events) {
			const sourceEventId = safeTrim(event?.id);
			if (!sourceEventId || sourceEventsById.has(sourceEventId)) continue;
			sourceEventsById.set(sourceEventId, event);

			const seriesKey = buildRideSeriesKey(event);
			if (seriesKey && sourceEventsBySeriesKey.has(seriesKey)) {
				const existingEntry = sourceEventsBySeriesKey.get(seriesKey);
				const existingEvent = existingEntry.event;
				const isEarlier = compareSeedEventStart(event, existingEvent) < 0;
				const mergedRepeat = existingEvent.repeat ?? event.repeat ?? null;
				const canonical = {
					...(isEarlier ? event : existingEvent),
					...(mergedRepeat ? { repeat: mergedRepeat } : {})
				};
				sourceEvents[existingEntry.index] = canonical;
				existingEntry.event = canonical;
				continue;
			}

			const index = sourceEvents.length;
			sourceEvents.push(event);
			if (seriesKey) {
				sourceEventsBySeriesKey.set(seriesKey, { index, event });
			}
		}
	}

	if (!sourceEvents.length) {
		return {
			topicUrlkey: normalizedTopicUrlkey,
			groupCount: groups.length,
			groupErrorCount: groupErrors.length,
			groupErrors: groupErrors.slice(0, 25),
			feedEventCount: 0,
			candidateEventCount: 0,
			inserted: [],
			skipped: 0,
			skippedExisting: [],
			skippedGeocoding: [],
			skippedInvalid: [],
			skippedEquivalent: [],
			reason: 'No Meetup events were collected from topic groups.'
		};
	}

	let candidateEvents = sourceEvents;
	let preSkippedExisting = [];
	if (maintenance === 'images' || maintenance === 'geocoding' || maintenance === 'taxonomy') {
		const existingBySourceId = await fetchExistingRideEventsBySourceId(
			supabase,
			sourceEvents.map((event) => event.id),
			{ includeClaimFields: maintenance === 'taxonomy' }
		);
		candidateEvents = sourceEvents.filter((event) => {
			const existing = existingBySourceId.get(event.id);
			if (!existing) return false;
			if (maintenance === 'images') return !existing.hasImage && Boolean(event.image?.url);
			if (maintenance === 'geocoding') return !hasCoordinates(existing);
			return !existing.host_user_id && !existing.host_group_id;
		});
	} else if (onlyNew && !reconcileMissingImages && !effectiveReconcileTaxonomy) {
		const existingBySourceId = await fetchExistingRideEventsBySourceId(
			supabase,
			sourceEvents.map((event) => event.id)
		);
		preSkippedExisting = sourceEvents
			.map((event) => existingBySourceId.get(event.id))
			.filter(Boolean);
		candidateEvents = sourceEvents.filter((event) => !existingBySourceId.has(event.id));
	}

	const dbTaxonomy = isTaxonomyMaintenance
		? await reconcileImportedRideTaxonomy(supabase, {
				source: 'meetup-road-cycling',
				batchSize: limit || 100,
				maxBatches: taxonomyMaxBatches || 1,
				cursorId: taxonomyCursorId,
				dryRun,
				refreshMv: true
			})
		: null;

	if (!candidateEvents.length) {
		return {
			topicUrlkey: normalizedTopicUrlkey,
			groupCount: groups.length,
			groupErrorCount: groupErrors.length,
			groupErrors: groupErrors.slice(0, 25),
			feedEventCount: sourceEvents.length,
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
					? `No Meetup ${maintenance} maintenance work is pending.`
					: 'No new Meetup events to import.',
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
			updateExistingCoordinates: maintenance === 'geocoding',
			fetchHttp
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
		topicUrlkey: normalizedTopicUrlkey,
		groupCount: groups.length,
		groupErrorCount: groupErrors.length,
		groupErrors: groupErrors.slice(0, 25),
		feedEventCount: sourceEvents.length,
		candidateEventCount: candidateEvents.length + (dbTaxonomy?.scannedCount ?? 0),
		skippedExisting: [...preSkippedExisting, ...existingFromImport],
		maintenance
	};
}
