import assert from 'node:assert/strict';
import test from 'node:test';
import {
	applyRideHostingMode,
	buildHostGroupOptions,
	buildOccurrenceDraft,
	buildRideSavePayload,
	filterHostGroupOptions,
	resolveInitialRideHostedMode,
	toLocalDateTimeValue
} from '#lib/rides/editorHelpers.js';
import {
	consumeSponsorshipRecoveryHandoff,
	SPONSORSHIP_RECOVERY_TTL_MS,
	stashSponsorshipRecoveryHandoff
} from '#lib/groups/sponsorshipHandoff.js';
import { resolveUpdatedRideHostUserId } from './eventSponsorshipsCore.js';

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
		endLocationName: '',
		endLocationAddress: ''
	});
});

test('filterHostGroupOptions keeps empty array on unmatched search instead of restoring all groups', () => {
	const groups = Array.from({ length: 400 }, (_, index) => ({
		id: `group-${index + 1}`,
		name: index === 12 ? 'Phoenix Spokes People' : `Cycling Club ${index + 1}`,
		slug: index === 12 ? 'phoenix-spokes-people' : `cycling-club-${index + 1}`
	}));
	const options = buildHostGroupOptions(groups);

	assert.equal(filterHostGroupOptions(options, '').length, 400);
	assert.equal(filterHostGroupOptions(options, '   ').length, 400);

	const byName = filterHostGroupOptions(options, 'spokes');
	assert.deepEqual(
		byName.map((item) => item.value),
		['group-13']
	);

	const bySlug = filterHostGroupOptions(options, 'PHOENIX-SPOKES');
	assert.deepEqual(
		bySlug.map((item) => item.value),
		['group-13']
	);

	const unmatched = filterHostGroupOptions(options, 'zzzz-nonexistent-org');
	assert.deepEqual(unmatched, []);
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
});
