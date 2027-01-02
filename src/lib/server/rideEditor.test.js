import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http, { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';
import { toEventDateKey } from '#lib/calendar/monthGrid.js';
import {
	applyRideHostingMode,
	buildOccurrenceDraft,
	buildRideSavePayload,
	countActiveRsvpRecipients,
	hasUnsavedOccurrenceDraft,
	hasUnsavedOrganizerEmailDraft,
	normalizeRideImageAltByUrl,
	partitionOccurrenceRsvps,
	resolveInitialRideHostedMode,
	toLocalDateTimeValue
} from '#lib/rides/editorHelpers.js';
import {
	consumeSponsorshipRecoveryHandoff,
	SPONSORSHIP_RECOVERY_TTL_MS,
	stashSponsorshipRecoveryHandoff
} from '#lib/groups/sponsorshipHandoff.js';
import {
	cancelPendingSponsorshipRequestsForEventCore,
	createOrUpdateEventSponsorshipRequestCore,
	resolveUpdatedRideHostUserId,
	reviewEventSponsorshipRequestCore
} from './eventSponsorshipsCore.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/**
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any[]} [acc]
 */
function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if (node.type === 'tag' && predicate(node)) {
		acc.push(node);
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			findElements(child, predicate, acc);
		}
	}
	return acc;
}

/**
 * @param {any} node
 * @returns {string}
 */
function getTextContent(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('');
	}
	return '';
}

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;

before(async () => {
	viteCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-editor-test-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/dawn-to-dusk/manage'),
				params: { slug: 'dawn-to-dusk' },
				data: {}
			};
		`,
		'$app/env': `export const browser = false; export const dev = false;`,
		'$app/environment': `export const browser = false; export const dev = false;`,
		'$app/env/private': `
			export const SUPABASE_SERVICE_ROLE_KEY = '';
			export const TURNSTILE_SECRET_KEY = '';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export const beforeNavigate = () => {};
			export const goto = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
		`
	};

	vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: {
			noDiscovery: true
		},
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'ride-editor-test-virtuals',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) return virtualModules[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});
});

after(async () => {
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

test('buildOccurrenceDraft returns null when occurrence is empty or undefined', () => {
	assert.equal(buildOccurrenceDraft(undefined), null);
	assert.equal(buildOccurrenceDraft(null), null);
});

test('buildOccurrenceDraft maps occurrence fields into an editable draft', () => {
	const occurrence = {
		id: 'occ-42',
		title_override: 'Holiday pace edition',
		starts_at: '2026-11-25T15:30:00.000Z',
		ends_at: '2026-11-25T17:00:00.000Z',
		status: 'scheduled',
		start_location_name: 'Civic Space Park',
		start_location_address: '424 N Central Ave, Phoenix, AZ',
		end_location_name: '',
		end_location_address: null
	};

	assert.deepEqual(buildOccurrenceDraft(occurrence), {
		id: 'occ-42',
		titleOverride: 'Holiday pace edition',
		startsAt: toLocalDateTimeValue(occurrence.starts_at),
		endsAt: toLocalDateTimeValue(occurrence.ends_at),
		status: 'scheduled',
		startLocationName: 'Civic Space Park',
		startLocationAddress: '424 N Central Ave, Phoenix, AZ',
		startLatitude: null,
		startLongitude: null,
		endLocationName: '',
		endLocationAddress: '',
		endLatitude: null,
		endLongitude: null
	});
});

test('buildOccurrenceDraft formats timestamps in venue timezone and preserves start and end coordinates', () => {
	const occurrence = {
		id: 'occ-42',
		title_override: 'Holiday pace edition',
		starts_at: '2026-11-25T15:00:00.000Z',
		ends_at: '2026-11-25T17:00:00.000Z',
		timezone: 'America/Phoenix',
		status: 'scheduled',
		start_location_name: 'Civic Space Park',
		start_location_address: '424 N Central Ave, Phoenix, AZ',
		start_latitude: 33.4526,
		start_longitude: -112.074,
		end_location_name: '',
		end_location_address: null,
		end_latitude: null,
		end_longitude: null
	};

	assert.deepEqual(buildOccurrenceDraft(occurrence), {
		id: 'occ-42',
		titleOverride: 'Holiday pace edition',
		startsAt: '2026-11-25T08:00',
		endsAt: '2026-11-25T10:00',
		status: 'scheduled',
		startLocationName: 'Civic Space Park',
		startLocationAddress: '424 N Central Ave, Phoenix, AZ',
		startLatitude: 33.4526,
		startLongitude: -112.074,
		endLocationName: '',
		endLocationAddress: '',
		endLatitude: null,
		endLongitude: null
	});
});

test('resolveInitialRideHostedMode, applyRideHostingMode, and buildRideSavePayload support flat hosted/unhosted toggling without overriding form.isHost', () => {
	// New rides default to hosted mode
	assert.equal(resolveInitialRideHostedMode(null, null), true);

	// Existing community ride with no host_user_id, no host_group_id, and no active sponsorship opens in unhosted mode
	assert.equal(
		resolveInitialRideHostedMode({ activity: { host_user_id: null, host_group_id: null } }, null),
		false
	);

	// Existing ride with host_user_id or active sponsorship opens in hosted mode
	assert.equal(
		resolveInitialRideHostedMode(
			{ activity: { host_user_id: 'user-1', host_group_id: null } },
			null
		),
		true
	);
	assert.equal(
		resolveInitialRideHostedMode(
			{ activity: { host_user_id: null, host_group_id: null } },
			{ id: 'req-1', status: 'pending' }
		),
		true
	);

	const baseForm = {
		title: 'Community Loop',
		slug: 'community-loop',
		summary: '',
		description: '',
		status: 'published',
		timezone: 'America/Phoenix',
		isHost: true,
		startsAt: '2026-12-01T15:00',
		endsAt: '2026-12-01T17:00',
		startLocationName: 'Tempe Beach Park',
		startLocationAddress: '',
		startLatitude: '',
		startLongitude: '',
		endLocationName: '',
		endLocationAddress: '',
		endLatitude: '',
		endLongitude: '',
		contactEmail: '',
		contactPhone: '',
		hostGroupId: 'group-123',
		imageUrls: [],
		participantVisibility: 'public',
		estimatedDistanceMiles: '',
		estimatedDurationMinutes: '',
		elevationGainFeet: '',
		paceNotes: '',
		isNoDrop: true,
		surfaceTypes: [],
		bikeSuitability: [],
		accessibilityNotes: '',
		waiverRequired: false,
		difficultyLevelIds: [],
		ridingDisciplineIds: [],
		recurrenceEnabled: false,
		recurrenceFrequency: 'weekly',
		recurrenceInterval: 1,
		recurrenceWeekdays: [],
		recurrenceMonthPositions: [],
		recurrenceUntilOn: '',
		exclusions: [],
		emailTemplates: []
	};

	const unhosted = applyRideHostingMode(
		{
			form: baseForm,
			sponsorshipGroupId: 'group-ext',
			sponsorshipMessage: 'Please sponsor',
			activeSponsorshipRequest: { id: 'req-1', status: 'pending' },
			manageMode: true
		},
		false
	);
	assert.equal(unhosted.isHostedMode, false);
	assert.equal(unhosted.form.isHost, false);
	assert.equal(unhosted.form.hostGroupId, '');
	assert.equal(unhosted.sponsorshipGroupId, '');
	assert.equal(unhosted.sponsorshipMessage, '');
	assert.equal(unhosted.cancelPendingSponsorship, true);

	const payload = buildRideSavePayload(unhosted.form, {
		sponsorshipGroupId: unhosted.sponsorshipGroupId,
		sponsorshipMessage: unhosted.sponsorshipMessage,
		cancelPendingSponsorship: unhosted.cancelPendingSponsorship
	});
	assert.equal(payload.isHost, false);
	assert.equal(payload.hostGroupId, null);
	assert.equal(payload.sponsorshipGroupId, null);
	assert.equal(payload.cancelPendingSponsorship, true);

	// Server-side host_user_id resolver preserves null when organizer opts out of hosting
	assert.equal(
		resolveUpdatedRideHostUserId({
			existingHostUserId: 'user-1',
			editorUserId: 'user-1',
			isHost: payload.isHost,
			sponsorshipGroupId: payload.sponsorshipGroupId
		}),
		null
	);
});

test('repeatedly selecting Unhosted preserves persisted pending sponsorship state until cancellation succeeds and prevents post-save club attachment', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { dispatchRideSponsorship } = await vite.ssrLoadModule('#lib/server/rideMutations.js');

	/** @type {Record<string, any[]>} */
	const state = {
		groups: [
			{
				id: 'group-1',
				name: 'Desert Wheelmen',
				slug: 'desert-wheelmen',
				public_contact_email: 'club@example.org'
			}
		],
		group_members: [{ group_id: 'group-1', user_id: 'owner-1', role: 'owner' }],
		profiles: [
			{
				user_id: 'organizer-1',
				full_name: 'Alex Rider',
				email: 'alex@example.org',
				admin: false
			},
			{ user_id: 'owner-1', full_name: 'Club Owner', email: 'owner@example.org', admin: false }
		],
		activity_events: [
			{
				id: 'ride-unhosted-reg',
				activity_type: 'ride',
				title: 'Desert Sunrise Loop',
				slug: 'desert-sunrise-loop',
				status: 'published',
				starts_at: '2026-12-10T14:00:00.000Z',
				timezone: 'America/Phoenix',
				host_user_id: 'organizer-1',
				created_by_user_id: 'organizer-1',
				host_group_id: null,
				contact_email: 'alex@example.org'
			}
		],
		volunteer_events: [],
		activity_hosts: [],
		volunteer_event_hosts: [],
		event_sponsorship_requests: []
	};

	let failCancellation = false;
	let insertSeq = 1;
	const mockClient = {
		from(/** @type {string} */ table) {
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {any} */
			let pendingInsert = null;
			/** @type {any} */
			let pendingUpdate = null;
			/** @type {any} */
			let headOptions = null;

			const exec = () => {
				if (table === 'event_sponsorship_requests' && pendingUpdate && failCancellation) {
					return {
						data: null,
						count: 0,
						error: { code: '57014', message: 'statement timeout' }
					};
				}
				const rows = state[table];
				if (pendingInsert) {
					const row = { id: `req-unhosted-${insertSeq++}`, ...pendingInsert };
					rows.push(row);
					return { data: [row], count: 1, error: null };
				}
				const matched = rows.filter((r) => filters.every((fn) => fn(r)));
				if (pendingUpdate) {
					for (const r of matched) Object.assign(r, pendingUpdate);
				}
				if (headOptions?.head) {
					return { data: null, count: matched.length, error: null };
				}
				return { data: matched.map((r) => ({ ...r })), count: matched.length, error: null };
			};

			return {
				select(/** @type {any} */ _cols, /** @type {any} */ options) {
					headOptions = options || null;
					return this;
				},
				insert(/** @type {any} */ payload) {
					pendingInsert = payload;
					return this;
				},
				update(/** @type {any} */ patch) {
					pendingUpdate = patch;
					return this;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					filters.push((r) => String(r[col] ?? '') === String(val ?? ''));
					return this;
				},
				in(/** @type {string} */ col, /** @type {any[]} */ vals) {
					const set = new Set((vals ?? []).map(String));
					filters.push((r) => set.has(String(r[col] ?? '')));
					return this;
				},
				order() {
					return this;
				},
				limit() {
					return this;
				},
				maybeSingle() {
					const res = exec();
					return Promise.resolve({ data: res.data?.[0] ?? null, error: res.error });
				},
				single() {
					const res = exec();
					return Promise.resolve({ data: res.data?.[0] ?? null, error: res.error });
				},
				then(/** @type {any} */ resolveFn, /** @type {any} */ rejectFn) {
					return Promise.resolve(exec()).then(resolveFn, rejectFn);
				}
			};
		}
	};

	const createdReq = await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'organizer-1', email: 'alex@example.org' },
		eventType: 'ride',
		eventId: 'ride-unhosted-reg',
		groupId: 'group-1',
		sendEmailFn: async () => {}
	});
	assert.equal(createdReq.ok, true);
	assert.ok(createdReq.data);

	/**
	 * @type {{
	 *   form: Record<string, any>;
	 *   sponsorshipGroupId: string;
	 *   sponsorshipMessage: string;
	 *   activeSponsorshipRequest: Record<string, any> | null;
	 *   cancelPendingSponsorship: boolean;
	 *   manageMode: boolean;
	 *   isHostedMode?: boolean;
	 * }}
	 */
	let editorState = {
		form: {
			title: 'Desert Sunrise Loop',
			slug: 'desert-sunrise-loop',
			summary: '',
			description: '',
			status: 'published',
			timezone: 'America/Phoenix',
			isHost: true,
			startsAt: '2026-12-10T07:00',
			endsAt: '2026-12-10T09:00',
			startLocationName: 'Civic Space Park',
			startLocationAddress: '',
			startLatitude: '',
			startLongitude: '',
			endLocationName: '',
			endLocationAddress: '',
			endLatitude: '',
			endLongitude: '',
			contactEmail: 'alex@example.org',
			contactPhone: '',
			hostGroupId: '',
			imageUrls: [],
			participantVisibility: 'public',
			estimatedDistanceMiles: '',
			estimatedDurationMinutes: '',
			elevationGainFeet: '',
			paceNotes: '',
			isNoDrop: true,
			surfaceTypes: [],
			bikeSuitability: [],
			accessibilityNotes: '',
			waiverRequired: false,
			difficultyLevelIds: [],
			ridingDisciplineIds: [],
			recurrenceEnabled: false,
			recurrenceFrequency: 'weekly',
			recurrenceInterval: 1,
			recurrenceWeekdays: [],
			recurrenceMonthPositions: [],
			recurrenceUntilOn: '',
			exclusions: [],
			emailTemplates: []
		},
		sponsorshipGroupId: '',
		sponsorshipMessage: '',
		activeSponsorshipRequest: createdReq.data,
		cancelPendingSponsorship: false,
		manageMode: true
	};

	// Click Unhosted repeatedly (and Hosted -> Unhosted -> Unhosted): persisted pending request and cancellation flag stay intact
	editorState = { ...editorState, ...applyRideHostingMode(editorState, false) };
	assert.equal(editorState.cancelPendingSponsorship, true);
	assert.equal(editorState.activeSponsorshipRequest?.id, 'req-unhosted-1');

	editorState = { ...editorState, ...applyRideHostingMode(editorState, false) };
	assert.equal(editorState.cancelPendingSponsorship, true);
	assert.equal(editorState.activeSponsorshipRequest?.id, 'req-unhosted-1');

	editorState = { ...editorState, ...applyRideHostingMode(editorState, true) };
	assert.equal(editorState.cancelPendingSponsorship, false);
	assert.equal(editorState.activeSponsorshipRequest?.id, 'req-unhosted-1');

	editorState = { ...editorState, ...applyRideHostingMode(editorState, false) };
	editorState = { ...editorState, ...applyRideHostingMode(editorState, false) };
	assert.equal(editorState.cancelPendingSponsorship, true);
	assert.equal(editorState.activeSponsorshipRequest?.status, 'pending');

	const savePayload = buildRideSavePayload(editorState.form, {
		sponsorshipGroupId: editorState.sponsorshipGroupId,
		sponsorshipMessage: editorState.sponsorshipMessage,
		cancelPendingSponsorship: editorState.cancelPendingSponsorship
	});
	assert.equal(savePayload.isHost, false);
	assert.equal(savePayload.cancelPendingSponsorship, true);

	// Update ride host_user_id to null (unhosted), simulate transient cancellation failure first
	state.activity_events[0].host_user_id = resolveUpdatedRideHostUserId({
		existingHostUserId: state.activity_events[0].host_user_id,
		editorUserId: 'organizer-1',
		isHost: savePayload.isHost,
		sponsorshipGroupId: savePayload.sponsorshipGroupId
	});
	assert.equal(state.activity_events[0].host_user_id, null);

	failCancellation = true;
	const failedCancelDispatch = await dispatchRideSponsorship(
		{
			supabase: mockClient,
			serviceSupabase: mockClient,
			user: { id: 'organizer-1' },
			activityEventId: 'ride-unhosted-reg',
			hostGroupId: null,
			cancelPendingSponsorship: savePayload.cancelPendingSponsorship,
			allowCancelPending: true,
			includeSponsorshipWarning: true
		},
		{
			cancelPendingSponsorshipRequestsForEvent: cancelPendingSponsorshipRequestsForEventCore
		}
	);
	assert.match(failedCancelDispatch.sponsorshipWarning, /Unable to cancel pending sponsorship/i);
	assert.equal(state.event_sponsorship_requests[0].status, 'pending');

	// Even while cancellation is transiently failing, approving the stale pending request refuses to attach an unhosted ride
	const approveDuringTransientFailure = await reviewEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'owner-1', email: 'owner@example.org' },
		groupSlug: 'desert-wheelmen',
		requestId: 'req-unhosted-1',
		decision: 'approve',
		invalidateGroupCacheFn: () => {},
		sendEmailFn: async () => {}
	});
	assert.equal(approveDuringTransientFailure.ok, false);
	assert.equal(approveDuringTransientFailure.status, 409);
	assert.equal(state.activity_events[0].host_group_id, null);
	assert.equal(state.activity_events[0].host_user_id, null);

	// Because cancellation failed, persisted state remains pending and a subsequent Unhosted save still cancels it
	failCancellation = false;
	const retrySavePayload = buildRideSavePayload(editorState.form, {
		sponsorshipGroupId: editorState.sponsorshipGroupId,
		sponsorshipMessage: editorState.sponsorshipMessage,
		cancelPendingSponsorship: editorState.cancelPendingSponsorship
	});
	assert.equal(retrySavePayload.cancelPendingSponsorship, true);

	const okCancelDispatch = await dispatchRideSponsorship(
		{
			supabase: mockClient,
			serviceSupabase: mockClient,
			user: { id: 'organizer-1' },
			activityEventId: 'ride-unhosted-reg',
			hostGroupId: null,
			cancelPendingSponsorship: retrySavePayload.cancelPendingSponsorship,
			allowCancelPending: true,
			includeSponsorshipWarning: true
		},
		{
			cancelPendingSponsorshipRequestsForEvent: cancelPendingSponsorshipRequestsForEventCore
		}
	);
	assert.equal(okCancelDispatch.sponsorshipWarning, '');
	assert.equal(state.event_sponsorship_requests[0].status, 'cancelled');

	// Club manager attempting to approve after the organizer saved as Unhosted gets 409 and cannot attach the ride
	const approveAfterUnhosted = await reviewEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'owner-1', email: 'owner@example.org' },
		groupSlug: 'desert-wheelmen',
		requestId: 'req-unhosted-1',
		decision: 'approve',
		invalidateGroupCacheFn: () => {},
		sendEmailFn: async () => {}
	});
	assert.equal(approveAfterUnhosted.ok, false);
	assert.equal(approveAfterUnhosted.status, 409);
	assert.equal(state.activity_events[0].host_group_id, null);
	assert.equal(state.activity_events[0].host_user_id, null);

	// Re-requesting sponsorship when switching back to Hosted restores personal host_user_id so subsequent approval succeeds
	const recreatedReq = await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'organizer-1', email: 'alex@example.org' },
		eventType: 'ride',
		eventId: 'ride-unhosted-reg',
		groupId: 'group-1',
		sendEmailFn: async () => {}
	});
	assert.equal(recreatedReq.ok, true);
	assert.equal(state.activity_events[0].host_user_id, 'organizer-1');

	const approvedAfterRehost = await reviewEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'owner-1', email: 'owner@example.org' },
		groupSlug: 'desert-wheelmen',
		requestId: 'req-unhosted-2',
		decision: 'approve',
		invalidateGroupCacheFn: () => {},
		sendEmailFn: async () => {}
	});
	assert.equal(approvedAfterRehost.ok, true);
	assert.equal(state.activity_events[0].host_group_id, 'group-1');
});

test('sponsorshipHandoff stashes and consumes once, caps message at 1,000 chars, and expires stale entries', () => {
	const store = new Map();
	const mockStorage = {
		getItem: (key) => (store.has(key) ? store.get(key) : null),
		setItem: (key, value) => store.set(key, String(value)),
		removeItem: (key) => store.delete(key)
	};

	const longMessage = 'm'.repeat(1250);
	const stashed = stashSponsorshipRecoveryHandoff(
		'ride',
		'sunrise-canal-roll',
		{
			groupId: 'group-claimed',
			message: longMessage,
			warning: 'Sponsorship schema unavailable'
		},
		{ storage: mockStorage, now: 1000 }
	);
	assert.equal(stashed, true);

	const consumed = consumeSponsorshipRecoveryHandoff('ride', 'sunrise-canal-roll', {
		storage: mockStorage,
		now: 2000
	});
	assert.deepEqual(consumed, {
		groupId: 'group-claimed',
		message: 'm'.repeat(1000),
		warning: 'Sponsorship schema unavailable'
	});

	// Consume-once semantics
	assert.equal(
		consumeSponsorshipRecoveryHandoff('ride', 'sunrise-canal-roll', {
			storage: mockStorage,
			now: 2001
		}),
		null
	);

	// Expired handoff returns null
	stashSponsorshipRecoveryHandoff(
		'volunteer',
		'trail-cleanup',
		{
			groupId: 'group-claimed',
			message: 'Note',
			warning: 'Network timeout'
		},
		{ storage: mockStorage, now: 5000 }
	);
	assert.equal(
		consumeSponsorshipRecoveryHandoff('volunteer', 'trail-cleanup', {
			storage: mockStorage,
			now: 5000 + SPONSORSHIP_RECOVERY_TTL_MS + 1
		}),
		null
	);

	// Disabled / null sessionStorage preserves handoff in memory with consume-once semantics
	assert.equal(
		stashSponsorshipRecoveryHandoff(
			'ride',
			'null-storage-ride',
			{
				groupId: 'group-no-storage',
				message: 'Keep note without storage',
				warning: 'Temporary sponsorship outage'
			},
			{ storage: null, now: 10_000 }
		),
		true
	);
	assert.deepEqual(
		consumeSponsorshipRecoveryHandoff('ride', 'null-storage-ride', {
			storage: null,
			now: 10_500
		}),
		{
			groupId: 'group-no-storage',
			message: 'Keep note without storage',
			warning: 'Temporary sponsorship outage'
		}
	);
	assert.equal(
		consumeSponsorshipRecoveryHandoff('ride', 'null-storage-ride', {
			storage: null,
			now: 10_501
		}),
		null
	);

	// Throwing sessionStorage (QuotaExceededError / SecurityError on setItem, getItem, removeItem, plus stale leftover storage) still preserves fresh handoff
	const throwingStorage = {
		getItem: () => {
			throw new DOMException('Storage disabled', 'SecurityError');
		},
		setItem: () => {
			throw new DOMException('Quota exceeded', 'QuotaExceededError');
		},
		removeItem: () => {
			throw new DOMException('Storage disabled', 'SecurityError');
		}
	};
	assert.equal(
		stashSponsorshipRecoveryHandoff(
			'volunteer',
			'throwing-storage-event',
			{
				groupId: 'group-throwing',
				message: 'Preserve volunteer retry note',
				warning: 'Sponsorship endpoint returned 503'
			},
			{ storage: throwingStorage, now: 20_000 }
		),
		true
	);
	assert.deepEqual(
		consumeSponsorshipRecoveryHandoff('volunteer', 'throwing-storage-event', {
			storage: throwingStorage,
			now: 20_100
		}),
		{
			groupId: 'group-throwing',
			message: 'Preserve volunteer retry note',
			warning: 'Sponsorship endpoint returned 503'
		}
	);
	assert.equal(
		consumeSponsorshipRecoveryHandoff('volunteer', 'throwing-storage-event', {
			storage: throwingStorage,
			now: 20_101
		}),
		null
	);
});

test('normalizeRidePayload and toLocalDateTimeValue preserve America/Phoenix wall-clock times across UTC saves', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { normalizeRidePayload, toZonedIso } = await vite.ssrLoadModule(
		'#lib/server/activities.js'
	);

	const firstSave = normalizeRidePayload({
		title: 'Desert Sunrise Roll',
		timezone: 'America/Phoenix',
		startsAt: '2026-07-14T08:00',
		endsAt: '2026-07-14T10:00',
		startLocationName: 'Tempe Beach Park'
	});

	assert.equal(firstSave.activity.timezone, 'America/Phoenix');
	assert.equal(firstSave.activity.starts_at, '2026-07-14T15:00:00.000Z');
	assert.equal(firstSave.activity.ends_at, '2026-07-14T17:00:00.000Z');

	const formattedStart = toLocalDateTimeValue(firstSave.activity.starts_at, 'America/Phoenix');
	const formattedEnd = toLocalDateTimeValue(firstSave.activity.ends_at, 'America/Phoenix');
	assert.equal(formattedStart, '2026-07-14T08:00');
	assert.equal(formattedEnd, '2026-07-14T10:00');

	const secondSave = normalizeRidePayload({
		title: 'Desert Sunrise Roll',
		timezone: 'America/Phoenix',
		startsAt: formattedStart,
		endsAt: formattedEnd,
		startLocationName: 'Tempe Beach Park'
	});
	assert.equal(secondSave.activity.starts_at, '2026-07-14T15:00:00.000Z');
	assert.equal(secondSave.activity.ends_at, '2026-07-14T17:00:00.000Z');

	// Explicit Z / offset instants pass through without re-offsetting
	assert.equal(
		toZonedIso('2026-07-14T15:00:00.000Z', 'America/Phoenix'),
		'2026-07-14T15:00:00.000Z'
	);
});

test('buildOccurrenceSchedule keeps evening opening dates, matches local weekdays/skips, holds DST hours, and resolves spring-forward gaps', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { normalizeRidePayload, toZonedIso } = await vite.ssrLoadModule(
		'#lib/server/activities.js'
	);
	const { buildOccurrenceSchedule } = await vite.ssrLoadModule('#lib/server/rideRecurrence.js');

	// 1. Evening Tuesday 6:00 PM ride in America/Phoenix (UTC date is Wednesday 01:00Z)
	const eveningPayload = normalizeRidePayload({
		title: 'Tuesday Sunset Loop',
		timezone: 'America/Phoenix',
		startsAt: '2026-11-03T18:00',
		endsAt: '2026-11-03T20:00',
		startLocationName: 'Civic Space Park',
		recurrenceEnabled: true,
		recurrenceFrequency: 'weekly',
		recurrenceInterval: 1,
		recurrenceWeekdays: [2],
		recurrenceUntilOn: '2026-11-17',
		exclusions: [{ starts_on: '2026-11-10', ends_on: '2026-11-10', note: 'Holiday closure' }]
	});

	const startsOn = toEventDateKey(
		eveningPayload.activity.starts_at,
		eveningPayload.activity.timezone
	);
	assert.equal(startsOn, '2026-11-03');

	const eveningSchedule = buildOccurrenceSchedule(
		eveningPayload.activity,
		{
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [2],
			by_set_positions: null,
			starts_on: startsOn,
			until_on: '2026-11-17'
		},
		eveningPayload.exclusions
	);

	assert.deepEqual(
		eveningSchedule.map((item) => item.starts_at),
		['2026-11-04T01:00:00.000Z', '2026-11-18T01:00:00.000Z']
	);
	assert.deepEqual(
		eveningSchedule.map((item) => toLocalDateTimeValue(item.starts_at, 'America/Phoenix')),
		['2026-11-03T18:00', '2026-11-17T18:00']
	);

	// 2. Monthly 1st Tuesday evening ride in America/Los_Angeles
	const monthlyPayload = normalizeRidePayload({
		title: 'First Tuesday Night Ride',
		timezone: 'America/Los_Angeles',
		startsAt: '2026-10-06T18:30',
		endsAt: '2026-10-06T20:30',
		startLocationName: 'Grand Park'
	});
	const monthlySchedule = buildOccurrenceSchedule(
		monthlyPayload.activity,
		{
			frequency: 'monthly',
			interval_count: 1,
			by_weekdays: [2],
			by_set_positions: [1],
			starts_on: toEventDateKey(monthlyPayload.activity.starts_at, 'America/Los_Angeles'),
			until_on: '2026-12-05'
		},
		[]
	);
	assert.deepEqual(
		monthlySchedule.map((item) => toLocalDateTimeValue(item.starts_at, 'America/Los_Angeles')),
		['2026-10-06T18:30', '2026-11-03T18:30', '2026-12-01T18:30']
	);
	// Oct 6 is PDT (01:30Z Oct 7), Nov 3 and Dec 1 are PST (02:30Z next UTC day)
	assert.deepEqual(
		monthlySchedule.map((item) => item.starts_at),
		['2026-10-07T01:30:00.000Z', '2026-11-04T02:30:00.000Z', '2026-12-02T02:30:00.000Z']
	);

	// 3. Weekly 8:00 AM America/Los_Angeles ride across spring-forward (2026-03-08) and fall-back (2026-11-01)
	const springSchedule = buildOccurrenceSchedule(
		{
			starts_at: '2026-03-01T16:00:00.000Z',
			ends_at: '2026-03-01T18:00:00.000Z',
			timezone: 'America/Los_Angeles'
		},
		{
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [7],
			starts_on: '2026-03-01',
			until_on: '2026-03-15'
		},
		[]
	);
	assert.deepEqual(
		springSchedule.map((item) => item.starts_at),
		['2026-03-01T16:00:00.000Z', '2026-03-08T15:00:00.000Z', '2026-03-15T15:00:00.000Z']
	);
	assert.deepEqual(
		springSchedule.map((item) => toLocalDateTimeValue(item.starts_at, 'America/Los_Angeles')),
		['2026-03-01T08:00', '2026-03-08T08:00', '2026-03-15T08:00']
	);

	const fallSchedule = buildOccurrenceSchedule(
		{
			starts_at: '2026-10-25T15:00:00.000Z',
			ends_at: '2026-10-25T17:00:00.000Z',
			timezone: 'America/Los_Angeles'
		},
		{
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [7],
			starts_on: '2026-10-25',
			until_on: '2026-11-08'
		},
		[]
	);
	assert.deepEqual(
		fallSchedule.map((item) => item.starts_at),
		['2026-10-25T15:00:00.000Z', '2026-11-01T16:00:00.000Z', '2026-11-08T16:00:00.000Z']
	);

	// 4. Nonexistent spring-forward gap (02:30 on 2026-03-08 in America/Los_Angeles) advances deterministically to 03:30 PDT (10:30Z)
	const gapIso = toZonedIso('2026-03-08T02:30', 'America/Los_Angeles');
	assert.equal(gapIso, '2026-03-08T10:30:00.000Z');
	assert.equal(toLocalDateTimeValue(gapIso, 'America/Los_Angeles'), '2026-03-08T03:30');

	// Ambiguous fall-back overlap (01:30 on 2026-11-01 in America/Los_Angeles) selects the earlier PDT instant (08:30Z)
	const overlapIso = toZonedIso('2026-11-01T01:30', 'America/Los_Angeles');
	assert.equal(overlapIso, '2026-11-01T08:30:00.000Z');
});

test('upsertActivityRelations preserves activity_hosts when hostIds is omitted and updates non-destructively when provided', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { upsertActivityRelations } = await vite.ssrLoadModule('#lib/server/activities.js');

	/** @type {Array<{ activity_event_id: string, user_id: string }>} */
	let hostRows = [
		{ activity_event_id: 'ride-1', user_id: 'cohost-a' },
		{ activity_event_id: 'ride-1', user_id: 'cohost-b' }
	];
	/** @type {string[]} */
	const hostOps = [];

	/** @type {any} */
	const mockSupabase = {
		from(/** @type {string} */ table) {
			if (table === 'activity_hosts') {
				return {
					select() {
						return {
							async eq() {
								hostOps.push('select');
								return { data: [...hostRows], error: null };
							}
						};
					},
					insert(/** @type {Array<{ activity_event_id: string, user_id: string }>} */ rows) {
						hostOps.push(`insert:${rows.map((r) => r.user_id).join(',')}`);
						hostRows = [...hostRows, ...rows];
						return Promise.resolve({ error: null });
					},
					delete() {
						return {
							eq(/** @type {string} */ col1, /** @type {string} */ val1) {
								const chain = {
									eq(/** @type {string} */ col2, /** @type {string} */ val2) {
										hostOps.push(`delete:${val2}`);
										hostRows = hostRows.filter(
											(row) =>
												!(
													row[/** @type {'activity_event_id'} */ (col1)] === val1 &&
													row[/** @type {'user_id'} */ (col2)] === val2
												)
										);
										return Promise.resolve({ error: null });
									},
									then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
										hostOps.push('delete-all');
										hostRows = hostRows.filter(
											(row) => row[/** @type {'activity_event_id'} */ (col1)] !== val1
										);
										return Promise.resolve({ error: null }).then(onFulfilled, onRejected);
									}
								};
								return chain;
							}
						};
					}
				};
			}
			return {
				delete() {
					return {
						eq() {
							return Promise.resolve({ error: null });
						}
					};
				},
				insert() {
					return Promise.resolve({ error: null });
				}
			};
		}
	};

	// Saving RideEditor series details omits hostIds -> existing co-hosts stay untouched
	await upsertActivityRelations(mockSupabase, 'ride-1', {
		difficultyLevelIds: [],
		ridingDisciplineIds: [],
		emailTemplates: []
	});
	assert.deepEqual(
		hostRows.map((row) => row.user_id),
		['cohost-a', 'cohost-b']
	);
	assert.deepEqual(hostOps, []);

	// Explicit hostIds inserts new co-hosts before removing dropped co-hosts while retaining cohost-a
	await upsertActivityRelations(mockSupabase, 'ride-1', {
		difficultyLevelIds: [],
		ridingDisciplineIds: [],
		emailTemplates: [],
		hostIds: ['cohost-a', 'cohost-c']
	});
	assert.deepEqual(
		hostRows.map((row) => row.user_id),
		['cohost-a', 'cohost-c']
	);
	assert.deepEqual(hostOps, ['select', 'insert:cohost-c', 'delete:cohost-b']);
});

test('buildOccurrencePatch retains unchanged coordinates, clears emptied locations, and parses venue-zoned times', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { buildOccurrencePatch } = await vite.ssrLoadModule('#lib/server/activities.js');

	const existingOccurrence = {
		id: 'occ-7',
		title_override: null,
		starts_at: '2026-11-25T15:00:00.000Z',
		ends_at: '2026-11-25T17:00:00.000Z',
		status: 'scheduled',
		start_location_name: 'Civic Space Park',
		start_location_address: '424 N Central Ave, Phoenix, AZ',
		start_latitude: 33.4526,
		start_longitude: -112.074,
		end_location_name: ' Steele Indian School Park ',
		end_location_address: '300 E Indian School Rd, Phoenix, AZ',
		end_latitude: 33.4985,
		end_longitude: -112.0685
	};

	// 1. Editing title/time without sending coordinates retains both start and end pins and parses Phoenix time
	const preserved = buildOccurrencePatch(
		existingOccurrence,
		{
			titleOverride: 'Thanksgiving Eve Special',
			startsAt: '2026-11-25T08:30',
			endsAt: '2026-11-25T10:30',
			startLocationName: 'Civic Space Park',
			startLocationAddress: '424 N Central Ave, Phoenix, AZ',
			endLocationName: 'Steele Indian School Park',
			endLocationAddress: '300 E Indian School Rd, Phoenix, AZ'
		},
		'America/Phoenix'
	);
	assert.equal(preserved.error, null);
	assert.ok(preserved.patch);
	assert.equal(preserved.patch.title_override, 'Thanksgiving Eve Special');
	assert.equal(preserved.patch.starts_at, '2026-11-25T15:30:00.000Z');
	assert.equal(preserved.patch.ends_at, '2026-11-25T17:30:00.000Z');
	assert.equal(preserved.patch.start_latitude, 33.4526);
	assert.equal(preserved.patch.start_longitude, -112.074);
	assert.equal(preserved.patch.end_latitude, 33.4985);
	assert.equal(preserved.patch.end_longitude, -112.0685);

	// 2. Emptying override location clears its coordinates while keeping untouched end coordinates
	const cleared = buildOccurrencePatch(
		existingOccurrence,
		{
			startLocationName: '',
			startLocationAddress: ''
		},
		'America/Phoenix'
	);
	assert.equal(cleared.error, null);
	assert.ok(cleared.patch);
	assert.equal(cleared.patch.start_location_name, null);
	assert.equal(cleared.patch.start_location_address, null);
	assert.equal(cleared.patch.start_latitude, null);
	assert.equal(cleared.patch.start_longitude, null);
	assert.equal(cleared.patch.end_latitude, 33.4985);
	assert.equal(cleared.patch.end_longitude, -112.0685);
});

test('email reminders, SMS reminders, and calendar .ics include occurrence title_override and finish overrides', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const {
		buildRideReminderContext,
		buildRideSmsReminderBody,
		formatOccurrenceTitle,
		renderRideEmailTemplate
	} = await vite.ssrLoadModule('#lib/server/activities.js');
	const { buildIcsContent, eventLocation } = await vite.ssrLoadModule('#lib/calendar/links.js');

	const activity = {
		id: 'act-9',
		slug: 'tuesday-social-roll',
		title: 'Tuesday Social Roll',
		summary: 'Conversational neighborhood cruise.',
		description: 'Lights required after sunset.',
		timezone: 'America/Phoenix',
		start_location_name: 'Tempe Beach Park',
		start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
	};
	const rideDetails = {
		end_location_name: 'Tempe Beach Park',
		end_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		pace_notes: '12-14 mph',
		estimated_distance_miles: 14,
		waiver_required: false
	};
	const occurrence = {
		id: 'occ-99',
		starts_at: '2026-12-02T01:00:00.000Z',
		ends_at: '2026-12-02T03:00:00.000Z',
		status: 'scheduled',
		title_override: 'Solstice Glow Ride',
		start_location_name: 'Papago Park Ramada',
		start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
		end_location_name: 'Pedal Haus Brewery',
		end_location_address: '730 S Mill Ave, Tempe, AZ'
	};

	const reminderCtx = buildRideReminderContext({
		activity,
		rideDetails,
		occurrence,
		rsvp: { participant_name: 'Sam Cyclist' },
		rideUrl: 'https://3fp.org/ride/tuesday-social-roll'
	});
	assert.equal(reminderCtx.rideTitle, 'Solstice Glow Ride');
	assert.match(reminderCtx.startLocation, /Papago Park Ramada/);
	assert.match(reminderCtx.endLocation, /Pedal Haus Brewery/);
	assert.equal(reminderCtx.finishLine, 'Finish: Pedal Haus Brewery, 730 S Mill Ave, Tempe, AZ');

	// Default template without explicit {{finish_line}} automatically includes Finish line under {{start_location}}
	const renderedSubject = renderRideEmailTemplate('Tomorrow: {{ride_title}}', reminderCtx);
	const renderedBody = renderRideEmailTemplate(
		'Hi {{participant_name}},\n\nMeet at {{start_location}}.\n{{pace_line}}\nDetails: {{ride_url}}',
		reminderCtx
	);
	assert.equal(renderedSubject, 'Tomorrow: Solstice Glow Ride');
	assert.match(renderedBody, /Meet at Papago Park Ramada, 625 N Galvin Pkwy, Phoenix, AZ\./);
	assert.match(renderedBody, /Finish: Pedal Haus Brewery, 730 S Mill Ave, Tempe, AZ/);

	const smsBody = buildRideSmsReminderBody({
		activity,
		rideDetails,
		occurrence,
		when: 'Tue, Dec 1, 6:00 PM MST',
		detailsUrl: 'https://3fp.org/ride/tuesday-social-roll'
	});
	assert.match(smsBody, /Reminder for Solstice Glow Ride on Tue, Dec 1, 6:00 PM MST\./);
	assert.match(smsBody, /Meet: Papago Park Ramada\./);
	assert.match(smsBody, /Finish: Pedal Haus Brewery\./);

	// Calendar .ics export matches /api/calendar/rides/[slug] logic
	const finishLocation = eventLocation(
		occurrence.end_location_name || rideDetails.end_location_name,
		occurrence.end_location_address || rideDetails.end_location_address
	);
	const ics = buildIcsContent({
		uid: `ride-${activity.id}-${occurrence.id}@3fp.org`,
		title: formatOccurrenceTitle(activity, occurrence),
		start: occurrence.starts_at,
		end: occurrence.ends_at,
		location: eventLocation(occurrence.start_location_name, occurrence.start_location_address),
		description: [activity.summary, `Finish: ${finishLocation}`, activity.description].join('\n\n'),
		url: 'https://3fp.org/ride/tuesday-social-roll'
	});
	const unfoldedIcs = ics.replace(/\r\n /g, '');
	assert.match(unfoldedIcs, /SUMMARY:Solstice Glow Ride/);
	assert.match(unfoldedIcs, /Finish: Pedal Haus Brewery\\, 730 S Mill Ave\\, Tempe\\, AZ/);
});

test('roster helpers, RideEditor SSR, and template enforce active-first RSVPs, venue-zoned selects, and square Lane Lines tokens', async () => {
	const rsvps = [
		{
			id: 'rsvp-1',
			status: 'going',
			participantName: 'Alex Going',
			participantEmail: 'alex@3fp.org'
		},
		{
			id: 'rsvp-2',
			status: 'going',
			participantName: 'Alex Duplicate',
			participantEmail: 'alex@3fp.org'
		},
		{
			id: 'rsvp-3',
			status: 'going',
			participantName: 'Blair Going',
			participantEmail: 'blair@3fp.org'
		},
		{
			id: 'rsvp-4',
			status: 'cancelled',
			participantName: 'Casey Cancelled',
			participantEmail: 'casey@3fp.org'
		}
	];

	const partitioned = partitionOccurrenceRsvps(rsvps);
	assert.equal(partitioned.going.length, 3);
	assert.equal(partitioned.cancelled.length, 1);
	// Matches /api/rides/[rideId]/emails deduplicated active recipient count
	assert.equal(countActiveRsvpRecipients(rsvps), 2);

	assert.ok(vite, 'Vite server must be initialized');
	const { readFileSync } = await import('node:fs');
	const editorSource = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	// Roster filter tabs use aria-pressed, border-b-4, and surface-950 tags without rounded-* or preset-tonal-*
	const [, afterRosterHeading] = editorSource.split('Occurrence roster');
	const [rosterBlock] = (afterRosterHeading || '').split(
		"{#if manageMode && activeManageTab === 'email'}"
	);
	assert.ok(rosterBlock, 'Expected Occurrence roster markup');
	assert.match(rosterBlock, /aria-pressed=\{rosterStatusFilter === 'going'\}/);
	assert.match(rosterBlock, /aria-pressed=\{rosterStatusFilter === 'cancelled'\}/);
	assert.match(rosterBlock, /border-b-4/);
	assert.match(rosterBlock, /text-surface-950/);
	assert.doesNotMatch(rosterBlock, /\brounded-/);
	assert.doesNotMatch(rosterBlock, /\bpreset-tonal-/);

	// Inline occurrence geocoding controls exist for start and end overrides
	assert.match(editorSource, /geocodeOccurrence\('start'\)/);
	assert.match(editorSource, /geocodeOccurrence\('end'\)/);
	assert.match(editorSource, /rideDraftFingerprint\(buildPayload\(\)\)/);

	// Mobile layout contracts: no unlayered 2rem chip/btn-sm min-height override, 2x2 mobile tabs, and square sticky action bar
	assert.doesNotMatch(editorSource, /min-height:\s*2rem/);
	const [, afterActionBarId] = editorSource.split('id="ride-editor-action-bar"');
	const [actionBarBlock] = (afterActionBarId || '').split('<style>');
	assert.ok(actionBarBlock, 'Expected #ride-editor-action-bar markup');
	assert.match(actionBarBlock, /sticky bottom-0 z-20/);
	assert.match(actionBarBlock, /xl:hidden/);
	assert.doesNotMatch(actionBarBlock, /\bmd:mr-32\b/);
	assert.doesNotMatch(actionBarBlock, /\brounded-/);
	assert.doesNotMatch(actionBarBlock, /\bpreset-tonal-/);

	const { render } = await vite.ssrLoadModule('svelte/server');
	const { default: RideEditor } = await vite.ssrLoadModule(
		'/src/lib/components/ride/RideEditor.svelte'
	);

	const { body } = render(RideEditor, {
		props: {
			pageTitle: 'Manage Ride',
			manageMode: true,
			currentUser: { id: 'host-1', email: 'host@3fp.org' },
			initialRide: {
				activity: {
					id: 'ride-manage-1',
					slug: 'desert-sunrise',
					title: 'Desert Sunrise',
					status: 'published',
					timezone: 'America/Phoenix',
					starts_at: '2026-11-25T15:00:00.000Z',
					ends_at: '2026-11-25T17:00:00.000Z',
					start_location_name: 'Tempe Beach Park',
					host_user_id: 'host-1'
				},
				rideDetails: {
					participant_visibility: 'public',
					is_no_drop: true
				},
				recurrenceRule: {
					frequency: 'weekly',
					interval_count: 1,
					by_weekdays: [3],
					starts_on: '2026-11-25'
				},
				hosts: [{ userId: 'cohost-1', profile: { fullName: 'Jordan CoHost', email: 'j@3fp.org' } }],
				occurrences: [
					{
						id: 'occ-future-1',
						status: 'scheduled',
						starts_at: '2026-12-02T15:00:00.000Z',
						ends_at: '2026-12-02T17:00:00.000Z',
						timezone: 'America/Phoenix',
						title_override: 'Sunrise Cocoa Edition',
						rsvps
					}
				]
			}
		}
	});

	const doc = parseDocument(body);
	const manageTabButtons = findElements(doc, (el) => el.name === 'button').map((el) =>
		getTextContent(el).trim()
	);
	assert.ok(manageTabButtons.some((label) => label.includes('Series Details')));
	assert.ok(manageTabButtons.some((label) => label.includes('Hosts and Participants')));
	assert.ok(manageTabButtons.some((label) => label.includes('Email Participants')));
	assert.ok(manageTabButtons.some((label) => label.includes('Edit One Occurrence')));

	const asides = findElements(doc, (el) => el.name === 'aside');
	assert.equal(asides.length, 1);
	assert.equal(asides[0].attribs?.['aria-label'], 'Ride Muse');

	const manageTabGroup = findElements(
		doc,
		(el) => el.attribs?.['aria-label'] === 'Ride management sections'
	)[0];
	assert.ok(manageTabGroup, 'Expected Ride management sections group');
	assert.match(manageTabGroup.attribs?.class || '', /\bgrid-cols-2\b/);
	assert.match(manageTabGroup.attribs?.class || '', /\bsm:flex\b/);

	const contactIdx = body.indexOf('>Contact</h2>');
	const bottomSaveIdx = body.indexOf('Ready to update this ride?');
	const deleteIdx = body.indexOf('Delete this ride series');
	const asideIdx = body.indexOf('aria-label="Ride Muse"');
	const stickyBarIdx = body.indexOf('id="ride-editor-action-bar"');
	assert.ok(contactIdx > 0, 'Expected Contact heading in SSR output');
	assert.ok(contactIdx < bottomSaveIdx, 'Expected Contact above desktop bottom save card');
	assert.ok(bottomSaveIdx < deleteIdx, 'Expected desktop bottom save card above Delete card');
	assert.ok(deleteIdx < asideIdx, 'Expected Contact and Delete before Ride Muse aside');
	assert.ok(asideIdx < stickyBarIdx, 'Expected #ride-editor-action-bar after the grid');
});

/**
 * @param {any} t
 * @returns {Promise<import('playwright').Browser | null>}
 */
async function launchChromiumForRideEditor(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-dev-shm-usage',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND, MAP i.pravatar.cc ~NOTFOUND'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const pwDirs = [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			join(homedir(), '.cache/ms-playwright'),
			'/home/jules/.cache/ms-playwright',
			'/opt/ms-playwright'
		].filter((dir) => typeof dir === 'string' && dir.length > 0);
		/** @type {string[]} */
		const candidates = [];
		for (const dir of pwDirs) {
			candidates.push(
				join(
					/** @type {string} */ (dir),
					'chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell'
				)
			);
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for RideEditor mobile layout test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

test('Playwright 360x800 and 375x667 verify stacked RideEditor inputs, 44px touch targets across 43 chips and Remove, 2x2 tabs, Contact order, and sticky save bar', async (t) => {
	const browser = await launchChromiumForRideEditor(t);
	if (!browser) return;

	const difficultyLevels = [
		{ id: 'diff-1', slug: 'easy', name: 'Easy' },
		{ id: 'diff-2', slug: 'casual', name: 'Casual' },
		{ id: 'diff-3', slug: 'moderate', name: 'Moderate' },
		{ id: 'diff-4', slug: 'spirited', name: 'Spirited' },
		{ id: 'diff-5', slug: 'challenging', name: 'Challenging' }
	];
	const disciplines = [
		{ id: 'disc-1', slug: 'road', name: 'Road' },
		{ id: 'disc-2', slug: 'gravel', name: 'Gravel' },
		{ id: 'disc-3', slug: 'mountain', name: 'Mountain' },
		{ id: 'disc-4', slug: 'commuter', name: 'Commuter' },
		{ id: 'disc-5', slug: 'social', name: 'Social' },
		{ id: 'disc-6', slug: 'family', name: 'Family' },
		{ id: 'disc-7', slug: 'cargo', name: 'Cargo' },
		{ id: 'disc-8', slug: 'adaptive', name: 'Adaptive' },
		{ id: 'disc-9', slug: 'bikepacking', name: 'Bikepacking' },
		{ id: 'disc-10', slug: 'cyclocross', name: 'Cyclocross' },
		{ id: 'disc-11', slug: 'fixed-gear', name: 'Fixed Gear' }
	];

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'http://127.0.0.1';
			export const PUBLIC_MAPTILER_API_KEY = '';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'http://127.0.0.1';
			export const PUBLIC_MAPTILER_API_KEY = '';
		`,
		'$app/navigation': `
			export const goto = async (url, opts) => {
				const win = /** @type {any} */ (window);
				win.__NAVIGATIONS = win.__NAVIGATIONS || [];
				win.__NAVIGATIONS.push({ url: String(url), opts });
			};
			export const beforeNavigate = () => {};
			export const afterNavigate = () => {};
			export const onNavigate = () => {};
			export const replaceState = () => {};
			export const pushState = () => {};
			export const invalidate = async () => {};
			export const refreshAll = async () => {};
			export const invalidateAll = async () => {};
			export const preloadData = async () => {};
			export const preloadCode = async () => {};
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				},
				params: {},
				data: {}
			};
		`,
		'virtual:ride-editor-mobile-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';

			mount(RideEditor, {
				target: document.getElementById('app'),
				props: window.__FIXTURE_PROPS
			});
			window.__TEST_READY = true;
		`
	};

	const mobileCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-editor-mobile-'));
	/** @type {import('http').Server | null} */
	let server = null;

	try {
		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: mobileCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'ride-editor-mobile-virtuals',
					resolveId(id) {
						if (id in virtualModules) return `\0${id}`;
						return null;
					},
					load(id) {
						if (id.startsWith('\0')) {
							const key = id.slice(1);
							if (key in virtualModules) return virtualModules[key];
						}
						return null;
					}
				},
				tailwindcss(),
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-editor-mobile-harness',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult[0].output
			: 'output' in buildResult
				? buildResult.output
				: [];
		let harnessJs = '';
		let harnessCss = '';
		for (const item of outputs) {
			if (item.type === 'chunk' && item.fileName === 'harness.js') {
				harnessJs = item.code;
			} else if (item.type === 'asset' && item.fileName === 'harness.css') {
				harnessCss =
					typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
			}
		}
		assert.ok(harnessJs, 'Expected harness.js build output');
		assert.ok(harnessCss, 'Expected harness.css build output');

		/** @type {Map<string, any>} */
		const fixtures = new Map();
		/** @type {any[]} */
		const savedPayloads = [];

		fixtures.set('new', {
			pageTitle: 'Create a Ride',
			pageDescription: 'Build a public ride page with RSVP and recurring schedules.',
			manageMode: false,
			difficultyLevels,
			disciplines,
			hostGroups: [],
			currentUser: { id: 'host-1', email: 'host@3fp.org' },
			currentProfile: { email: 'host@3fp.org', phone: '602-555-0144' }
		});

		fixtures.set('manage', {
			pageTitle: 'Manage Desert Sunrise',
			pageDescription: 'Edit the series, tune reminders, and keep riders informed.',
			manageMode: true,
			difficultyLevels,
			disciplines,
			hostGroups: [],
			currentUser: { id: 'host-1', email: 'host@3fp.org' },
			initialRide: {
				activity: {
					id: 'ride-manage-mobile-1',
					slug: 'desert-sunrise',
					title: 'Desert Sunrise',
					status: 'published',
					timezone: 'America/Phoenix',
					starts_at: '2026-11-25T15:00:00.000Z',
					ends_at: '2026-11-25T17:00:00.000Z',
					start_location_name: 'Tempe Beach Park',
					start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
					start_latitude: 33.4305,
					start_longitude: -111.9431,
					contact_email: 'host@3fp.org',
					contact_phone: '480-555-0199',
					host_user_id: 'host-1'
				},
				rideDetails: {
					participant_visibility: 'public',
					is_no_drop: true,
					end_location_name: 'Papago Park',
					end_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
					end_latitude: 33.4555,
					end_longitude: -111.9486,
					external_event_url: 'https://www.meetup.com/3fp-desert-sunrise/',
					external_organizer_name: '3FP Desert Crew'
				},
				recurrenceRule: {
					frequency: 'monthly',
					interval_count: 1,
					by_weekdays: [6],
					by_set_positions: [1],
					starts_on: '2026-11-25'
				},
				hosts: [
					{
						userId: 'cohost-1',
						profile: { fullName: 'Jordan CoHost', email: 'jordan.cohost@3fp.org' }
					}
				],
				occurrences: [
					{
						id: 'occ-mobile-1',
						status: 'scheduled',
						starts_at: '2026-12-05T15:00:00.000Z',
						ends_at: '2026-12-05T17:00:00.000Z',
						timezone: 'America/Phoenix',
						title_override: 'First Saturday Roll',
						start_location_name: 'Tempe Beach Park',
						start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
						start_latitude: 33.4305,
						start_longitude: -111.9431,
						end_location_name: 'Papago Park',
						end_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
						end_latitude: 33.4555,
						end_longitude: -111.9486,
						rsvps: []
					}
				]
			}
		});

		server = http.createServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/harness.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(harnessJs);
				return;
			}
			if (url.pathname === '/harness.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(harnessCss);
				return;
			}
			if (url.pathname.startsWith('/api/rides')) {
				/** @type {Buffer[]} */
				const chunks = [];
				req.on('data', (chunk) => chunks.push(chunk));
				req.on('end', () => {
					const raw = Buffer.concat(chunks).toString('utf8');
					const parsed = raw ? JSON.parse(raw) : {};
					savedPayloads.push({ method: req.method, pathname: url.pathname, body: parsed });
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(
						JSON.stringify({
							data: {
								activity: {
									id: 'ride-manage-mobile-1',
									slug: 'desert-sunrise',
									title: parsed?.activity?.title || 'Desert Sunrise'
								}
							}
						})
					);
				});
				return;
			}
			if (url.pathname.startsWith('/api/')) {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: {} }));
				return;
			}
			const mode = url.searchParams.get('mode') || 'new';
			const serialized = JSON.stringify(fixtures.get(mode) || fixtures.get('new')).replace(
				/</g,
				'\\u003c'
			);
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html>
<html lang="en" class="dark" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/harness.css" />
</head>
<body style="margin:0">
	<div class="app-shell min-h-dvh">
		<header class="app-header sticky top-0 z-30 flex items-center justify-end p-2">
			<div class="assistant-lane-root relative" style="width:72px;height:36px"></div>
		</header>
		<main id="main-content" tabindex="-1" class="min-w-0 p-4">
			<div id="app"></div>
		</main>
	</div>
	<script>window.__FIXTURE_PROPS = ${serialized};</script>
	<script type="module" src="/harness.js"></script>
</body>
</html>`);
		});

		await new Promise((resolveListen) => {
			/** @type {import('http').Server} */ (server).listen(0, '127.0.0.1', () =>
				resolveListen(undefined)
			);
		});
		const addr = server.address();
		const port = typeof addr === 'object' && addr ? addr.port : 0;
		const origin = `http://127.0.0.1:${port}`;

		for (const viewport of [
			{ width: 360, height: 800 },
			{ width: 375, height: 667 }
		]) {
			const context = await browser.newContext({
				viewport,
				hasTouch: true,
				isMobile: true
			});
			const page = await context.newPage();

			// ── A. /ride/new mode on mobile viewport ──
			await page.goto(`${origin}/ride/new?mode=new`, { waitUntil: 'domcontentloaded' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			await page.locator('#ride-external-event-url').fill('https://www.bikereg.com/sunrise-loop');
			await page.locator('#ride-external-organizer-name').fill('Tempe Morning Riders');
			await page.getByLabel('Recurring ride').check();
			await page.getByLabel('Pattern').selectOption('monthly');

			const newRideMetrics = await page.evaluate(() => {
				const vw = window.innerWidth;
				const vh = window.innerHeight;
				const docScrollWidth = document.documentElement.scrollWidth;

				/** @param {Element | null} el */
				const measureRow = (el) => {
					if (!el || !el.parentElement) return null;
					const inputRect = el.getBoundingClientRect();
					const rowRect = el.parentElement.getBoundingClientRect();
					const btn = el.parentElement.querySelector('button');
					const btnRect = btn ? btn.getBoundingClientRect() : null;
					return {
						inputWidth: inputRect.width,
						inputHeight: inputRect.height,
						rowWidth: rowRect.width,
						stackedAboveButton: btnRect ? btnRect.top >= inputRect.bottom - 1 : false,
						buttonHeight: btnRect ? btnRect.height : 0
					};
				};

				const extUrl = measureRow(document.getElementById('ride-external-event-url'));
				const extOrg = measureRow(document.getElementById('ride-external-organizer-name'));
				const startAddrInput = document.querySelector('input[placeholder="123 Main St, City, ST"]');
				const endAddrInput = document.querySelector('input[placeholder="Optional finish address"]');
				const startAddr = measureRow(startAddrInput);
				const endAddr = measureRow(endAddrInput);

				const chips = Array.from(document.querySelectorAll('#main-content button.chip'));
				const undersizedChips = chips
					.map((chip) => {
						const rect = chip.getBoundingClientRect();
						return {
							label: (chip.textContent || '').trim(),
							width: Math.round(rect.width * 10) / 10,
							height: Math.round(rect.height * 10) / 10
						};
					})
					.filter((item) => item.height < 43.5 || item.width < 43.5);

				const actionBar = document.getElementById('ride-editor-action-bar');
				const actionRect = actionBar ? actionBar.getBoundingClientRect() : null;
				const actionBtn = actionBar ? actionBar.querySelector('button') : null;
				const actionBtnRect = actionBtn ? actionBtn.getBoundingClientRect() : null;

				const desktopSaveHeading = Array.from(document.querySelectorAll('h2')).find((h) =>
					(h.textContent || '').includes('Ready to publish this ride?')
				);
				const desktopSaveSection = desktopSaveHeading?.closest('section') ?? null;
				const desktopSaveDisplay = desktopSaveSection
					? getComputedStyle(desktopSaveSection).display
					: null;

				const contactHeading = Array.from(document.querySelectorAll('h2')).find(
					(h) => (h.textContent || '').trim() === 'Contact'
				);
				const contactSection = contactHeading?.closest('section') ?? null;
				const aside = document.querySelector('aside[aria-label="Ride Muse"]');
				const contactRect = contactSection ? contactSection.getBoundingClientRect() : null;
				const asideRect = aside ? aside.getBoundingClientRect() : null;

				return {
					vw,
					vh,
					docScrollWidth,
					extUrl,
					extOrg,
					startAddr,
					endAddr,
					chipCount: chips.length,
					undersizedChips,
					actionBottomDelta: actionRect ? Math.abs(actionRect.bottom - vh) : 999,
					actionBtnHeight: actionBtnRect ? actionBtnRect.height : 0,
					desktopSaveDisplay,
					contactAboveAside:
						contactRect && asideRect ? contactRect.bottom <= asideRect.top + 1 : false
				};
			});

			assert.ok(
				newRideMetrics.docScrollWidth <= viewport.width,
				`Expected zero horizontal overflow on /ride/new at ${viewport.width}x${viewport.height}, got ${newRideMetrics.docScrollWidth}`
			);
			for (const [name, row] of Object.entries({
				extUrl: newRideMetrics.extUrl,
				extOrg: newRideMetrics.extOrg,
				startAddr: newRideMetrics.startAddr,
				endAddr: newRideMetrics.endAddr
			})) {
				assert.ok(row, `Expected ${name} row at ${viewport.width}x${viewport.height}`);
				assert.ok(
					Math.abs(row.inputWidth - row.rowWidth) <= 1.5 && row.inputWidth >= 240,
					`Expected ${name} input to span full row width at ${viewport.width}px, got ${row.inputWidth}/${row.rowWidth}`
				);
				assert.equal(
					row.stackedAboveButton,
					true,
					`Expected ${name} input to stack above its button at ${viewport.width}px`
				);
				assert.ok(row.inputHeight >= 43.5, `Expected ${name} input >= 44px tall`);
				assert.ok(row.buttonHeight >= 43.5, `Expected ${name} button >= 44px tall`);
			}
			assert.equal(
				newRideMetrics.chipCount,
				43,
				`Expected 43 rendered button.chip controls at ${viewport.width}x${viewport.height}`
			);
			assert.deepEqual(
				newRideMetrics.undersizedChips,
				[],
				`Expected all 43 chips >= 44x44px at ${viewport.width}x${viewport.height}`
			);
			assert.ok(
				newRideMetrics.actionBottomDelta <= 1.5,
				`Expected #ride-editor-action-bar pinned to bottom at ${viewport.width}x${viewport.height}, delta=${newRideMetrics.actionBottomDelta}`
			);
			assert.ok(newRideMetrics.actionBtnHeight >= 43.5);
			assert.equal(newRideMetrics.desktopSaveDisplay, 'none');
			assert.equal(newRideMetrics.contactAboveAside, true);

			if (process.env.RIDE_EDITOR_SCREENSHOT_DIR) {
				await page.locator('#ride-external-event-url').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: resolve(
						process.env.RIDE_EDITOR_SCREENSHOT_DIR,
						`ride-new-external-rows-${viewport.width}x${viewport.height}.png`
					)
				});
				await page.getByRole('group', { name: 'Riding disciplines' }).scrollIntoViewIfNeeded();
				await page.screenshot({
					path: resolve(
						process.env.RIDE_EDITOR_SCREENSHOT_DIR,
						`ride-new-chips-${viewport.width}x${viewport.height}.png`
					)
				});
			}

			// ── B. /ride/[slug]/manage mode on mobile viewport ──
			await page.goto(`${origin}/ride/desert-sunrise/manage?mode=manage`, {
				waitUntil: 'domcontentloaded'
			});
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
			if (process.env.RIDE_EDITOR_SCREENSHOT_DIR) {
				await page.screenshot({
					path: resolve(
						process.env.RIDE_EDITOR_SCREENSHOT_DIR,
						`ride-manage-tabs-${viewport.width}x${viewport.height}.png`
					)
				});
			}

			// Scroll mid-form to confirm sticky bar remains pinned while editing Contact
			await page.evaluate(() => window.scrollTo(0, 1400));
			const manageDetailsMetrics = await page.evaluate(() => {
				const vw = window.innerWidth;
				const vh = window.innerHeight;
				const docScrollWidth = document.documentElement.scrollWidth;

				const tabGroup = document.querySelector('[aria-label="Ride management sections"]');
				const tabGroupRect = tabGroup ? tabGroup.getBoundingClientRect() : null;
				const tabRects = tabGroup
					? Array.from(tabGroup.querySelectorAll('button')).map((btn) => {
							const r = btn.getBoundingClientRect();
							return {
								text: (btn.textContent || '').trim(),
								top: Math.round(r.top * 10) / 10,
								bottom: Math.round(r.bottom * 10) / 10,
								left: Math.round(r.left * 10) / 10,
								right: Math.round(r.right * 10) / 10,
								height: Math.round(r.height * 10) / 10
							};
						})
					: [];

				const contactHeading = Array.from(document.querySelectorAll('h2')).find(
					(h) => (h.textContent || '').trim() === 'Contact'
				);
				const deleteHeading = Array.from(document.querySelectorAll('h2')).find((h) =>
					(h.textContent || '').includes('Delete this ride series')
				);
				const contactSection = contactHeading?.closest('section') ?? null;
				const deleteSection = deleteHeading?.closest('section') ?? null;
				const aside = document.querySelector('aside[aria-label="Ride Muse"]');
				const actionBar = document.getElementById('ride-editor-action-bar');

				const contactRect = contactSection ? contactSection.getBoundingClientRect() : null;
				const deleteRect = deleteSection ? deleteSection.getBoundingClientRect() : null;
				const asideRect = aside ? aside.getBoundingClientRect() : null;
				const actionRect = actionBar ? actionBar.getBoundingClientRect() : null;

				return {
					vw,
					vh,
					docScrollWidth,
					tabGroupHeight: tabGroupRect ? tabGroupRect.height : 999,
					tabRects,
					contactBeforeDelete:
						contactRect && deleteRect ? contactRect.bottom <= deleteRect.top + 1 : false,
					deleteBeforeAside:
						deleteRect && asideRect ? deleteRect.bottom <= asideRect.top + 1 : false,
					actionBottomDelta: actionRect ? Math.abs(actionRect.bottom - vh) : 999
				};
			});

			assert.ok(manageDetailsMetrics.docScrollWidth <= viewport.width);
			assert.equal(manageDetailsMetrics.tabRects.length, 4);
			// Verify 2x2 grid geometry: row 1 (tabs 0 & 1), row 2 (tabs 2 & 3), total height halved (~92-112px vs 191px)
			assert.ok(
				Math.abs(manageDetailsMetrics.tabRects[0].top - manageDetailsMetrics.tabRects[1].top) <= 1
			);
			assert.ok(manageDetailsMetrics.tabRects[1].left > manageDetailsMetrics.tabRects[0].right);
			assert.ok(
				Math.abs(manageDetailsMetrics.tabRects[2].top - manageDetailsMetrics.tabRects[3].top) <= 1
			);
			assert.ok(manageDetailsMetrics.tabRects[3].left > manageDetailsMetrics.tabRects[2].right);
			assert.ok(manageDetailsMetrics.tabRects[2].top > manageDetailsMetrics.tabRects[0].bottom);
			assert.ok(
				manageDetailsMetrics.tabGroupHeight <= 125,
				`Expected 2x2 mobile tab group <= 125px tall at ${viewport.width}px, got ${manageDetailsMetrics.tabGroupHeight}`
			);
			for (const tab of manageDetailsMetrics.tabRects) {
				assert.ok(tab.height >= 43.5, `Expected tab "${tab.text}" >= 44px tall`);
			}
			assert.equal(manageDetailsMetrics.contactBeforeDelete, true);
			assert.equal(manageDetailsMetrics.deleteBeforeAside, true);
			assert.ok(manageDetailsMetrics.actionBottomDelta <= 1.5);

			// Switch to Hosts and Participants tab: action bar gated off, co-host input stacked, Remove >= 44px
			await page.getByRole('button', { name: 'Hosts and Participants' }).click();
			assert.equal(await page.locator('#ride-editor-action-bar').count(), 0);
			const hostsMetrics = await page.evaluate(() => {
				const docScrollWidth = document.documentElement.scrollWidth;
				const cohostInput = document.querySelector('input[placeholder="cohost@example.com"]');
				const row = cohostInput?.parentElement ?? null;
				const addBtn = row?.querySelector('button') ?? null;
				const removeBtn = Array.from(document.querySelectorAll('button.btn-sm')).find((btn) =>
					/^Remove\b/.test((btn.textContent || '').trim())
				);
				const inputRect = cohostInput ? cohostInput.getBoundingClientRect() : null;
				const rowRect = row ? row.getBoundingClientRect() : null;
				const addRect = addBtn ? addBtn.getBoundingClientRect() : null;
				const removeRect = removeBtn ? removeBtn.getBoundingClientRect() : null;
				return {
					docScrollWidth,
					inputWidth: inputRect ? inputRect.width : 0,
					rowWidth: rowRect ? rowRect.width : 0,
					stackedAboveAdd: inputRect && addRect ? addRect.top >= inputRect.bottom - 1 : false,
					removeWidth: removeRect ? removeRect.width : 0,
					removeHeight: removeRect ? removeRect.height : 0
				};
			});
			assert.ok(hostsMetrics.docScrollWidth <= viewport.width);
			assert.ok(
				Math.abs(hostsMetrics.inputWidth - hostsMetrics.rowWidth) <= 1.5 &&
					hostsMetrics.inputWidth >= 240
			);
			assert.equal(hostsMetrics.stackedAboveAdd, true);
			assert.ok(
				hostsMetrics.removeHeight >= 43.5 && hostsMetrics.removeWidth >= 43.5,
				`Expected co-host Remove button >= 44x44px, got ${hostsMetrics.removeWidth}x${hostsMetrics.removeHeight}`
			);

			// Switch to Email Participants tab: action bar remains gated off
			await page.getByRole('button', { name: 'Email Participants' }).click();
			assert.equal(await page.locator('#ride-editor-action-bar').count(), 0);

			// Switch to Edit One Occurrence tab: action bar gated off, override address rows stack full width
			await page.getByRole('button', { name: 'Edit One Occurrence' }).click();
			assert.equal(await page.locator('#ride-editor-action-bar').count(), 0);
			await page.getByLabel('Occurrence').selectOption('occ-mobile-1');
			const occurrenceMetrics = await page.evaluate(() => {
				const docScrollWidth = document.documentElement.scrollWidth;
				const labels = Array.from(document.querySelectorAll('label'));
				/** @param {string} labelText */
				const measureOverride = (labelText) => {
					const label = labels.find((el) => (el.textContent || '').includes(labelText));
					const control =
						label?.control ?? (label?.htmlFor ? document.getElementById(label.htmlFor) : null);
					const input = control instanceof HTMLInputElement ? control : null;
					const row = input?.parentElement ?? null;
					const btn = row?.querySelector('button') ?? null;
					if (!input || !row || !btn) return null;
					const inputRect = input.getBoundingClientRect();
					const rowRect = row.getBoundingClientRect();
					const btnRect = btn.getBoundingClientRect();
					return {
						inputWidth: inputRect.width,
						rowWidth: rowRect.width,
						stacked: btnRect.top >= inputRect.bottom - 1,
						btnHeight: btnRect.height
					};
				};
				return {
					docScrollWidth,
					startOverride: measureOverride('Start address override'),
					endOverride: measureOverride('End address override')
				};
			});
			assert.ok(occurrenceMetrics.docScrollWidth <= viewport.width);
			for (const [name, row] of Object.entries({
				startOverride: occurrenceMetrics.startOverride,
				endOverride: occurrenceMetrics.endOverride
			})) {
				assert.ok(row, `Expected ${name} row`);
				assert.ok(Math.abs(row.inputWidth - row.rowWidth) <= 1.5 && row.inputWidth >= 240);
				assert.equal(row.stacked, true);
				assert.ok(row.btnHeight >= 43.5);
			}

			// Return to Series Details, edit Contact fields, and save via sticky #ride-editor-action-bar
			await page.getByRole('button', { name: 'Series Details' }).click();
			await page.getByLabel('Reply-to email').fill('mobile-host@3fp.org');
			await page.getByLabel('Phone').fill('602-555-0188');
			if (process.env.RIDE_EDITOR_SCREENSHOT_DIR) {
				await page.getByLabel('Reply-to email').scrollIntoViewIfNeeded();
				await page.screenshot({
					path: resolve(
						process.env.RIDE_EDITOR_SCREENSHOT_DIR,
						`ride-manage-contact-sticky-${viewport.width}x${viewport.height}.png`
					)
				});
			}
			const beforeCount = savedPayloads.length;
			await page.locator('#ride-editor-action-bar button').click();
			await page.waitForFunction((expected) => {
				const win = /** @type {any} */ (window);
				return (win.__NAVIGATIONS?.length ?? 0) >= expected;
			}, 1);
			assert.equal(savedPayloads.length, beforeCount + 1);
			const latestSave = savedPayloads[savedPayloads.length - 1];
			assert.equal(latestSave.method, 'PUT');
			assert.equal(latestSave.body.contactEmail, 'mobile-host@3fp.org');
			assert.equal(latestSave.body.contactPhone, '602-555-0188');

			await context.close();
		}

		// ── C. Tablet (768x1024) full-width sticky bar & Desktop (1280x800) sticky-rail switch ──
		const responsiveContext = await browser.newContext({ viewport: { width: 768, height: 1024 } });
		const responsivePage = await responsiveContext.newPage();
		await responsivePage.goto(`${origin}/ride/desert-sunrise/manage?mode=manage`, {
			waitUntil: 'domcontentloaded'
		});
		await responsivePage.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		const tabletLayout = await responsivePage.evaluate(() => {
			const actionBar = document.getElementById('ride-editor-action-bar');
			const assistant = document.querySelector('.app-header .assistant-lane-root');
			const mainEl = document.getElementById('main-content');
			if (!actionBar || !assistant || !mainEl) return null;
			const actionRect = actionBar.getBoundingClientRect();
			const assistantRect = assistant.getBoundingClientRect();
			const mainStyle = getComputedStyle(mainEl);
			const expectedWidth =
				mainEl.getBoundingClientRect().width -
				parseFloat(mainStyle.paddingLeft) -
				parseFloat(mainStyle.paddingRight);
			return {
				actionDisplay: getComputedStyle(actionBar).display,
				actionWidth: actionRect.width,
				expectedWidth,
				actionTop: actionRect.top,
				assistantBottom: assistantRect.bottom
			};
		});
		assert.ok(tabletLayout, 'Expected action bar and header-docked assistant root at 768x1024');
		assert.equal(tabletLayout.actionDisplay, 'block');
		assert.ok(
			Math.abs(tabletLayout.actionWidth - tabletLayout.expectedWidth) <= 2,
			`Expected #ride-editor-action-bar to span full container width at 768x1024 (${tabletLayout.actionWidth} vs ${tabletLayout.expectedWidth})`
		);
		assert.ok(
			tabletLayout.actionTop >= tabletLayout.assistantBottom,
			`Expected #ride-editor-action-bar below header-docked assistant (${tabletLayout.actionTop} >= ${tabletLayout.assistantBottom})`
		);

		await responsivePage.setViewportSize({ width: 1280, height: 800 });
		const desktopState = await responsivePage.evaluate(() => {
			const actionBar = document.getElementById('ride-editor-action-bar');
			const desktopSaveHeading = Array.from(document.querySelectorAll('h2')).find((h) =>
				(h.textContent || '').includes('Ready to update this ride?')
			);
			const desktopSaveSection = desktopSaveHeading?.closest('section') ?? null;
			return {
				actionBarDisplay: actionBar ? getComputedStyle(actionBar).display : null,
				desktopSaveDisplay: desktopSaveSection ? getComputedStyle(desktopSaveSection).display : null
			};
		});
		assert.equal(desktopState.actionBarDisplay, 'none');
		assert.equal(desktopState.desktopSaveDisplay, 'block');

		await responsiveContext.close();
	} finally {
		if (server) {
			/** @type {import('http').Server} */ (server).closeAllConnections?.();
			await new Promise((resolveClose) =>
				/** @type {import('http').Server} */ (server).close(() => resolveClose(undefined))
			);
		}
		await browser.close();
		rmSync(mobileCacheDir, { recursive: true, force: true });
	}
});

test('rideMutations computes recurrence starts_on and cutoffStart in venue timezone and omits hostIds when unspecified', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { buildRideRecurrenceRule, finalizeRideMutation } = await vite.ssrLoadModule(
		'#lib/server/rideMutations.js'
	);

	// Evening ride at 6:00 PM America/Phoenix (UTC next day 01:00Z) keeps local starts_on date
	const createRule = buildRideRecurrenceRule({
		activityEventId: 'ride-tz-1',
		recurrence: {
			enabled: true,
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [2],
			by_set_positions: null,
			until_on: '2026-11-24'
		},
		startsAt: '2026-11-04T01:00:00.000Z',
		timezone: 'America/Phoenix',
		nowIso: '2026-11-01T00:00:00.000Z'
	});
	assert.equal(createRule?.starts_on, '2026-11-03');

	// Offset-free cutoffStart in America/Phoenix normalizes to venue civil date and UTC instant
	/** @type {any[]} */
	const upsertedRules = [];
	/** @type {any[]} */
	const relationCalls = [];
	/** @type {any[]} */
	const syncCalls = [];
	/** @type {any} */
	const mockWriteDb = {
		from(/** @type {string} */ table) {
			return {
				delete() {
					return {
						eq() {
							return Promise.resolve({ error: null });
						}
					};
				},
				insert() {
					return Promise.resolve({ error: null });
				},
				upsert(/** @type {any} */ row) {
					if (table === 'activity_recurrence_rules') {
						upsertedRules.push(row);
					}
					return Promise.resolve({ error: null });
				}
			};
		}
	};

	const response = await finalizeRideMutation(
		{
			mode: 'update',
			order: 'update',
			writeClient: mockWriteDb,
			supabase: mockWriteDb,
			serviceSupabase: null,
			user: { id: 'cohost-1' },
			activityEventId: 'ride-tz-1',
			slug: 'tuesday-sunset-loop',
			nowIso: '2026-11-01T00:00:00.000Z',
			prepared: {
				payload: {
					activity: {
						timezone: 'America/Phoenix',
						host_group_id: null
					},
					recurrence: {
						enabled: true,
						frequency: 'weekly',
						interval_count: 1,
						by_weekdays: [2],
						by_set_positions: null,
						until_on: '2026-11-24'
					},
					exclusions: [],
					difficultyLevelIds: [],
					ridingDisciplineIds: [],
					emailTemplates: []
				},
				sponsorshipGroupId: null,
				sponsorshipMessage: '',
				cancelPendingSponsorship: false
			},
			scheduleActivity: {
				id: 'ride-tz-1',
				timezone: 'America/Phoenix',
				starts_at: '2026-11-04T01:00:00.000Z',
				ends_at: '2026-11-04T03:00:00.000Z'
			},
			cutoffStart: '2026-11-10T18:00',
			hostIds: undefined
		},
		{
			async upsertActivityRelations(_db, _id, opts = {}) {
				relationCalls.push(opts);
			},
			async syncActivityOccurrences(_db, _id, _schedule, opts) {
				syncCalls.push(opts);
			},
			async refreshActivityNextOccurrence() {},
			async loadRideBySlug() {
				return /** @type {any} */ ({ activity: { slug: 'tuesday-sunset-loop' } });
			}
		}
	);

	assert.equal(response.status, 200);
	assert.equal(upsertedRules.length, 1);
	assert.equal(upsertedRules[0].starts_on, '2026-11-10');
	assert.equal(relationCalls.length, 1);
	assert.equal(Object.hasOwn(relationCalls[0], 'hostIds'), false);
	assert.deepEqual(syncCalls, [
		{
			cutoffStart: '2026-11-11T01:00:00.000Z',
			timezone: 'America/Phoenix'
		}
	]);
});

function findEditorTestChromium() {
	/** @type {string[]} */
	const candidates = [];
	const baseDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH || '',
		join(homedir(), '.cache/ms-playwright')
	].filter(Boolean);
	for (const baseDir of baseDirs) {
		if (!existsSync(baseDir)) continue;
		for (const entry of readdirSync(baseDir).sort().reverse()) {
			if (entry.startsWith('chromium_headless_shell-')) {
				candidates.push(
					join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
				);
			} else if (entry.startsWith('chromium-')) {
				candidates.push(join(baseDir, entry, 'chrome-linux64/chrome'));
				candidates.push(join(baseDir, entry, 'chrome-linux/chrome'));
			}
		}
	}
	return [
		...candidates,
		'/usr/bin/google-chrome',
		'/usr/bin/google-chrome-stable',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser'
	].find((p) => existsSync(p));
}

test('RideEditor skips finish geocoding when endLocationAddress is blank and rejects finish matches >500km from start on series and occurrence saves', async (t) => {
	let browser = null;
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		browser = await chromium.launch({ headless: true, args });
	} catch {
		const executablePath = findEditorTestChromium();
		if (executablePath) {
			browser = await chromium.launch({ headless: true, executablePath, args });
		}
	}
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-editor-geocode-'));
	/** @type {Record<string, string>} */
	const editorVirtuals = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/tip-ride-2/manage'),
				params: { slug: 'tip-ride-2' },
				data: {}
			};
		`,
		'$app/env': `export const browser = true; export const dev = false;`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `export const browser = true; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/navigation': `
			export const beforeNavigate = () => {};
			export const goto = async () => {};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
		`,
		'virtual:RideEditorGeocodeHost.svelte': `
			<script>
				import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
				import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';
				let { propsData } = $props();
				const assistantContext = setAssistantContext();
				assistantContext.setPathname('/ride/tip-ride-2/manage');
			</script>
			<RideEditor {...propsData} />
		`,
		'virtual:ride-editor-geocode-entry': `
			import { mount } from 'svelte';
			import Host from 'virtual:RideEditorGeocodeHost.svelte';
			mount(Host, {
				target: document.getElementById('app'),
				props: { propsData: window.__EDITOR_PROPS }
			});
			window.__EDITOR_MOUNTED = true;
		`
	};

	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: { alias: { '#lib': resolve(ROOT_DIR, 'src/lib') } },
			plugins: [
				{
					name: 'ride-editor-geocode-virtuals',
					resolveId(id) {
						return id in editorVirtuals ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in editorVirtuals
							? editorVirtuals[id.slice(1)]
							: null;
					}
				},
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-editor-geocode-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-editor-geocode.js',
						assetFileNames: 'ride-editor-geocode.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk');
		assert.ok(jsChunk, 'Expected RideEditor client bundle');

		/** @type {string[]} */
		const geocodeQueries = [];
		/** @type {Array<Record<string, any>>} */
		const savedSeriesPayloads = [];
		/** @type {Array<Record<string, any>>} */
		const savedOccurrencePayloads = [];

		const editorProps = {
			pageTitle: 'Manage Ride',
			manageMode: true,
			currentUser: { id: 'host-1', email: 'host@3fp.org' },
			initialRide: {
				activity: {
					id: 'ride-tip-1',
					slug: 'tip-ride-2',
					title: 'TIP Ride',
					status: 'published',
					timezone: 'America/Phoenix',
					starts_at: '2027-01-12T01:30:00.000Z',
					ends_at: '2027-01-12T03:30:00.000Z',
					start_location_name: 'Tempe Beach Park',
					start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
					start_latitude: 33.4323,
					start_longitude: -111.9428,
					host_user_id: 'host-1'
				},
				rideDetails: {
					participant_visibility: 'public',
					is_no_drop: true,
					end_location_name: 'Bar/Restaurant',
					end_location_address: '',
					end_latitude: null,
					end_longitude: null
				},
				occurrences: [
					{
						id: 'occ-tip-1',
						status: 'scheduled',
						starts_at: '2027-01-12T01:30:00.000Z',
						ends_at: '2027-01-12T03:30:00.000Z',
						timezone: 'America/Phoenix',
						rsvps: []
					}
				]
			}
		};

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/ride/tip-ride-2/manage') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(
					`<!doctype html><html><body><div id="app"></div><script>window.__EDITOR_PROPS = ${JSON.stringify(editorProps)};</script><script type="module" src="/ride-editor-geocode.js"></script></body></html>`
				);
				return;
			}
			if (url.pathname === '/ride-editor-geocode.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/api/timezone') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: { timezone: 'America/Phoenix' } }));
				return;
			}
			if (url.pathname === '/api/geocode') {
				const q = url.searchParams.get('q') || '';
				geocodeQueries.push(q);
				let match = null;
				if (/barcelona|rambla/i.test(q)) {
					match = { label: 'La Rambla, Barcelona, España', latitude: 41.3809, longitude: 2.1735 };
				} else if (/730 s mill/i.test(q)) {
					match = {
						label: '730 S Mill Ave, Tempe, AZ 85281',
						latitude: 33.4235,
						longitude: -111.94
					};
				} else {
					match = {
						label: 'Bar/Restaurant, Barcelona, España',
						latitude: 41.3874,
						longitude: 2.1686
					};
				}
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: [match] }));
				return;
			}
			if (url.pathname === '/api/rides/ride-tip-1' && req.method === 'PUT') {
				let raw = '';
				req.on('data', (chunk) => (raw += chunk));
				req.on('end', () => {
					savedSeriesPayloads.push(JSON.parse(raw || '{}'));
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ data: { activity: { id: 'ride-tip-1', slug: 'tip-ride-2' } } }));
				});
				return;
			}
			if (url.pathname === '/api/rides/ride-tip-1/occurrences/occ-tip-1' && req.method === 'PUT') {
				let raw = '';
				req.on('data', (chunk) => (raw += chunk));
				req.on('end', () => {
					savedOccurrencePayloads.push(JSON.parse(raw || '{}'));
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ data: { id: 'occ-tip-1' } }));
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise((resolvePromise) => {
			server?.listen(0, '127.0.0.1', () => resolvePromise(undefined));
		});
		const address = server.address();
		const port = typeof address === 'object' && address ? address.port : 0;

		const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
		await page.goto(`http://127.0.0.1:${port}/ride/tip-ride-2/manage`, {
			waitUntil: 'networkidle'
		});
		await page.waitForFunction(() => Reflect.get(window, '__EDITOR_MOUNTED') === true);

		/**
		 * @param {() => boolean} predicate
		 * @param {string} label
		 */
		async function waitForServerState(predicate, label, timeoutMs = 10_000) {
			const deadline = Date.now() + timeoutMs;
			while (!predicate()) {
				if (Date.now() >= deadline) {
					throw new Error(`Timed out waiting for ${label}`);
				}
				await new Promise((r) => setTimeout(r, 20));
			}
		}

		// 1. Save series with endLocationName="Bar/Restaurant" and blank endLocationAddress -> zero geocode calls
		const saveChangesBtn = page.getByRole('button', { name: 'Save changes' }).first();
		await saveChangesBtn.click();
		await waitForServerState(() => savedSeriesPayloads.length === 1, 'first series save');
		await page.waitForFunction(() => document.body.textContent?.includes('Ride updated.'));
		await saveChangesBtn.waitFor({ state: 'visible' });
		assert.deepEqual(geocodeQueries, []);
		assert.equal(savedSeriesPayloads.length, 1);
		assert.equal(savedSeriesPayloads[0].endLocationName, 'Bar/Restaurant');
		assert.equal(savedSeriesPayloads[0].endLocationAddress, '');
		assert.equal(savedSeriesPayloads[0].endLatitude, '');
		assert.equal(savedSeriesPayloads[0].endLongitude, '');

		// 2. Enter a distant (>500km) finish address -> geocoded once, coordinates rejected
		await page.getByLabel('End address').fill('La Rambla, Barcelona');
		await saveChangesBtn.click();
		await waitForServerState(() => savedSeriesPayloads.length === 2, 'second series save');
		await saveChangesBtn.waitFor({ state: 'visible' });
		assert.deepEqual(geocodeQueries, ['La Rambla, Barcelona']);
		assert.equal(savedSeriesPayloads.length, 2);
		assert.equal(savedSeriesPayloads[1].endLocationAddress, 'La Rambla, Barcelona');
		assert.equal(savedSeriesPayloads[1].endLatitude, '');
		assert.equal(savedSeriesPayloads[1].endLongitude, '');

		// 3. Switch to Edit One Occurrence: blank end address skips geocode, >500km rejected, nearby accepted
		geocodeQueries.length = 0;
		await page.getByRole('button', { name: 'Edit One Occurrence' }).click();
		await page.locator('select').first().selectOption('occ-tip-1');
		await page.getByLabel('End location override').fill('Bar/Restaurant');
		const saveOccurrenceBtn = page.getByRole('button', { name: 'Save occurrence' });
		await saveOccurrenceBtn.click();
		await waitForServerState(() => savedOccurrencePayloads.length === 1, 'first occurrence save');
		await saveOccurrenceBtn.waitFor({ state: 'visible' });
		assert.deepEqual(geocodeQueries, []);
		assert.equal(savedOccurrencePayloads.length, 1);
		assert.equal(savedOccurrencePayloads[0].endLocationName, 'Bar/Restaurant');
		assert.equal(savedOccurrencePayloads[0].endLocationAddress, '');
		assert.equal(savedOccurrencePayloads[0].endLatitude, null);

		await page.getByLabel('End address override').fill('La Rambla, Barcelona');
		await saveOccurrenceBtn.click();
		await waitForServerState(() => savedOccurrencePayloads.length === 2, 'second occurrence save');
		await saveOccurrenceBtn.waitFor({ state: 'visible' });
		assert.deepEqual(geocodeQueries, ['La Rambla, Barcelona']);
		assert.equal(savedOccurrencePayloads.length, 2);
		assert.equal(savedOccurrencePayloads[1].endLatitude, null);

		await page.getByLabel('End address override').fill('730 S Mill Ave, Tempe, AZ');
		await saveOccurrenceBtn.click();
		await waitForServerState(() => savedOccurrencePayloads.length === 3, 'third occurrence save');
		await saveOccurrenceBtn.waitFor({ state: 'visible' });
		assert.equal(savedOccurrencePayloads.length, 3);
		assert.equal(savedOccurrencePayloads[2].endLatitude, 33.4235);
		assert.equal(savedOccurrencePayloads[2].endLongitude, -111.94);
	} finally {
		if (server) await new Promise((resolvePromise) => server?.close(resolvePromise));
		await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});

test('normalizeEmailTemplate preserves valid UUIDs and normalizeRidePayload clears blank coordinates and updates canonicalTimezone', async () => {
	assert.ok(vite, 'Vite server must be initialized');
	const { normalizeEmailTemplate, normalizeRidePayload } = await vite.ssrLoadModule(
		'#lib/server/ridePayload.js'
	);

	// 1. Valid UUIDs are preserved; temporary client IDs normalize to null
	const validUuid = '11111111-2222-4333-8444-555555555555';
	assert.equal(normalizeEmailTemplate({ id: validUuid, name: '24h' }, 0).id, validUuid);
	assert.equal(normalizeEmailTemplate({ id: 'new-template-1', name: '24h' }, 0).id, null);
	assert.equal(normalizeEmailTemplate({ id: 'template-1700000000', name: '24h' }, 0).id, null);
	assert.equal(normalizeEmailTemplate({ name: '24h' }, 0).id, null);

	// 2. Populated start coordinates resolve canonicalTimezone (Denver overrides stale Phoenix)
	const denverPayload = normalizeRidePayload({
		title: 'Front Range Climb',
		slug: 'front-range-climb',
		timezone: 'America/Phoenix',
		startsAt: '2026-11-15T08:00',
		endsAt: '2026-11-15T10:00',
		startLocationName: 'Confluence Park',
		startLocationAddress: '2250 15th St, Denver, CO',
		startLatitude: 39.7549,
		startLongitude: -105.0085,
		endLocationName: 'Golden Square',
		endLocationAddress: '1100 Washington Ave, Golden, CO',
		endLatitude: 39.7555,
		endLongitude: -105.2211
	});
	assert.equal(denverPayload.activity.timezone, 'America/Denver');
	assert.equal(denverPayload.activity.starts_at, '2026-11-15T15:00:00.000Z');
	assert.equal(denverPayload.activity.start_latitude, 39.7549);
	assert.equal(denverPayload.activity.start_longitude, -105.0085);
	assert.equal(denverPayload.ride.end_latitude, 39.7555);
	assert.equal(denverPayload.ride.end_longitude, -105.2211);

	// 3. Clearing start or end text clears stale coordinates and falls back to submitted timezone instead of stale pin timezone
	const clearedPayload = normalizeRidePayload({
		title: 'Cleared Endpoints Spin',
		slug: 'cleared-endpoints-spin',
		timezone: 'America/Phoenix',
		startsAt: '2026-11-15T08:00',
		endsAt: '2026-11-15T10:00',
		startLocationName: '   ',
		startLocationAddress: '',
		startLatitude: 39.7549,
		startLongitude: -105.0085,
		endLocationName: '',
		endLocationAddress: '   ',
		endLatitude: 39.7555,
		endLongitude: -105.2211
	});
	assert.equal(clearedPayload.activity.start_latitude, null);
	assert.equal(clearedPayload.activity.start_longitude, null);
	assert.equal(clearedPayload.ride.end_latitude, null);
	assert.equal(clearedPayload.ride.end_longitude, null);
	assert.equal(clearedPayload.activity.timezone, 'America/Phoenix');

	// 4. One-sided coordinate pairs normalize to null
	const halfPairPayload = normalizeRidePayload({
		title: 'Half Pair Spin',
		slug: 'half-pair-spin',
		timezone: 'America/Phoenix',
		startsAt: '2026-11-15T08:00',
		endsAt: '2026-11-15T10:00',
		startLocationName: 'Civic Space Park',
		startLatitude: 33.4526,
		startLongitude: '',
		endLocationName: 'Papago Park',
		endLatitude: '',
		endLongitude: -111.9487
	});
	assert.equal(halfPairPayload.activity.start_latitude, null);
	assert.equal(halfPairPayload.activity.start_longitude, null);
	assert.equal(halfPairPayload.ride.end_latitude, null);
	assert.equal(halfPairPayload.ride.end_longitude, null);
});

test('RideEditor in headless Chromium restores default reminders, preserves empty template saves, clears stale venue coordinates, and saves cleanly when /api/geocode returns 429 or 502', async (t) => {
	const { DEFAULT_RIDE_EMAIL_TEMPLATES } = await import('#lib/rides/constants.js');

	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	let browser = null;
	try {
		browser = await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const executablePath = findEditorTestChromium();
		if (executablePath) {
			browser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		}
	}
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-editor-save-state-'));
	/** @type {Record<string, string>} */
	const browserVirtuals = {
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/ride/the-friday-ride/manage'),
				params: { slug: 'the-friday-ride' },
				data: {}
			};
		`,
		'$app/env': `export const browser = true; export const dev = false;`,
		'$app/environment': `export const browser = true; export const dev = false; export const building = false; export const version = 'test';`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
		`,
		'$app/navigation': `
			export const beforeNavigate = () => {};
			export const goto = async (url) => {
				window.__NAVIGATED_TO = String(url);
			};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {};
			export const refreshAll = async () => {};
		`,
		'virtual:mount-ride-editor': `
			import { mount } from 'svelte';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
			mount(RideEditor, {
				target: document.getElementById('app'),
				props: window.__EDITOR_PROPS
			});
			window.__EDITOR_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		publicDir: false,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'ride-editor-browser-virtuals',
				resolveId(id) {
					if (id in browserVirtuals) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in browserVirtuals) return browserVirtuals[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:mount-ride-editor',
				output: {
					codeSplitting: false,
					entryFileNames: 'editor-harness.js',
					assetFileNames: 'editor-harness.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];
	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'editor-harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'editor-harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}
	assert.ok(harnessJs, 'Expected in-memory editor-harness.js bundle');

	/** @type {Record<string, any>} */
	const initialEditorProps = {
		pageTitle: 'Manage Ride',
		manageMode: true,
		currentUser: { id: 'organizer-1', email: 'taylor@3fp.org' },
		difficultyLevels: [],
		ridingDisciplines: [],
		hostGroups: [],
		initialRide: {
			activity: {
				id: 'ride-friday',
				slug: 'the-friday-ride',
				title: 'The Friday Ride',
				summary: 'Weekly evening social roll',
				description: 'Bring front and rear lights.',
				status: 'published',
				timezone: 'America/Phoenix',
				starts_at: '2026-12-11T02:00:00.000Z',
				ends_at: '2026-12-11T04:00:00.000Z',
				start_location_name: 'Civic Space Park',
				start_location_address: '424 N Central Ave, Phoenix, AZ',
				start_latitude: 33.4526,
				start_longitude: -112.074,
				host_user_id: 'organizer-1',
				host_group_id: null
			},
			rideDetails: {
				participant_visibility: 'public',
				is_no_drop: true,
				end_location_name: 'Pedal Haus Brewery',
				end_location_address: '730 S Mill Ave, Tempe, AZ',
				end_latitude: 33.4232,
				end_longitude: -111.9399,
				external_event_url: null,
				external_organizer_name: 'Friday Night Crew'
			},
			recurrenceRule: null,
			exclusions: [],
			emailTemplates: [],
			hosts: [],
			occurrences: []
		}
	};

	const server = createHttpServer((req, res) => {
		const url = req.url || '/';
		if (url === '/editor-harness.js') {
			res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url === '/editor-harness.css') {
			res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		if (url === '/' || url.startsWith('/?')) {
			const serialized = JSON.stringify(initialEditorProps).replace(/</g, '\\u003c');
			const rawHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><link rel="icon" href="data:," />${harnessCss ? '<link rel="stylesheet" href="/editor-harness.css" />' : ''}</head><body><div id="app"></div><script>window.__EDITOR_PROPS = ${serialized};</script><script type="module" src="/editor-harness.js"></script></body></html>`;
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
			res.end(rawHtml);
			return;
		}
		res.writeHead(404);
		res.end('Not found');
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const baseUrl = `http://127.0.0.1:${address.port}`;

	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		let geocodeStatus = 429;
		let geocodeErrorBody = 'Geocode rate limit exceeded.';
		/** @type {Array<Record<string, any>>} */
		const savedPayloads = [];

		await page.route('**/api/geocode**', async (route) => {
			await route.fulfill({
				status: geocodeStatus,
				contentType: 'application/json',
				body: JSON.stringify({ error: geocodeErrorBody })
			});
		});

		await page.route('**/api/rides/ride-friday', async (route) => {
			const body = JSON.parse(route.request().postData() || '{}');
			savedPayloads.push(body);
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						activity: { id: 'ride-friday', slug: 'the-friday-ride' }
					}
				})
			});
		});

		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => /** @type {any} */ (window).__EDITOR_READY === true, null, {
			timeout: 30000
		});
		assert.deepEqual(pageErrors, []);

		// 1. Empty emailTemplates shows "Restore default reminder", and saving without clicking it preserves emailTemplates: []
		const restoreBtn = page.getByRole('button', { name: 'Restore default reminder' });
		await restoreBtn.waitFor({ state: 'visible' });

		const saveBtn = page.getByRole('button', { name: /Save changes/i }).first();
		await saveBtn.click();
		await page.waitForFunction(
			() => /** @type {any} */ (window).__NAVIGATED_TO === '/ride/the-friday-ride'
		);
		assert.equal(savedPayloads.length, 1);
		assert.deepEqual(savedPayloads[0].emailTemplates, []);
		assert.equal(savedPayloads[0].startLatitude, 33.4526);
		assert.equal(savedPayloads[0].endLatitude, 33.4232);

		// 2. Clicking "Restore default reminder" populates DEFAULT_RIDE_EMAIL_TEMPLATES and hides the restore button
		await restoreBtn.click();
		assert.equal(await restoreBtn.count(), 0);
		const subjectInput = page.getByLabel('Subject').first();
		assert.equal(await subjectInput.inputValue(), DEFAULT_RIDE_EMAIL_TEMPLATES[0].subject);

		// 3. Editing series Start location invalidates stale start coordinates, clearing End location + End address clears end coordinates,
		//    setting External registration link works after claiming, and 429 /api/geocode shows warning without aborting saveRide!
		await page.evaluate(() => {
			/** @type {any} */ (window).__NAVIGATED_TO = null;
		});
		const startNameInput = page.locator('input[placeholder="Meet at..."]');
		await startNameInput.fill('Margaret T. Hance Park');
		const endNameInput = page.locator('input[placeholder="Optional finish point"]');
		await endNameInput.fill('');
		const endAddressInput = page.locator('input[placeholder="Optional finish address"]');
		await endAddressInput.fill('');
		const externalUrlInput = page.locator('#ride-external-event-url');
		await externalUrlInput.fill('https://lu.ma/friday-ride-special');

		await saveBtn.click();
		for (let i = 0; i < 60 && savedPayloads.length < 2; i += 1) {
			await page.waitForTimeout(50);
		}
		assert.equal(savedPayloads.length, 2);
		assert.equal(
			savedPayloads[1].startLatitude,
			'',
			'Editing series start location must clear stale startLatitude before geocode'
		);
		assert.equal(savedPayloads[1].startLongitude, '');
		assert.equal(
			savedPayloads[1].endLatitude,
			'',
			'Clearing end location and address must clear endLatitude'
		);
		assert.equal(savedPayloads[1].endLongitude, '');
		assert.equal(savedPayloads[1].externalEventUrl, 'https://lu.ma/friday-ride-special');
		assert.equal(savedPayloads[1].emailTemplates.length, 1);
		assert.equal(
			savedPayloads[1].emailTemplates[0].sendOffsetMinutes,
			DEFAULT_RIDE_EMAIL_TEMPLATES[0].sendOffsetMinutes
		);
		await page.getByText('Geocode rate limit exceeded.').waitFor({ state: 'visible' });
		assert.equal(await page.evaluate(() => /** @type {any} */ (window).__NAVIGATED_TO), null);

		// 4. Verify 502 upstream geocode error also warns without aborting saveRide
		geocodeStatus = 502;
		geocodeErrorBody = 'Upstream geocoder unavailable.';
		await saveBtn.click();
		for (let i = 0; i < 60 && savedPayloads.length < 3; i += 1) {
			await page.waitForTimeout(50);
		}
		assert.equal(savedPayloads.length, 3);
		await page.getByText('Upstream geocoder unavailable.').waitFor({ state: 'visible' });
		assert.deepEqual(pageErrors, []);

		await context.close();
	} finally {
		await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
		if (browser) await browser.close();
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});

test('normalizeRideImageAltByUrl and unsaved manage tab draft guards enforce alt sanitization and dirty checks', () => {
	const normalized = normalizeRideImageAltByUrl(
		{
			'https://cdn.example.com/cover.jpg': 'Photo of Cyclists climbing South Mountain at dawn',
			'https://cdn.example.com/gallery.jpg': 'IMG_2026.png',
			'https://cdn.example.com/orphan.jpg': 'Removed photo'
		},
		['https://cdn.example.com/cover.jpg', 'https://cdn.example.com/gallery.jpg']
	);
	assert.deepEqual(normalized, {
		'https://cdn.example.com/cover.jpg': 'Cyclists climbing South Mountain at dawn'
	});

	const occurrences = [
		{
			id: 'occ-1',
			status: 'scheduled',
			starts_at: '2026-12-12T14:00:00.000Z',
			ends_at: '2026-12-12T16:30:00.000Z',
			timezone: 'America/Phoenix',
			title_override: '',
			start_location_name: 'Tempe Beach Park',
			start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
		}
	];
	const cleanDraft = buildOccurrenceDraft(occurrences[0], 'America/Phoenix');
	assert.equal(hasUnsavedOccurrenceDraft(cleanDraft, occurrences, 'America/Phoenix'), false);
	assert.equal(
		hasUnsavedOccurrenceDraft(
			{ ...cleanDraft, titleOverride: 'Holiday Detour' },
			occurrences,
			'America/Phoenix'
		),
		true
	);
	assert.equal(hasUnsavedOrganizerEmailDraft('', '   '), false);
	assert.equal(hasUnsavedOrganizerEmailDraft('Detour notice', ''), true);
});

test('RideEditor in headless Chromium scopes hero saves, guards unsaved tabs, preserves alt across promotion, collapses HTTP 402/502 covers, and focuses missing required fields', async (t) => {
	const browser = await launchChromiumForRideEditor(t);
	if (!browser) return;

	const clientCacheDir = mkdtempSync(join(tmpdir(), '3fp-ride-editor-scope-alt-'));
	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'$app/navigation':
				'export const beforeNavigate = () => {}; export const goto = async () => {}; export const invalidateAll = async () => {}; export const refreshAll = async () => {};',
			'#lib/client/navigation': `export { createUnsavedNavigationGuard } from '/src/lib/client/navigationCore.js'; export const navigateAfterMutation = async (url) => { window.__NAVIGATED_TO = url; };`,
			'#lib/ai/assistantContext.svelte.js': `export function getAssistantContext() { return { register: () => () => {}, open: () => {} }; }`,
			'#lib/components/groups/HostOrganizationSelector.svelte': `<script>let { label = 'Host organization' } = $props();</script><div>{label}</div>`,
			'virtual:ride-editor-scope-entry': `
			import { mount } from 'svelte';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
			const target = document.getElementById('app');
			const props = window.__RIDE_EDITOR_PROPS || {};
			mount(RideEditor, { target, props });
		`
		};

		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
			},
			plugins: [
				{
					name: 'ride-editor-scope-virtuals',
					resolveId(id) {
						return id in virtualModules ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in virtualModules
							? virtualModules[id.slice(1)]
							: null;
					}
				},
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-editor-scope-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-editor-scope.js',
						assetFileNames: 'ride-editor-scope.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk');
		assert.ok(jsChunk, 'Expected compiled client bundle');

		/** @type {Array<Record<string, any>>} */
		const savedPayloads = [];
		const tinyPng = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
			'base64'
		);

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/ride-editor-scope.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/img/good-cover.png' || url.pathname === '/img/good-gallery.png') {
				res.writeHead(200, { 'content-type': 'image/png' });
				res.end(tinyPng);
				return;
			}
			if (url.pathname === '/img/broken-402.png') {
				res.writeHead(402, { 'content-type': 'text/plain' });
				res.end('Payment Required');
				return;
			}
			if (url.pathname === '/api/rides/ride-1' && req.method === 'PUT') {
				let body = '';
				req.on('data', (chunk) => {
					body += chunk;
				});
				req.on('end', () => {
					savedPayloads.push(JSON.parse(body || '{}'));
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(
						JSON.stringify({ data: { activity: { id: 'ride-1', slug: 'tempe-sunrise-loop' } } })
					);
				});
				return;
			}
			if (url.pathname === '/api/rides' && req.method === 'POST') {
				let body = '';
				req.on('data', (chunk) => {
					body += chunk;
				});
				req.on('end', () => {
					savedPayloads.push(JSON.parse(body || '{}'));
					res.writeHead(201, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ data: { activity: { id: 'ride-new', slug: 'new-ride' } } }));
				});
				return;
			}
			if (url.pathname === '/api/timezone') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: { timezone: 'America/Phoenix' } }));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div><script type="module" src="/ride-editor-scope.js"></script></body></html>`
			);
		});

		await new Promise((resolveListen) =>
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		assert.ok(address && typeof address === 'object');
		const baseUrl = `http://127.0.0.1:${address.port}`;

		// 1) Manage mode: hero save scoping, View public ride link, unsaved tab confirm, and alt persistence across promotion
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		const heroImg = `${baseUrl}/img/good-cover.png`;
		const galleryImg = `${baseUrl}/img/good-gallery.png`;

		await page.addInitScript(
			({ props }) => {
				/** @type {any} */ (window).__RIDE_EDITOR_PROPS = props;
			},
			{
				props: {
					pageTitle: 'Manage Tempe Sunrise Loop',
					manageMode: true,
					currentUser: { id: 'host-1', email: 'host@3fp.org' },
					initialRide: {
						activity: {
							id: 'ride-1',
							slug: 'tempe-sunrise-loop',
							title: 'Tempe Sunrise Loop',
							status: 'published',
							timezone: 'America/Phoenix',
							starts_at: '2026-12-12T14:00:00.000Z',
							ends_at: '2026-12-12T16:30:00.000Z',
							start_location_name: 'Tempe Beach Park',
							start_latitude: 33.4323,
							start_longitude: -111.9428,
							host_user_id: 'host-1'
						},
						rideDetails: {
							image_urls: [heroImg, galleryImg],
							image_alt_by_url: {
								[heroImg]: 'Initial sunrise cover alt',
								[galleryImg]: 'Gallery coffee stop alt'
							},
							participant_visibility: 'public',
							is_no_drop: true
						},
						occurrences: [
							{
								id: 'occ-1',
								status: 'scheduled',
								starts_at: '2026-12-12T14:00:00.000Z',
								ends_at: '2026-12-12T16:30:00.000Z',
								timezone: 'America/Phoenix',
								title_override: '',
								start_location_name: 'Tempe Beach Park',
								rsvps: []
							}
						]
					}
				}
			}
		);

		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.locator('.editor-hero').waitFor({ state: 'visible' });

		// On Series Details: hero Save changes is visible, View public ride is hidden
		assert.equal(await page.locator('.editor-hero button', { hasText: 'Save changes' }).count(), 1);
		assert.equal(await page.locator('.editor-hero a', { hasText: 'View public ride' }).count(), 0);

		// Promote gallery image to cover and verify alt text switches cleanly and persists both alts on save
		const altInput = page.getByLabel('Cover image alt text');
		assert.equal(await altInput.inputValue(), 'Initial sunrise cover alt');
		await altInput.fill('Updated sunrise cover alt');
		await page.getByRole('button', { name: 'Use as cover' }).click();
		assert.equal(await altInput.inputValue(), 'Gallery coffee stop alt');

		await page.locator('.editor-hero button', { hasText: 'Save changes' }).click();
		for (let i = 0; i < 40 && savedPayloads.length < 1; i += 1) {
			await page.waitForTimeout(50);
		}
		assert.equal(savedPayloads.length, 1);
		assert.deepEqual(savedPayloads[0].imageUrls, [galleryImg, heroImg]);
		assert.deepEqual(savedPayloads[0].imageAltByUrl, {
			[galleryImg]: 'Gallery coffee stop alt',
			[heroImg]: 'Updated sunrise cover alt'
		});

		// Switch to Hosts, Email, and Edit One Occurrence -> hero hides Save changes and shows View public ride
		for (const tabName of ['Hosts and Participants', 'Email Participants', 'Edit One Occurrence']) {
			await page.getByRole('button', { name: tabName }).click();
			assert.equal(
				await page.locator('.editor-hero button', { hasText: 'Save changes' }).count(),
				0,
				`Hero Save changes must be hidden on ${tabName}`
			);
			const publicLink = page.locator('.editor-hero a', { hasText: 'View public ride' });
			assert.equal(await publicLink.count(), 1);
			assert.equal(await publicLink.getAttribute('href'), '/ride/tempe-sunrise-loop');
		}

		// Edit One Occurrence: dirty draft opens ConfirmDialog on tab switch (no native window.confirm)
		await page.locator('select').first().selectOption('occ-1');
		await page.getByLabel('Title override').fill('Holiday Canal Detour');
		/** @type {string[]} */
		const nativeDialogs = [];
		const onNativeDialog = async (dialog) => {
			nativeDialogs.push(dialog.message());
			await dialog.dismiss();
		};
		page.on('dialog', onNativeDialog);
		try {
			await page.getByRole('button', { name: 'Series Details' }).click();
			const confirmDialog = page.locator('dialog.confirm-dialog[open]');
			await confirmDialog.waitFor({ state: 'visible' });
			assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
			await confirmDialog.getByRole('button', { name: 'Keep editing' }).click();
			await confirmDialog.waitFor({ state: 'hidden' });
			assert.equal(
				await page
					.getByRole('button', { name: 'Edit One Occurrence' })
					.getAttribute('aria-pressed'),
				'true',
				'Dismissing confirm must keep user on Edit One Occurrence'
			);
			assert.equal(await page.getByLabel('Title override').inputValue(), 'Holiday Canal Detour');

			// Accepting ConfirmDialog switches back to Series Details
			await page.getByRole('button', { name: 'Series Details' }).click();
			await confirmDialog.waitFor({ state: 'visible' });
			await confirmDialog.getByRole('button', { name: 'Leave tab' }).click();
			await confirmDialog.waitFor({ state: 'hidden' });
			assert.equal(nativeDialogs.length, 0, 'Must not trigger native window.confirm()');
			assert.equal(
				await page.getByRole('button', { name: 'Series Details' }).getAttribute('aria-pressed'),
				'true'
			);
		} finally {
			page.off('dialog', onNativeDialog);
		}
		// No extra PUT /api/rides/[rideId] calls were triggered by non-series tabs
		assert.equal(savedPayloads.length, 1);
		await context.close();

		// 2) Broken cover (HTTP 402) collapses into compact URL bar with Remove broken cover
		const brokenContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const brokenPage = await brokenContext.newPage();
		const brokenImgUrl = `${baseUrl}/img/broken-402.png`;
		await brokenPage.addInitScript(
			({ props }) => {
				/** @type {any} */ (window).__RIDE_EDITOR_PROPS = props;
			},
			{
				props: {
					pageTitle: 'Manage Broken Cover Ride',
					manageMode: true,
					currentUser: { id: 'host-1', email: 'host@3fp.org' },
					initialRide: {
						activity: {
							id: 'ride-1',
							slug: 'broken-cover-ride',
							title: 'Broken Cover Ride',
							status: 'published',
							timezone: 'America/Phoenix',
							starts_at: '2026-12-12T14:00:00.000Z',
							ends_at: '2026-12-12T16:30:00.000Z',
							start_location_name: 'Tempe Beach Park',
							host_user_id: 'host-1'
						},
						rideDetails: {
							image_urls: [brokenImgUrl],
							image_alt_by_url: {}
						},
						occurrences: []
					}
				}
			}
		);
		await brokenPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		const removeBrokenBtn = brokenPage.getByRole('button', { name: 'Remove broken cover' });
		await removeBrokenBtn.waitFor({ state: 'visible', timeout: 10_000 });
		assert.equal(
			await brokenPage.locator('.cover-media-preview-frame').count(),
			0,
			'Broken 393px preview frame must collapse automatically'
		);
		await removeBrokenBtn.click();
		assert.equal(await removeBrokenBtn.count(), 0);
		await brokenContext.close();

		// 3) New ride draft on mobile: Required markers, status-matched copy, pre-fetch validation, focusScrollTarget, and saveError in #ride-editor-action-bar
		const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
		const mobilePage = await mobileContext.newPage();
		await mobilePage.addInitScript(
			({ props }) => {
				/** @type {any} */ (window).__RIDE_EDITOR_PROPS = props;
			},
			{
				props: {
					pageTitle: 'Create a Ride',
					manageMode: false,
					currentUser: { id: 'host-1', email: 'host@3fp.org' },
					initialRide: null
				}
			}
		);
		await mobilePage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await mobilePage.locator('#ride-editor-title').waitFor({ state: 'visible' });

		for (const inputId of [
			'#ride-editor-title',
			'#ride-editor-starts-at',
			'#ride-editor-ends-at',
			'#ride-editor-start-location'
		]) {
			const el = mobilePage.locator(inputId);
			assert.equal(await el.getAttribute('aria-required'), 'true');
			assert.notEqual(await el.getAttribute('required'), null);
		}

		// Switch status to draft and confirm action bar copy matches draft status
		await mobilePage.getByLabel('Status').selectOption('draft');
		const actionBar = mobilePage.locator('#ride-editor-action-bar');
		assert.match((await actionBar.textContent()) || '', /Save draft/);

		// Click Save draft with empty required fields -> no POST, saveError shown in #ride-editor-action-bar, focus moves to #ride-editor-title
		await actionBar.getByRole('button', { name: 'Save draft' }).click();
		const actionBarAlert = actionBar.getByRole('alert');
		await actionBarAlert.waitFor({ state: 'visible' });
		assert.match((await actionBarAlert.textContent()) || '', /Ride title is required\./);
		assert.equal(await mobilePage.evaluate(() => document.activeElement?.id), 'ride-editor-title');
		assert.equal(
			await mobilePage.locator('#ride-editor-title').getAttribute('aria-invalid'),
			'true'
		);
		assert.equal(savedPayloads.length, 1, 'Pre-fetch validation must block POST /api/rides');

		await mobileContext.close();
	} finally {
		await browser.close();
		if (server) {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server?.close(() => resolveClose(undefined)));
		}
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});

test('RideEditor exposes live region roles on all six action feedback banners and labels the co-host email input', async (t) => {
	const browser = await launchChromiumForRideEditor(t);
	if (!browser) return;

	const clientCacheDir = mkdtempSync(join(tmpdir(), '3fp-ride-editor-a11y-live-'));
	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'$app/navigation':
				'export const beforeNavigate = () => {}; export const goto = async () => {}; export const invalidateAll = async () => {}; export const refreshAll = async () => {};',
			'#lib/client/navigation': `export { createUnsavedNavigationGuard } from '/src/lib/client/navigationCore.js'; export const navigateAfterMutation = async (url) => { window.__NAVIGATED_TO = url; };`,
			'#lib/ai/assistantContext.svelte.js': `export function getAssistantContext() { return { register: () => () => {}, open: () => {} }; }`,
			'#lib/components/groups/HostOrganizationSelector.svelte': `<script>let { label = 'Host organization' } = $props();</script><div>{label}</div>`,
			'virtual:ride-editor-a11y-entry': `
			import { mount } from 'svelte';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
			const target = document.getElementById('app');
			const props = window.__RIDE_EDITOR_PROPS || {};
			mount(RideEditor, { target, props });
		`
		};

		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
			},
			plugins: [
				{
					name: 'ride-editor-a11y-virtuals',
					resolveId(id) {
						return id in virtualModules ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in virtualModules
							? virtualModules[id.slice(1)]
							: null;
					}
				},
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-editor-a11y-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-editor-a11y.js',
						assetFileNames: 'ride-editor-a11y.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk');
		assert.ok(jsChunk, 'Expected compiled client bundle');

		let emailRequestCount = 0;
		let geocodeRequestCount = 0;

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/ride-editor-a11y.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname === '/api/geocode') {
				geocodeRequestCount += 1;
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: { latitude: 33.4323, longitude: -111.9428 } }));
				return;
			}
			if (url.pathname === '/api/rides/ride-1' && req.method === 'PUT') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({ data: { activity: { id: 'ride-1', slug: 'tempe-sunrise-loop' } } })
				);
				return;
			}
			if (url.pathname === '/api/rides/ride-1' && req.method === 'DELETE') {
				res.writeHead(500, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'Delete failed due to server error.' }));
				return;
			}
			if (url.pathname === '/api/rides/ride-1/hosts' && req.method === 'POST') {
				res.writeHead(400, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'Co-host account not found.' }));
				return;
			}
			if (url.pathname === '/api/rides/ride-1/emails' && req.method === 'POST') {
				emailRequestCount += 1;
				if (emailRequestCount === 1) {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ data: { sent: 3 } }));
				} else {
					res.writeHead(500, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ error: 'Email delivery failed.' }));
				}
				return;
			}
			if (url.pathname === '/api/rides/ride-1/occurrences/occ-1' && req.method === 'PUT') {
				res.writeHead(500, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'Occurrence update failed.' }));
				return;
			}
			if (url.pathname === '/api/timezone') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: { timezone: 'America/Phoenix' } }));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div><script type="module" src="/ride-editor-a11y.js"></script></body></html>`
			);
		});

		await new Promise((resolveListen) =>
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		assert.ok(address && typeof address === 'object');
		const baseUrl = `http://127.0.0.1:${address.port}`;

		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();
		await page.addInitScript(
			({ props }) => {
				/** @type {any} */ (window).__RIDE_EDITOR_PROPS = props;
			},
			{
				props: {
					pageTitle: 'Manage Tempe Sunrise Loop',
					manageMode: true,
					currentUser: { id: 'host-1', email: 'host@3fp.org' },
					initialRide: {
						activity: {
							id: 'ride-1',
							slug: 'tempe-sunrise-loop',
							title: 'Tempe Sunrise Loop',
							status: 'published',
							timezone: 'America/Phoenix',
							starts_at: '2026-12-12T14:00:00.000Z',
							ends_at: '2026-12-12T16:30:00.000Z',
							start_location_name: 'Tempe Beach Park',
							start_latitude: 33.4323,
							start_longitude: -111.9428,
							host_user_id: 'host-1'
						},
						rideDetails: {
							image_urls: [],
							image_alt_by_url: {},
							participant_visibility: 'public',
							is_no_drop: true
						},
						occurrences: [
							{
								id: 'occ-1',
								status: 'scheduled',
								starts_at: '2026-12-12T14:00:00.000Z',
								ends_at: '2026-12-12T16:30:00.000Z',
								timezone: 'America/Phoenix',
								title_override: '',
								start_location_name: 'Tempe Beach Park',
								start_latitude: 33.4323,
								start_longitude: -111.9428,
								rsvps: [
									{ id: 'rsvp-1', status: 'going', participantEmail: 'rider1@example.com' },
									{ id: 'rsvp-2', status: 'going', participantEmail: 'rider2@example.com' },
									{ id: 'rsvp-3', status: 'going', participantEmail: 'rider3@example.com' }
								]
							}
						]
					}
				}
			}
		);

		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.locator('.editor-hero').waitFor({ state: 'visible' });

		// 1. Series Details address labels: explicit for/id binding, no button nested in any label, clicking focuses input without geocoding
		assert.equal(
			await page.evaluate(() => document.querySelectorAll('label button').length),
			0,
			'Expected no <label> in Series Details to wrap a <button>'
		);
		for (const { text, id, sampleAddress } of [
			{
				text: 'Start address',
				id: 'ride-editor-start-address',
				sampleAddress: '80 W Rio Salado Pkwy, Tempe, AZ'
			},
			{
				text: 'End address',
				id: 'ride-editor-end-address',
				sampleAddress: '730 S Mill Ave, Tempe, AZ'
			}
		]) {
			const label = page.locator(`label[for="${id}"]`);
			await label.waitFor({ state: 'visible' });
			assert.equal((await label.textContent())?.trim(), text);
			const input = page.getByLabel(text, { exact: true });
			assert.equal(await input.getAttribute('id'), id);
			await input.fill(sampleAddress);
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			await label.click();
			assert.equal(
				await page.evaluate(() => document.activeElement?.id),
				id,
				`Expected clicking "${text}" label to focus #${id}`
			);
		}
		assert.equal(
			geocodeRequestCount,
			0,
			'Expected clicking series address labels not to trigger Geocode'
		);

		// 2. saveSuccess renders with role="status"
		await page.locator('.editor-hero button', { hasText: 'Save changes' }).click();
		const saveStatus = page.locator('.editor-hero [role="status"]');
		await saveStatus.waitFor({ state: 'visible' });
		assert.match((await saveStatus.textContent()) || '', /Ride updated\./);

		// 2. deleteError renders with role="alert"
		await page.getByRole('button', { name: 'Delete ride' }).click();
		const deleteConfirmDialog = page.locator('dialog.confirm-dialog[open]');
		await deleteConfirmDialog.waitFor({ state: 'visible' });
		await deleteConfirmDialog.getByRole('button', { name: 'Delete ride' }).click();
		const deleteAlert = page
			.getByRole('alert')
			.filter({ hasText: 'Delete failed due to server error.' });
		await deleteAlert.waitFor({ state: 'visible' });

		// 3. Hosts tab: visible Co-host email label linked to #ride-cohost-email[type="email"] and hostError with role="alert"
		await page.getByRole('button', { name: 'Hosts and Participants' }).click();
		const cohostLabel = page.locator('label.label[for="ride-cohost-email"]');
		await cohostLabel.waitFor({ state: 'visible' });
		assert.equal((await cohostLabel.textContent())?.trim(), 'Co-host email');
		const cohostInput = page.getByLabel('Co-host email');
		assert.equal(await cohostInput.getAttribute('id'), 'ride-cohost-email');
		assert.equal(await cohostInput.getAttribute('type'), 'email');
		assert.equal(await cohostInput.getAttribute('placeholder'), 'cohost@example.com');
		assert.match((await cohostInput.getAttribute('class')) || '', /\bmin-h-11\b/);

		await cohostInput.fill('missing@example.com');
		await page.getByRole('button', { name: 'Add' }).click();
		const hostAlert = page.getByRole('alert').filter({ hasText: 'Co-host account not found.' });
		await hostAlert.waitFor({ state: 'visible' });

		// 4. Email Participants tab: organizerEmailSuccess renders with role="status" and organizerEmailError with role="alert"
		await page.getByRole('button', { name: 'Email Participants' }).click();
		await page.getByLabel('Subject').fill('Route update');
		await page.getByLabel('Message').fill('Meet at the north pavilion.');
		await page.getByRole('button', { name: 'Send to participants' }).click();
		const emailConfirmDialog = page.locator('dialog.confirm-dialog[open]');
		await emailConfirmDialog.waitFor({ state: 'visible' });
		await emailConfirmDialog.getByRole('button', { name: 'Send email' }).click();
		await emailConfirmDialog.waitFor({ state: 'hidden' });
		const emailStatus = page.getByRole('status').filter({ hasText: 'Sent 3 emails.' });
		await emailStatus.waitFor({ state: 'visible' });

		await page.getByLabel('Subject').fill('Second update');
		await page.getByLabel('Message').fill('Bring lights.');
		await page.getByRole('button', { name: 'Send to participants' }).click();
		await emailConfirmDialog.waitFor({ state: 'visible' });
		await emailConfirmDialog.getByRole('button', { name: 'Send email' }).click();
		await emailConfirmDialog.waitFor({ state: 'hidden' });
		const emailAlert = page.getByRole('alert').filter({ hasText: 'Email delivery failed.' });
		await emailAlert.waitFor({ state: 'visible' });

		// 5. Edit One Occurrence tab: occurrenceSaveError renders with role="alert"
		await page.getByRole('button', { name: 'Edit One Occurrence' }).click();
		const leaveEmailDialog = page.locator('dialog.confirm-dialog[open]');
		await leaveEmailDialog.waitFor({ state: 'visible' });
		await leaveEmailDialog.getByRole('button', { name: 'Leave tab' }).click();
		await leaveEmailDialog.waitFor({ state: 'hidden' });
		await page.getByLabel('Occurrence').selectOption('occ-1');
		geocodeRequestCount = 0;
		assert.equal(
			await page.evaluate(() => document.querySelectorAll('label button').length),
			0,
			'Expected no <label> in Edit One Occurrence to wrap a <button>'
		);
		for (const { text, id, sampleAddress } of [
			{
				text: 'Start address override',
				id: 'ride-occurrence-start-address',
				sampleAddress: '80 W Rio Salado Pkwy, Tempe, AZ'
			},
			{
				text: 'End address override',
				id: 'ride-occurrence-end-address',
				sampleAddress: '730 S Mill Ave, Tempe, AZ'
			}
		]) {
			const label = page.locator(`label[for="${id}"]`);
			await label.waitFor({ state: 'visible' });
			assert.equal((await label.textContent())?.trim(), text);
			const input = page.getByLabel(text, { exact: true });
			assert.equal(await input.getAttribute('id'), id);
			await input.fill(sampleAddress);
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) {
					document.activeElement.blur();
				}
			});
			await label.click();
			assert.equal(
				await page.evaluate(() => document.activeElement?.id),
				id,
				`Expected clicking "${text}" label to focus #${id}`
			);
		}
		assert.equal(
			geocodeRequestCount,
			0,
			'Expected clicking occurrence address override labels not to trigger Geocode'
		);
		await page.getByRole('button', { name: 'Save occurrence' }).click();
		const occurrenceAlert = page
			.getByRole('alert')
			.filter({ hasText: 'Occurrence update failed.' });
		await occurrenceAlert.waitFor({ state: 'visible' });

		await context.close();
	} finally {
		await browser.close();
		if (server) {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server?.close(() => resolveClose(undefined)));
		}
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});

test('RideEditor.svelte never wraps buttons inside labels and binds all four address labels with explicit for/id', () => {
	const source = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	const doc = parseDocument(source, { lowerCaseTags: true, lowerCaseAttributeNames: true });
	const labels = findElements(doc, (el) => el.name === 'label');
	assert.ok(labels.length > 0, 'Expected <label> elements in RideEditor.svelte');

	for (const label of labels) {
		const nestedButtons = findElements(label, (el) => el.name === 'button');
		assert.equal(
			nestedButtons.length,
			0,
			`Expected no <button> inside <label> (${getTextContent(label).trim()})`
		);
	}

	const expectedAddressFields = [
		{ id: 'ride-editor-start-address', text: 'Start address' },
		{ id: 'ride-editor-end-address', text: 'End address' },
		{ id: 'ride-occurrence-start-address', text: 'Start address override' },
		{ id: 'ride-occurrence-end-address', text: 'End address override' }
	];

	for (const { id, text } of expectedAddressFields) {
		const matchingLabels = labels.filter((el) => el.attribs?.for === id);
		assert.equal(matchingLabels.length, 1, `Expected one <label for="${id}">`);
		assert.equal(getTextContent(matchingLabels[0]).trim(), text);

		const matchingInputs = findElements(doc, (el) => el.name === 'input' && el.attribs?.id === id);
		assert.equal(matchingInputs.length, 1, `Expected one <input id="${id}">`);
	}
});

test('RideEditor.svelte renders management tab titles as h2 headings and uses 900-100 inline status tokens', () => {
	const source = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	const doc = parseDocument(source, { lowerCaseTags: true, lowerCaseAttributeNames: true });
	const h2s = findElements(doc, (el) => el.name === 'h2');

	const expectedHeadings = [
		{ title: 'Hosts and Participants', requireMb4: true },
		{ title: 'Email Participants', requireMb4: false },
		{ title: 'Edit One Occurrence', requireMb4: true }
	];

	for (const { title, requireMb4 } of expectedHeadings) {
		const matchingH2s = h2s.filter(
			(el) => getTextContent(el).replace(/\s+/g, ' ').trim() === title
		);
		assert.equal(matchingH2s.length, 1, `Expected "${title}" to render as a single <h2>`);
		const classes = (matchingH2s[0].attribs?.class || '').split(/\s+/);
		assert.ok(classes.includes('text-lg'), `Expected text-lg on <h2> "${title}"`);
		assert.ok(classes.includes('font-semibold'), `Expected font-semibold on <h2> "${title}"`);
		if (requireMb4) {
			assert.ok(classes.includes('mb-4'), `Expected mb-4 on <h2> "${title}"`);
		} else {
			assert.ok(
				!classes.includes('mb-4'),
				`Expected no mb-4 on <h2> "${title}" inside mb-4 wrapper`
			);
		}
	}

	const spans = findElements(doc, (el) => el.name === 'span');
	const emailSuccessSpan = spans.find(
		(el) => getTextContent(el).trim() === '{organizerEmailSuccess}'
	);
	assert.ok(emailSuccessSpan, 'Expected inline organizerEmailSuccess status <span>');
	assert.equal(emailSuccessSpan.attribs?.role, 'status');
	assert.match(emailSuccessSpan.attribs?.class || '', /\btext-success-900-100\b/);
	assert.doesNotMatch(emailSuccessSpan.attribs?.class || '', /\btext-success-700-300\b/);

	const occurrenceErrorSpan = spans.find(
		(el) => getTextContent(el).trim() === '{occurrenceSaveError}'
	);
	assert.ok(occurrenceErrorSpan, 'Expected inline occurrenceSaveError alert <span>');
	assert.equal(occurrenceErrorSpan.attribs?.role, 'alert');
	assert.match(occurrenceErrorSpan.attribs?.class || '', /\btext-error-900-100\b/);
	assert.doesNotMatch(occurrenceErrorSpan.attribs?.class || '', /\btext-error-700-300\b/);
});

test('RideEditor restores keyboard focus after clear, remove, restore, and promote actions without dropping to document.body', async (t) => {
	const browser = await launchChromiumForRideEditor(t);
	if (!browser) return;

	const clientCacheDir = mkdtempSync(join(tmpdir(), '3fp-ride-editor-focus-restore-'));
	/** @type {import('node:http').Server | null} */
	let server = null;
	try {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'$app/navigation':
				'export const beforeNavigate = () => {}; export const goto = async () => {}; export const invalidateAll = async () => {}; export const refreshAll = async () => {};',
			'#lib/client/navigation': `export { createUnsavedNavigationGuard } from '/src/lib/client/navigationCore.js'; export const navigateAfterMutation = async (url) => { window.__NAVIGATED_TO = url; };`,
			'#lib/ai/assistantContext.svelte.js': `export function getAssistantContext() { return { register: () => () => {}, open: () => {} }; }`,
			'#lib/components/groups/HostOrganizationSelector.svelte': `<script>let { label = 'Host organization' } = $props();</script><div>{label}</div>`,
			'virtual:ride-editor-focus-entry': `
			import { mount } from 'svelte';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
			const target = document.getElementById('app');
			const props = window.__RIDE_EDITOR_PROPS || {};
			mount(RideEditor, { target, props });
		`
		};

		const buildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			publicDir: false,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
			},
			plugins: [
				{
					name: 'ride-editor-focus-virtuals',
					resolveId(id) {
						return id in virtualModules ? `\0${id}` : null;
					},
					load(id) {
						return id.startsWith('\0') && id.slice(1) in virtualModules
							? virtualModules[id.slice(1)]
							: null;
					}
				},
				svelte({ preprocess: vitePreprocess() })
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-editor-focus-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-editor-focus.js',
						assetFileNames: 'ride-editor-focus.[ext]'
					}
				}
			}
		});

		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		const jsChunk = outputs.find((item) => item.type === 'chunk');
		assert.ok(jsChunk, 'Expected compiled client bundle');

		const sampleSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#1e293b"/></svg>';

		server = createHttpServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/ride-editor-focus.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(jsChunk.code);
				return;
			}
			if (url.pathname.startsWith('/ride-photo-') && url.pathname.endsWith('.svg')) {
				res.writeHead(200, { 'content-type': 'image/svg+xml' });
				res.end(sampleSvg);
				return;
			}
			if (url.pathname === '/api/timezone') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ data: { timezone: 'America/Phoenix' } }));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div><script type="module" src="/ride-editor-focus.js"></script></body></html>`
			);
		});

		await new Promise((resolveListen) =>
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		assert.ok(address && typeof address === 'object');
		const baseUrl = `http://127.0.0.1:${address.port}`;

		const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		const page = await context.newPage();

		const getActiveElementInfo = () =>
			page.evaluate(() => {
				const el = document.activeElement;
				return {
					tagName: el?.tagName || '',
					id: el?.id || '',
					ariaLabel: el?.getAttribute('aria-label') || '',
					dataFocusKey: el?.getAttribute('data-focus-key') || '',
					text: (el?.textContent || '').replace(/\s+/g, ' ').trim(),
					isBody: el === document.body,
					value: el instanceof HTMLInputElement ? el.value : '',
					inEmailTemplateRow: Boolean(el?.closest('[data-email-template-row]')),
					inCoverMediaField: Boolean(el?.closest('.cover-media-field')),
					inRideImageCard: Boolean(el?.closest('.ride-image-card'))
				};
			});

		await page.addInitScript(
			({ props }) => {
				/** @type {any} */ (window).__RIDE_EDITOR_PROPS = props;
			},
			{
				props: {
					pageTitle: 'Manage Focus Test Ride',
					manageMode: true,
					currentUser: { id: 'host-1', email: 'host@3fp.org' },
					initialRide: {
						activity: {
							id: 'ride-focus-1',
							slug: 'focus-test-ride',
							title: 'Focus Test Ride',
							status: 'published',
							timezone: 'America/Phoenix',
							starts_at: '2026-12-12T14:00:00.000Z',
							ends_at: '2026-12-12T16:30:00.000Z',
							start_location_name: 'Tempe Beach Park',
							start_latitude: 33.4323,
							start_longitude: -111.9428,
							host_user_id: 'host-1'
						},
						rideDetails: {
							external_event_url: 'https://www.meetup.com/tempe-riders/events/123/',
							external_organizer_name: 'Tempe Valley Cyclists',
							image_urls: [
								`${baseUrl}/ride-photo-1.svg`,
								`${baseUrl}/ride-photo-2.svg`,
								`${baseUrl}/ride-photo-3.svg`
							],
							image_alt_by_url: {
								[`${baseUrl}/ride-photo-1.svg`]: 'Lead cover photo'
							},
							participant_visibility: 'public',
							is_no_drop: true
						},
						recurrenceRule: {
							frequency: 'weekly',
							interval_count: 1,
							by_weekdays: ['SA']
						},
						exclusions: [
							{ id: 'excl-1', starts_on: '2026-12-19', ends_on: '2026-12-19', note: 'Holiday 1' },
							{ id: 'excl-2', starts_on: '2026-12-26', ends_on: '2026-12-26', note: 'Holiday 2' },
							{ id: 'excl-3', starts_on: '2027-01-02', ends_on: '2027-01-02', note: 'Holiday 3' }
						],
						emailTemplates: [
							{
								id: 'tpl-1',
								name: 'Day before reminder',
								template_type: 'reminder',
								send_offset_minutes: 1440,
								subject: 'Ride tomorrow',
								body: 'See you there',
								is_active: true
							},
							{
								id: 'tpl-2',
								name: 'Morning check-in',
								template_type: 'reminder',
								send_offset_minutes: 120,
								subject: 'Ride soon',
								body: 'Bring water',
								is_active: true
							}
						],
						occurrences: []
					}
				}
			}
		);

		await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
		await page.locator('#ride-external-event-url').waitFor({ state: 'visible' });

		// 1. Clear external registration link -> refocuses #ride-external-event-url
		await page.getByRole('button', { name: 'Clear link' }).click();
		let active = await getActiveElementInfo();
		assert.equal(active.isBody, false, 'Focus must not drop to document.body after Clear link');
		assert.equal(active.id, 'ride-external-event-url');

		// 2. Clear external organizer name -> refocuses #ride-external-organizer-name
		await page.getByRole('button', { name: 'Clear organizer' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after Clear organizer'
		);
		assert.equal(active.id, 'ride-external-organizer-name');

		// 3. Remove skipped dates: last-row clamp -> surviving row input; middle/first -> surviving row input; final -> Add skip button
		await page.getByRole('button', { name: 'Remove skipped date 3' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing last skipped date'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Skip range start date 2');

		await page.getByRole('button', { name: 'Remove skipped date 1' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing first skipped date'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Skip range start date 1');

		await page.getByRole('button', { name: 'Remove skipped date 1' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing final skipped date'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Add skip/);

		// 4. Remove email templates: last-row clamp -> surviving template input; final -> Add template button
		await page.getByRole('button', { name: 'Remove, Morning check-in' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing last email template'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.value, 'Day before reminder');

		await page.getByRole('button', { name: 'Remove, Day before reminder' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing final email template'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Add template/);

		// 4b. Restore default reminder -> refocuses first restored template input
		await page.getByRole('button', { name: 'Restore default reminder' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after Restore default reminder'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.inEmailTemplateRow, true);

		// 5a. Promote gallery photo -> refocuses surviving gallery card button
		await page
			.locator('.ride-image-card')
			.nth(1)
			.getByRole('button', { name: 'Use as cover' })
			.click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after promoting gallery image to cover'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.inRideImageCard, true);
		assert.equal(active.text, 'Use as cover');

		// 5b. Remove images: gallery last-item clamp -> remaining gallery card button; final gallery -> Add gallery photos; final cover -> Cover upload trigger
		await page.getByRole('button', { name: 'Remove ride image 3' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing last gallery image'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.inRideImageCard, true);

		await page.getByRole('button', { name: 'Remove ride image 2' }).click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing final gallery image'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.dataFocusKey, 'ride-add-gallery-photos');

		const coverRemoveBtn = page.locator('.cover-media-preview-actions button', {
			hasText: 'Remove'
		});
		await coverRemoveBtn.waitFor({ state: 'visible' });
		await coverRemoveBtn.click();
		active = await getActiveElementInfo();
		assert.equal(
			active.isBody,
			false,
			'Focus must not drop to document.body after removing final cover image'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.inCoverMediaField, true);
		assert.match(active.text, /Upload photo/);

		await context.close();
	} finally {
		await browser.close();
		if (server) {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server?.close(() => resolveClose(undefined)));
		}
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
});
