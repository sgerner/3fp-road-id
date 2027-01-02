import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { build as buildVite } from 'vite';
import { HOST_GROUP_STATUS, getHostGroupBadgeMeta } from '../groups/hostGroupDirectory.js';
import {
	canUserManageGroupCore,
	createOrUpdateEventSponsorshipRequestCore,
	listGroupSponsorshipRequestsCore,
	reviewEventSponsorshipRequestCore,
	verifyPendingSponsorshipPreviewCore
} from './eventSponsorshipsCore.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const ICON_STUB_DATA_URL = `data:text/javascript;base64,${Buffer.from(
	'export default function IconStub() {}',
	'utf8'
).toString('base64')}`;

const NAVIGATION_STUB_DATA_URL = `data:text/javascript;base64,${Buffer.from(
	'export async function refreshPageData() {}',
	'utf8'
).toString('base64')}`;

const CONFIRM_DIALOG_STUB_DATA_URL = `data:text/javascript;base64,${Buffer.from(
	'export default function ConfirmDialogStub() {}',
	'utf8'
).toString('base64')}`;

/**
 * @param {string} relativePath
 */
async function loadCompiledServerComponent(relativePath) {
	const fullPath = path.join(repoRoot, relativePath);
	const source = fs.readFileSync(fullPath, 'utf8');
	const compiled = compile(source, {
		filename: fullPath,
		generate: 'server'
	});

	const svelteUrl = import.meta.resolve('svelte');
	const svelteServerUrl = import.meta.resolve('svelte/internal/server');
	const hostGroupDirUrl = import.meta.resolve('../groups/hostGroupDirectory.js');
	const formControlHelpersUrl = import.meta.resolve('../ui/formControlHelpers.js');

	let code = compiled.js.code
		.replaceAll("'svelte'", JSON.stringify(svelteUrl))
		.replaceAll("'svelte/internal/server'", JSON.stringify(svelteServerUrl))
		.replaceAll("'#lib/groups/hostGroupDirectory'", JSON.stringify(hostGroupDirUrl))
		.replaceAll("'#lib/ui/formControlHelpers'", JSON.stringify(formControlHelpersUrl))
		.replaceAll("'#lib/client/navigation'", JSON.stringify(NAVIGATION_STUB_DATA_URL))
		.replaceAll(
			"'#lib/components/ui/ConfirmDialog.svelte'",
			JSON.stringify(CONFIRM_DIALOG_STUB_DATA_URL)
		);

	code = code.replace(/'@lucide\/svelte\/icons\/[^']+'/g, JSON.stringify(ICON_STUB_DATA_URL));

	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	const mod = await import(dataUrl);
	return mod.default;
}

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

test('HostOrganizationSelector renders square markers, a single active status fill, zero nested cards, and at most one Host independently button per state', async () => {
	const HostOrganizationSelector = await loadCompiledServerComponent(
		'src/lib/components/groups/HostOrganizationSelector.svelte'
	);

	const hostGroups = [
		{
			id: 'group-managed',
			name: 'Tempe Bicycle Action Group',
			slug: 'tbag',
			city: 'Tempe',
			stateRegion: 'AZ',
			status: HOST_GROUP_STATUS.MANAGED,
			isClaimed: true,
			canManage: true
		},
		{
			id: 'group-external',
			name: 'Desert Wheelmen',
			slug: 'desert-wheelmen',
			city: 'Phoenix',
			stateRegion: 'AZ',
			status: HOST_GROUP_STATUS.EXTERNAL,
			isClaimed: true,
			canManage: false
		},
		{
			id: 'group-external-2',
			name: 'Sonoran Velo',
			slug: 'sonoran-velo',
			city: 'Scottsdale',
			stateRegion: 'AZ',
			status: HOST_GROUP_STATUS.EXTERNAL,
			isClaimed: true,
			canManage: false
		},
		{
			id: 'group-unclaimed',
			name: 'Mesa Commuters',
			slug: 'mesa-commuters',
			city: 'Mesa',
			stateRegion: 'AZ',
			status: HOST_GROUP_STATUS.UNCLAIMED,
			isClaimed: false,
			canManage: false
		}
	];

	// 1. Default personal-hosting state: zero "Host independently" reset buttons, zero filled legend pills
	const defaultRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: '',
			sponsorshipGroupId: '',
			activeSponsorshipRequest: null
		}
	});
	const defaultDoc = parseDocument(defaultRender.body);
	const defaultButtons = findElements(defaultDoc, (el) => el.name === 'button');
	const defaultResetButtons = defaultButtons.filter((btn) =>
		/host independently/i.test(getTextContent(btn))
	);
	assert.equal(defaultResetButtons.length, 0);
	assert.doesNotMatch(defaultRender.body, /preset-tonal-/);
	assert.doesNotMatch(defaultRender.body, /bg-surface-900/);

	// 2. Managed organization attached: exactly one "Host independently" reset button
	const attachedRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: 'group-managed',
			sponsorshipGroupId: '',
			activeSponsorshipRequest: null
		}
	});
	const attachedDoc = parseDocument(attachedRender.body);
	const attachedResetButtons = findElements(
		attachedDoc,
		(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
	);
	assert.equal(attachedResetButtons.length, 1);

	// 3a. Staged sponsorship when hostGroupId is empty (unhosted staging): renders Cancel without Host independently, and omits Send sponsorship request
	const unhostedStagedRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: '',
			sponsorshipGroupId: 'group-external',
			sponsorshipMessage: 'Co-host request',
			activeSponsorshipRequest: null
		}
	});
	const unhostedStagedDoc = parseDocument(unhostedStagedRender.body);
	const unhostedStagedResetButtons = findElements(
		unhostedStagedDoc,
		(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
	);
	const unhostedStagedCancelButtons = findElements(
		unhostedStagedDoc,
		(el) => el.name === 'button' && /^\s*cancel\s*$/i.test(getTextContent(el))
	);
	const unhostedStagedSendButtons = findElements(
		unhostedStagedDoc,
		(el) => el.name === 'button' && /send sponsorship request/i.test(getTextContent(el))
	);
	assert.equal(unhostedStagedResetButtons.length, 0);
	assert.equal(unhostedStagedCancelButtons.length, 1);
	assert.equal(unhostedStagedSendButtons.length, 0);
	assert.match(getTextContent(unhostedStagedDoc), /Desert Wheelmen/);

	// 3b. Staged sponsorship over an existing attached hostGroupId: renders staged org, Cancel + single Host independently button, and omits Send sponsorship request
	const stagedRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: 'group-managed',
			sponsorshipGroupId: 'group-external',
			sponsorshipMessage: 'Co-host request',
			activeSponsorshipRequest: null
		}
	});
	const stagedDoc = parseDocument(stagedRender.body);
	const stagedResetButtons = findElements(
		stagedDoc,
		(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
	);
	const stagedCancelButtons = findElements(
		stagedDoc,
		(el) => el.name === 'button' && /^\s*cancel\s*$/i.test(getTextContent(el))
	);
	const stagedSendButtons = findElements(
		stagedDoc,
		(el) => el.name === 'button' && /send sponsorship request/i.test(getTextContent(el))
	);
	assert.equal(stagedResetButtons.length, 1);
	assert.equal(stagedCancelButtons.length, 1);
	assert.equal(stagedSendButtons.length, 0);
	assert.match(getTextContent(stagedDoc), /Desert Wheelmen/);
	assert.doesNotMatch(stagedRender.body, /bg-surface-900/);

	// 4a. Pending sponsorship request: single "Cancel request" action, zero duplicate "Host independently" buttons
	const pendingRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: '',
			sponsorshipGroupId: '',
			activeSponsorshipRequest: {
				id: 'req-1',
				status: 'pending',
				groupId: 'group-external',
				groupName: 'Desert Wheelmen',
				message: 'Please sponsor'
			}
		}
	});
	const pendingDoc = parseDocument(pendingRender.body);
	const pendingCancelButtons = findElements(
		pendingDoc,
		(el) => el.name === 'button' && /cancel request/i.test(getTextContent(el))
	);
	const pendingResetButtons = findElements(
		pendingDoc,
		(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
	);
	assert.equal(pendingCancelButtons.length, 1);
	assert.equal(pendingResetButtons.length, 0);

	// 4b. Pending sponsorship + managed club selected: keeps Pending approval and Cancel request visible alongside managed club cancellation warning
	const pendingWithManagedRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: 'group-managed',
			sponsorshipGroupId: '',
			activeSponsorshipRequest: {
				id: 'req-1',
				status: 'pending',
				groupId: 'group-external',
				groupName: 'Desert Wheelmen',
				message: 'Please sponsor'
			}
		}
	});
	const pendingWithManagedDoc = parseDocument(pendingWithManagedRender.body);
	const pendingWithManagedText = getTextContent(pendingWithManagedDoc);
	assert.match(pendingWithManagedText, /Pending approval/i);
	assert.match(pendingWithManagedText, /Desert Wheelmen/);
	assert.match(pendingWithManagedText, /Tempe Bicycle Action Group/);
	assert.match(pendingWithManagedText, /will cancel your pending sponsorship request/i);
	assert.equal(
		findElements(
			pendingWithManagedDoc,
			(el) => el.name === 'button' && /cancel request/i.test(getTextContent(el))
		).length,
		1
	);
	assert.equal(
		findElements(
			pendingWithManagedDoc,
			(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
		).length,
		1
	);

	// 4c. Pending sponsorship + staged replacement organization: stacks Pending approval + Cancel request above staged organization + Cancel
	const pendingWithStagedRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: '',
			sponsorshipGroupId: 'group-external-2',
			sponsorshipMessage: 'Replacement request',
			activeSponsorshipRequest: {
				id: 'req-1',
				status: 'pending',
				groupId: 'group-external',
				groupName: 'Desert Wheelmen',
				message: 'Please sponsor'
			}
		}
	});
	const pendingWithStagedDoc = parseDocument(pendingWithStagedRender.body);
	const pendingWithStagedText = getTextContent(pendingWithStagedDoc);
	assert.match(pendingWithStagedText, /Pending approval/i);
	assert.match(pendingWithStagedText, /Desert Wheelmen/);
	assert.match(pendingWithStagedText, /Sonoran Velo/);
	assert.equal(
		findElements(
			pendingWithStagedDoc,
			(el) => el.name === 'button' && /cancel request/i.test(getTextContent(el))
		).length,
		1
	);
	assert.equal(
		findElements(
			pendingWithStagedDoc,
			(el) => el.name === 'button' && /^\s*cancel\s*$/i.test(getTextContent(el))
		).length,
		1
	);
	assert.equal(
		findElements(
			pendingWithStagedDoc,
			(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
		).length,
		0
	);

	// 5. Declined sponsorship request: already under personal hosting (zero duplicate reset buttons) and renders decisionNote
	const declinedRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: '',
			sponsorshipGroupId: '',
			activeSponsorshipRequest: {
				id: 'req-2',
				status: 'declined',
				groupName: 'Desert Wheelmen',
				decisionNote: 'Schedule conflict'
			}
		}
	});
	const declinedDoc = parseDocument(declinedRender.body);
	const declinedResetButtons = findElements(
		declinedDoc,
		(el) => el.name === 'button' && /host independently/i.test(getTextContent(el))
	);
	assert.equal(declinedResetButtons.length, 0);
	assert.match(getTextContent(declinedDoc), /Schedule conflict/);

	// Marker metadata includes square marker color classes
	assert.equal(getHostGroupBadgeMeta(HOST_GROUP_STATUS.MANAGED).markerClass, 'bg-success-500');
	assert.equal(getHostGroupBadgeMeta(HOST_GROUP_STATUS.EXTERNAL).markerClass, 'bg-secondary-500');
	assert.equal(getHostGroupBadgeMeta(HOST_GROUP_STATUS.UNCLAIMED).markerClass, 'bg-warning-500');
});

test('GroupSponsorshipQueue hides 0 Pending badge, renders decision notes, and reviewEventSponsorshipRequestCore caps decisionNote at 1,000 chars', async () => {
	const GroupSponsorshipQueue = await loadCompiledServerComponent(
		'src/lib/components/groups/GroupSponsorshipQueue.svelte'
	);

	// Reviewed-only queue: no "0 Pending" badge, renders decision note
	const reviewedOnlyRender = render(GroupSponsorshipQueue, {
		props: {
			groupSlug: 'desert-wheelmen',
			initialRequests: [
				{
					id: 'req-declined',
					eventType: 'ride',
					status: 'declined',
					eventTitle: 'Canal Twilight Ride',
					eventPublicPath: '/ride/canal-twilight-ride',
					requesterName: 'Alex Rider',
					decisionNote: 'Already hosting our annual banquet that evening.'
				}
			]
		}
	});
	const reviewedDoc = parseDocument(reviewedOnlyRender.body);
	const reviewedText = getTextContent(reviewedDoc);
	assert.doesNotMatch(reviewedText, /\b0\s+Pending\b/i);
	assert.match(reviewedText, /Already hosting our annual banquet that evening\./);
	assert.doesNotMatch(reviewedOnlyRender.body, /preset-tonal-/);

	// Pending queue: renders active pending count badge
	const pendingRender = render(GroupSponsorshipQueue, {
		props: {
			groupSlug: 'desert-wheelmen',
			initialRequests: [
				{
					id: 'req-pending-1',
					eventType: 'ride',
					status: 'pending',
					eventTitle: 'Sunrise Loop',
					eventPublicPath: '/ride/sunrise-loop',
					requesterName: 'Alex Rider',
					message: 'Can we list Desert Wheelmen as sponsor?'
				}
			]
		}
	});
	assert.match(getTextContent(parseDocument(pendingRender.body)), /\b1\s+Pending\b/i);

	// Verify 1,000-character decisionNote cap in reviewEventSponsorshipRequestCore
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
				id: 'ride-1',
				activity_type: 'ride',
				title: 'Sunrise Loop',
				slug: 'sunrise-loop',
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

	const mockClient = {
		from(table) {
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {any} */
			let pendingInsert = null;
			/** @type {any} */
			let pendingUpdate = null;
			/** @type {any} */
			let headOptions = null;

			const exec = () => {
				const rows = state[table];
				if (pendingInsert) {
					const row = { id: 'req-cap-1', ...pendingInsert };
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
				select(_cols, options) {
					headOptions = options || null;
					return this;
				},
				insert(payload) {
					pendingInsert = payload;
					return this;
				},
				update(patch) {
					pendingUpdate = patch;
					return this;
				},
				eq(col, val) {
					filters.push((r) => String(r[col] ?? '') === String(val ?? ''));
					return this;
				},
				in(col, vals) {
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
					return Promise.resolve({ data: res.data?.[0] ?? null, error: null });
				},
				single() {
					const res = exec();
					return Promise.resolve({ data: res.data?.[0] ?? null, error: null });
				},
				then(resolve, reject) {
					return Promise.resolve(exec()).then(resolve, reject);
				}
			};
		}
	};

	await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'organizer-1', email: 'alex@example.org' },
		eventType: 'ride',
		eventId: 'ride-1',
		groupId: 'group-1',
		sendEmailFn: async () => {}
	});

	const overlongNote = 'x'.repeat(1350);
	const declined = await reviewEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'owner-1', email: 'owner@example.org' },
		groupSlug: 'desert-wheelmen',
		requestId: 'req-cap-1',
		decision: 'decline',
		decisionNote: overlongNote,
		invalidateGroupCacheFn: () => {},
		sendEmailFn: async () => {}
	});
	assert.equal(declined.ok, true);
	assert.equal(state.event_sponsorship_requests[0].status, 'declined');
	assert.equal(state.event_sponsorship_requests[0].decision_note.length, 1000);

	const listed = await listGroupSponsorshipRequestsCore({
		serviceSupabase: mockClient,
		groupId: 'group-1',
		group: state.groups[0]
	});
	assert.equal(listed.length, 1);
	assert.equal(listed[0]?.decisionNote?.length, 1000);
});

test('route and editor contracts: POST /api/rides returns sponsorshipWarning on 201, editors unify save-time sponsorship submission without inline send, and logged-out new-event loads gate loadHostGroupDirectory', () => {
	const ridesApiSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/api/rides/+server.js'),
		'utf8'
	);
	assert.match(ridesApiSource, /finalizeRideMutation\(\{[\s\S]*?includeSponsorshipWarning:\s*true/);
	assert.match(ridesApiSource, /status:\s*201/);

	const rideMutationsSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/server/rideMutations.js'),
		'utf8'
	);
	assert.match(rideMutationsSource, /sponsorshipWarning\s*=\s*[\s\S]*sponsorshipResult\.error/);
	assert.match(
		rideMutationsSource,
		/\.\.\.\(includeSponsorshipWarning\s*&&\s*sponsorshipWarning\s*\?\s*\{\s*sponsorshipWarning\s*\}\s*:\s*\{\}\)/
	);

	const hostSelectorSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/HostOrganizationSelector.svelte'),
		'utf8'
	);
	assert.doesNotMatch(hostSelectorSource, /immediateSponsorshipMode/);
	assert.doesNotMatch(hostSelectorSource, /Send sponsorship request/);

	const rideEditorSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	assert.doesNotMatch(rideEditorSource, /immediateSponsorshipMode/);
	assert.doesNotMatch(rideEditorSource, /preset-tonal-secondary/);
	assert.match(rideEditorSource, /stashSponsorshipRecoveryHandoff\('ride'/);
	assert.match(rideEditorSource, /consumeSponsorshipRecoveryHandoff\('ride'/);

	const volunteerEditSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/[slug]/edit/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(volunteerEditSource, /immediateSponsorshipMode/);
	assert.match(
		volunteerEditSource,
		/function computeFullStateSignature[\s\S]*?sponsorshipGroupId[\s\S]*?sponsorshipMessage/
	);
	assert.match(
		volunteerEditSource,
		/async function executeSave[\s\S]*?fetch\('\/api\/event-sponsorship-requests',\s*\{\s*method:\s*'POST'/
	);

	const groupManagePageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/groups/[slug]/manage/+page.svelte'),
		'utf8'
	);
	assert.match(groupManagePageSource, /\{#if\s+sponsorshipRequests\.length\s*>\s*0\}/);

	const groupQueueSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/groups/GroupSponsorshipQueue.svelte'),
		'utf8'
	);
	assert.match(groupQueueSource, /MAX_DECISION_NOTE_LENGTH\s*=\s*1000/);
	assert.match(groupQueueSource, /maxlength=\{MAX_DECISION_NOTE_LENGTH\}/);
	assert.match(groupQueueSource, /decisionNote/);
	assert.match(groupQueueSource, /refreshPageData\(\)/);

	const rideNewServerSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/ride/new/+page.server.js'),
		'utf8'
	);
	assert.match(rideNewServerSource, /if\s*\(\s*!user\?\.id\s*\)\s*\{[\s\S]*?hostGroups:\s*\[\]/);

	const volunteerNewServerSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/new/+page.server.js'),
		'utf8'
	);
	assert.match(volunteerNewServerSource, /if\s*\(\s*!userId\s*\)\s*\{[\s\S]*?hostGroups:\s*\[\]/);
});

test('site admins without group_members create and update ride sponsorships with 201/200 while direct club managers, volunteer admins, review queues, and draft previews keep expected access', async () => {
	/** @type {Record<string, any[]>} */
	const state = {
		groups: [
			{
				id: 'group-claimed',
				name: 'Desert Wheelmen',
				slug: 'desert-wheelmen',
				city: 'Phoenix',
				state_region: 'AZ',
				public_contact_email: 'club@example.org'
			},
			{
				id: 'group-admin-owned',
				name: 'Admin Cycling Club',
				slug: 'admin-cycling-club',
				city: 'Tempe',
				state_region: 'AZ',
				public_contact_email: 'adminclub@example.org'
			}
		],
		group_members: [
			{ group_id: 'group-claimed', user_id: 'club-owner-1', role: 'owner' },
			{ group_id: 'group-admin-owned', user_id: 'club-owner-1', role: 'owner' },
			{ group_id: 'group-admin-owned', user_id: 'site-admin-1', role: 'admin' }
		],
		profiles: [
			{
				user_id: 'site-admin-1',
				full_name: 'Site Admin',
				email: 'admin@3fp.org',
				admin: true
			},
			{
				user_id: 'club-owner-1',
				full_name: 'Club Owner',
				email: 'owner@example.org',
				admin: false
			}
		],
		activity_events: [
			{
				id: 'ride-admin-1',
				activity_type: 'ride',
				title: 'Admin Community Ride',
				slug: 'admin-community-ride',
				status: 'draft',
				starts_at: '2026-12-18T15:00:00.000Z',
				timezone: 'America/Phoenix',
				host_user_id: 'site-admin-1',
				created_by_user_id: 'site-admin-1',
				host_group_id: null,
				contact_email: 'admin@3fp.org'
			}
		],
		volunteer_events: [
			{
				id: 'vol-admin-1',
				title: 'Admin Volunteer Clinic',
				slug: 'admin-volunteer-clinic',
				status: 'draft',
				event_start: '2026-12-19T15:00:00.000Z',
				timezone: 'America/Phoenix',
				host_user_id: 'site-admin-1',
				created_by_user_id: 'site-admin-1',
				host_group_id: null,
				contact_email: 'admin@3fp.org'
			}
		],
		activity_hosts: [],
		volunteer_event_hosts: [],
		event_sponsorship_requests: []
	};

	let nextReqNum = 1;
	const mockClient = {
		/** @param {string} table */
		from(table) {
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {any} */
			let pendingInsert = null;
			/** @type {any} */
			let pendingUpdate = null;
			/** @type {any} */
			let headOptions = null;

			const exec = () => {
				const rows = state[table];
				if (pendingInsert) {
					const row = { id: `req-admin-${nextReqNum++}`, ...pendingInsert };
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
				/**
				 * @param {any} _cols
				 * @param {any} [options]
				 */
				select(_cols, options) {
					headOptions = options || null;
					return this;
				},
				/** @param {any} payload */
				insert(payload) {
					pendingInsert = payload;
					return this;
				},
				/** @param {any} patch */
				update(patch) {
					pendingUpdate = patch;
					return this;
				},
				/**
				 * @param {string} col
				 * @param {any} val
				 */
				eq(col, val) {
					filters.push((r) => String(r[col] ?? '') === String(val ?? ''));
					return this;
				},
				/**
				 * @param {string} col
				 * @param {any[]} vals
				 */
				in(col, vals) {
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
					return Promise.resolve({ data: res.data?.[0] ?? null, error: null });
				},
				single() {
					const res = exec();
					return Promise.resolve({ data: res.data?.[0] ?? null, error: null });
				},
				/**
				 * @param {any} resolve
				 * @param {any} reject
				 */
				then(resolve, reject) {
					return Promise.resolve(exec()).then(resolve, reject);
				}
			};
		}
	};

	// 1. Site admin without group_members creates (201) and updates (200) a ride sponsorship request
	const createdRideSponsorship = await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'site-admin-1', email: 'admin@3fp.org' },
		eventType: 'ride',
		eventId: 'ride-admin-1',
		groupId: 'group-claimed',
		message: 'Initial co-host note',
		sendEmailFn: async () => {}
	});
	assert.equal(createdRideSponsorship.ok, true);
	assert.equal(createdRideSponsorship.status, 201);

	const updatedRideSponsorship = await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'site-admin-1', email: 'admin@3fp.org' },
		eventType: 'ride',
		eventId: 'ride-admin-1',
		groupId: 'group-claimed',
		message: 'Updated co-host note',
		sendEmailFn: async () => {}
	});
	assert.equal(updatedRideSponsorship.ok, true);
	assert.equal(updatedRideSponsorship.status, 200);
	assert.equal(updatedRideSponsorship.data?.message, 'Updated co-host note');

	// 2. Site admin WITH direct group_members role on a ride still receives 409 GROUP_ALREADY_MANAGED
	const directManagedRideSponsorship = await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'site-admin-1', email: 'admin@3fp.org' },
		eventType: 'ride',
		eventId: 'ride-admin-1',
		groupId: 'group-admin-owned',
		sendEmailFn: async () => {}
	});
	assert.equal(directManagedRideSponsorship.ok, false);
	assert.equal(directManagedRideSponsorship.status, 409);
	assert.equal(directManagedRideSponsorship.code, 'GROUP_ALREADY_MANAGED');

	// 3. Site admin on a volunteer event still receives 409 GROUP_ALREADY_MANAGED (can attach directly)
	const volunteerAdminSponsorship = await createOrUpdateEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'site-admin-1', email: 'admin@3fp.org' },
		eventType: 'volunteer',
		eventId: 'vol-admin-1',
		groupId: 'group-claimed',
		sendEmailFn: async () => {}
	});
	assert.equal(volunteerAdminSponsorship.ok, false);
	assert.equal(volunteerAdminSponsorship.status, 409);
	assert.equal(volunteerAdminSponsorship.code, 'GROUP_ALREADY_MANAGED');

	// 4. Site admin keeps access for group management checks, draft previews, and sponsorship review queues
	assert.equal(
		await canUserManageGroupCore(mockClient, mockClient, 'site-admin-1', 'group-claimed'),
		true
	);
	const preview = await verifyPendingSponsorshipPreviewCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		userId: 'site-admin-1',
		eventType: 'ride',
		slug: 'admin-community-ride'
	});
	assert.equal(preview?.request?.groupId, 'group-claimed');

	const reviewedByAdmin = await reviewEventSponsorshipRequestCore({
		supabase: mockClient,
		serviceSupabase: mockClient,
		user: { id: 'site-admin-1', email: 'admin@3fp.org' },
		groupSlug: 'desert-wheelmen',
		requestId: 'req-admin-1',
		decision: 'decline',
		decisionNote: 'Reviewed by site admin',
		invalidateGroupCacheFn: () => {},
		sendEmailFn: async () => {}
	});
	assert.equal(reviewedByAdmin.ok, true);
});

/**
 * @param {any} t
 */
async function launchChromiumForSponsorshipTests(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND, MAP i.pravatar.cc ~NOTFOUND'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright regression test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

test('browser regressions: repeated Unhosted selection preserves cancellation through save, and RideEditor + Volunteer builder preserve save error/retry with sessionStorage disabled or throwing', async (t) => {
	const browser = await launchChromiumForSponsorshipTests(t);
	if (!browser) return;

	/** @type {Map<string, any>} */
	const fixtures = new Map();
	let nextFixtureId = 1;
	/** @param {any} payload */
	const registerFixture = (payload) => {
		const id = String(nextFixtureId++);
		fixtures.set(id, payload);
		return id;
	};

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
				if (typeof window !== 'undefined' && typeof window.__TEST_GOTO === 'function') {
					return window.__TEST_GOTO(String(url), opts);
				}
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
		'virtual:sponsorship-flow-harness': `
			import { mount, unmount } from 'svelte';
			import RideEditor from '/src/lib/components/ride/RideEditor.svelte';
			import VolunteerNewPage from '/src/routes/volunteer/new/+page.svelte';
			import VolunteerEditPage from '/src/routes/volunteer/[slug]/edit/+page.svelte';

			const target = document.getElementById('app');
			const flow = window.__FIXTURE_FLOW;
			const cfg = window.__FIXTURE_DATA;
			window.__NAVIGATIONS = [];

			if (flow === 'ride') {
				let currentApp = mount(RideEditor, {
					target,
					props: cfg.initialProps
				});
				window.__TEST_GOTO = async (url, opts) => {
					window.__NAVIGATIONS.push({ url, opts });
					if (cfg.throwOnGoto) {
						throw new Error('Simulated navigation failure');
					}
					if (cfg.managePropsOnRedirect && url.endsWith('/manage')) {
						await unmount(currentApp);
						target.innerHTML = '';
						currentApp = mount(RideEditor, {
							target,
							props: cfg.managePropsOnRedirect
						});
					}
				};
			} else if (flow === 'volunteer-edit') {
				mount(VolunteerEditPage, {
					target,
					props: { data: cfg.editData }
				});
			} else {
				let currentApp = mount(VolunteerNewPage, {
					target,
					props: { data: cfg.newData }
				});
				window.__TEST_GOTO = async (url, opts) => {
					window.__NAVIGATIONS.push({ url, opts });
					if (cfg.throwOnGoto) {
						throw new Error('Simulated volunteer navigation failure');
					}
					if (cfg.editDataOnRedirect && url.endsWith('/edit')) {
						await unmount(currentApp);
						target.innerHTML = '';
						currentApp = mount(VolunteerEditPage, {
							target,
							props: { data: cfg.editDataOnRedirect }
						});
					}
				};
			}

			window.__TEST_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: repoRoot,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(repoRoot, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'sponsorship-reg-virtuals',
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
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:sponsorship-flow-harness',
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
	if (!harnessJs) {
		throw new Error('Expected in-memory harness.js build output');
	}

	let currentFixtureId = '';

	/**
	 * @param {http.IncomingMessage} req
	 * @returns {Promise<string>}
	 */
	const readRequestBody = (req) =>
		new Promise((resolveBody) => {
			/** @type {Buffer[]} */
			const chunks = [];
			req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
			req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
			req.on('error', () => resolveBody(''));
		});

	/**
	 * @param {http.ServerResponse} res
	 * @param {number} status
	 * @param {any} body
	 */
	const sendJson = (res, status, body) => {
		res.statusCode = status;
		res.setHeader('content-type', 'application/json; charset=utf-8');
		res.end(JSON.stringify(body));
	};

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			if (url.pathname === '/__harness.css') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/css; charset=utf-8');
				res.end(harnessCss);
				return;
			}
			if (url.pathname.startsWith('/api/')) {
				let fixtureId = currentFixtureId;
				const referer = req.headers.referer;
				if (typeof referer === 'string') {
					try {
						fixtureId = new URL(referer).searchParams.get('id') || fixtureId;
					} catch {
						// Ignore malformed referer
					}
				}
				const fixture = fixtures.get(fixtureId);
				if (fixture && typeof fixture.handleApi === 'function') {
					const rawBody = await readRequestBody(req);
					await fixture.handleApi(req, res, url, rawBody, sendJson);
					return;
				}
				sendJson(res, 200, { data: {} });
				return;
			}
			if (url.pathname.startsWith('/__test/')) {
				const id = url.searchParams.get('id') || '';
				currentFixtureId = id;
				const fixtureData = fixtures.get(id) || {};
				const { handleApi: _omitHandler, ...serializableFixture } = fixtureData;
				const serialized = JSON.stringify(serializableFixture).replace(/</g, '\\u003c');
				const flow =
					url.pathname === '/__test/ride-flow'
						? 'ride'
						: url.pathname === '/__test/volunteer-edit-flow'
							? 'volunteer-edit'
							: 'volunteer';
				const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><link rel="icon" href="data:," />${harnessCss ? '<link rel="stylesheet" href="/__harness.css" />' : ''}</head>
<body>
<div id="app"></div>
<script>window.__FIXTURE_FLOW = ${JSON.stringify(flow)}; window.__FIXTURE_DATA = ${serialized};</script>
<script type="module" src="/__harness.js"></script>
</body></html>`;
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}
			res.statusCode = 404;
			res.end('Not found');
		} catch (err) {
			res.statusCode = 500;
			res.end(err instanceof Error ? err.stack : String(err));
		}
	});

	await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise(null)));
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	const baseUrl = `http://127.0.0.1:${port}`;

	/**
	 * @param {import('playwright').BrowserContext} context
	 * @param {string} targetUrl
	 */
	const gotoFixturePage = async (context, targetUrl) => {
		const page = await context.newPage();
		await page.goto(targetUrl, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
			timeout: 30_000
		});
		return page;
	};

	t.after(async () => {
		await browser.close();
		await new Promise((resolvePromise) => server.close(() => resolvePromise(null)));
	});

	const hostGroups = [
		{
			id: 'group-managed',
			name: 'Tempe Bicycle Action Group',
			slug: 'tbag',
			city: 'Tempe',
			stateRegion: 'AZ',
			status: HOST_GROUP_STATUS.MANAGED,
			selection_status: HOST_GROUP_STATUS.MANAGED,
			isClaimed: true,
			canManage: true
		},
		{
			id: 'group-external',
			name: 'Desert Wheelmen',
			slug: 'desert-wheelmen',
			city: 'Phoenix',
			stateRegion: 'AZ',
			status: HOST_GROUP_STATUS.EXTERNAL,
			selection_status: HOST_GROUP_STATUS.EXTERNAL,
			isClaimed: true,
			canManage: false
		}
	];

	// 1. Repeatedly selecting Unhosted in mounted RideEditor preserves persisted pending request and sends cancelPendingSponsorship: true on save (including after transient cancellation warning)
	{
		const context = await browser.newContext();
		/** @type {any[]} */
		const putBodies = [];
		let putCount = 0;

		const fixtureId = registerFixture({
			/**
			 * @param {http.IncomingMessage} req
			 * @param {http.ServerResponse} res
			 * @param {URL} url
			 * @param {string} rawBody
			 * @param {(res: http.ServerResponse, status: number, body: any) => void} replyJson
			 */
			handleApi(req, res, url, rawBody, replyJson) {
				if (url.pathname === '/api/rides/ride-manage-1' && req.method === 'PUT') {
					putCount += 1;
					const body = JSON.parse(rawBody || '{}');
					putBodies.push(body);
					if (putCount === 1) {
						replyJson(res, 200, {
							data: {
								activity: {
									id: 'ride-manage-1',
									slug: 'sunrise-loop',
									host_user_id: null,
									host_group_id: null
								}
							},
							sponsorshipRequest: null,
							sponsorshipWarning: 'Unable to cancel pending sponsorship request right now.'
						});
						return;
					}
					replyJson(res, 200, {
						data: {
							activity: {
								id: 'ride-manage-1',
								slug: 'sunrise-loop',
								host_user_id: null,
								host_group_id: null
							}
						},
						sponsorshipRequest: null
					});
					return;
				}
				replyJson(res, 200, { data: {} });
			},
			initialProps: {
				pageTitle: 'Manage Ride',
				manageMode: true,
				hostGroups,
				currentUser: { id: 'organizer-1', email: 'alex@example.org' },
				initialRide: {
					activity: {
						id: 'ride-manage-1',
						title: 'Sunrise Loop',
						slug: 'sunrise-loop',
						status: 'published',
						timezone: 'America/Phoenix',
						host_user_id: 'organizer-1',
						host_group_id: null,
						starts_at: '2026-12-10T15:00:00.000Z',
						ends_at: '2026-12-10T17:00:00.000Z',
						start_location_name: 'Civic Space Park',
						start_latitude: 33.4526,
						start_longitude: -112.074,
						contact_email: 'alex@example.org'
					},
					rideDetails: {}
				},
				initialSponsorshipRequest: {
					id: 'req-pending-1',
					status: 'pending',
					groupId: 'group-external',
					groupName: 'Desert Wheelmen',
					message: 'Please sponsor'
				}
			}
		});

		const page = await gotoFixturePage(context, `${baseUrl}/__test/ride-flow?id=${fixtureId}`);

		const unhostedBtn = page.getByRole('button', { name: 'Unhosted ride', exact: true });
		const hostedBtn = page.getByRole('button', { name: 'Hosted ride', exact: true });
		const saveBtn = page.getByRole('button', { name: 'Save changes', exact: true }).first();

		// Select Unhosted twice, toggle Hosted (verifying persisted pending request is still visible), then select Unhosted twice more
		await unhostedBtn.click();
		await unhostedBtn.click();
		await hostedBtn.click();
		assert.equal(await page.getByText('Desert Wheelmen', { exact: true }).isVisible(), true);
		await unhostedBtn.click();
		await unhostedBtn.click();

		// First save: cancellation fails on server -> warning banner renders and state stays preserved
		await saveBtn.click();
		await page.getByRole('alert').waitFor({ state: 'visible' });
		assert.equal(putBodies.length, 1);
		assert.equal(putBodies[0].isHost, false);
		assert.equal(putBodies[0].hostGroupId, null);
		assert.equal(putBodies[0].cancelPendingSponsorship, true);
		assert.match(
			await page.getByRole('alert').innerText(),
			/Unable to cancel pending sponsorship request right now/i
		);

		// Second save: still sends cancelPendingSponsorship: true and succeeds cleanly
		await saveBtn.click();
		await page.waitForFunction(() => {
			const win = /** @type {any} */ (window);
			return (win.__NAVIGATIONS?.length ?? 0) === 1;
		});
		assert.equal(putBodies.length, 2);
		assert.equal(putBodies[1].isHost, false);
		assert.equal(putBodies[1].cancelPendingSponsorship, true);

		await context.close();
	}

	// 2. RideEditor create -> manage redirect AND navigation-throw fallback preserve save error/retry when sessionStorage is completely disabled / throwing
	for (const throwOnGoto of [false, true]) {
		const context = await browser.newContext();
		await context.addInitScript(() => {
			Object.defineProperty(window, 'sessionStorage', {
				configurable: true,
				get() {
					throw new DOMException('sessionStorage is disabled', 'SecurityError');
				}
			});
		});
		/** @type {any[]} */
		const retryBodies = [];

		const fixtureId = registerFixture({
			throwOnGoto,
			/**
			 * @param {http.IncomingMessage} req
			 * @param {http.ServerResponse} res
			 * @param {URL} url
			 * @param {string} rawBody
			 * @param {(res: http.ServerResponse, status: number, body: any) => void} replyJson
			 */
			handleApi(req, res, url, rawBody, replyJson) {
				if (url.pathname === '/api/rides' && req.method === 'POST') {
					replyJson(res, 201, {
						data: {
							activity: {
								id: 'ride-created-no-storage',
								slug: 'desert-dawn-ride',
								title: 'Desert Dawn Ride',
								host_user_id: 'organizer-1',
								host_group_id: null
							}
						},
						sponsorshipRequest: null,
						sponsorshipWarning: 'Sponsorship queue temporarily unavailable.'
					});
					return;
				}
				if (url.pathname === '/api/event-sponsorship-requests' && req.method === 'POST') {
					const payload = JSON.parse(rawBody || '{}');
					retryBodies.push(payload);
					replyJson(res, 201, {
						data: {
							id: 'req-retried-ride',
							status: 'pending',
							groupId: payload.groupId,
							groupName: 'Desert Wheelmen',
							message: payload.message
						}
					});
					return;
				}
				replyJson(res, 200, { data: {} });
			},
			initialProps: {
				pageTitle: 'New Ride',
				manageMode: false,
				hostGroups,
				currentUser: { id: 'organizer-1', email: 'alex@example.org' }
			},
			managePropsOnRedirect: {
				pageTitle: 'Manage Ride',
				manageMode: true,
				hostGroups,
				currentUser: { id: 'organizer-1', email: 'alex@example.org' },
				initialRide: {
					activity: {
						id: 'ride-created-no-storage',
						title: 'Desert Dawn Ride',
						slug: 'desert-dawn-ride',
						status: 'published',
						timezone: 'America/Phoenix',
						host_user_id: 'organizer-1',
						host_group_id: null,
						starts_at: '2026-12-12T15:00:00.000Z',
						ends_at: '2026-12-12T17:00:00.000Z',
						start_location_name: 'Tempe Beach Park',
						start_latitude: 33.43,
						start_longitude: -111.94,
						contact_email: 'alex@example.org'
					},
					rideDetails: {}
				},
				initialSponsorshipRequest: null
			}
		});

		const page = await gotoFixturePage(context, `${baseUrl}/__test/ride-flow?id=${fixtureId}`);

		await page.locator('#ride-editor-title').fill('Desert Dawn Ride');
		await page.locator('#ride-editor-starts-at').fill('2026-12-12T08:00');
		await page.locator('#ride-editor-ends-at').fill('2026-12-12T10:00');
		await page.locator('#ride-editor-start-location').fill('Tempe Beach Park');
		await page.locator('#ride-host-organization').click();
		await page.getByRole('option', { name: /Desert Wheelmen/i }).click();
		await page
			.locator('#ride-host-organization-sponsorship-note')
			.fill('Co-host note preserved without sessionStorage');
		await page.getByRole('button', { name: 'Create ride', exact: true }).first().click();

		const alertLocator = page.getByRole('alert');
		await alertLocator.waitFor({ state: 'visible' });
		assert.match(await alertLocator.innerText(), /Sponsorship queue temporarily unavailable/i);
		assert.equal(await alertLocator.locator('a, button').count(), 0);
		assert.equal(await alertLocator.locator('[role="status"], [role="alert"]').count(), 0);

		const retryBtn = page.getByRole('button', { name: /Retry sponsorship request/i });
		assert.equal(await retryBtn.isVisible(), true);
		assert.equal(await retryBtn.isDisabled(), false);
		assert.equal(
			await retryBtn.evaluate((el) => Boolean(el.closest('[role="alert"], [role="status"]'))),
			false
		);

		await retryBtn.click();
		await page.waitForFunction(() => document.querySelectorAll('[role="alert"]').length === 0);
		assert.deepEqual(retryBodies, [
			{
				eventType: 'ride',
				eventId: 'ride-created-no-storage',
				groupId: 'group-external',
				message: 'Co-host note preserved without sessionStorage'
			}
		]);

		await context.close();
	}

	// 3. Volunteer /volunteer/new -> /volunteer/[slug]/edit redirect AND navigation-throw fallback preserve save error/retry when sessionStorage throws on setItem / access
	for (const throwOnGoto of [false, true]) {
		const context = await browser.newContext();
		await context.addInitScript(() => {
			Storage.prototype.setItem = () => {
				throw new DOMException('Quota exceeded', 'QuotaExceededError');
			};
			Storage.prototype.getItem = () => {
				throw new DOMException('Storage blocked', 'SecurityError');
			};
		});
		/** @type {any[]} */
		const sponsorshipPosts = [];
		let attempt = 0;

		const fixtureId = registerFixture({
			throwOnGoto,
			/**
			 * @param {http.IncomingMessage} req
			 * @param {http.ServerResponse} res
			 * @param {URL} url
			 * @param {string} rawBody
			 * @param {(res: http.ServerResponse, status: number, body: any) => void} replyJson
			 */
			handleApi(req, res, url, rawBody, replyJson) {
				if (url.pathname.startsWith('/api/v1/')) {
					if (req.method === 'GET') {
						replyJson(res, 200, { data: [] });
						return;
					}
					if (
						(url.pathname.endsWith('/volunteer-events') ||
							url.pathname.endsWith('/volunteer_events')) &&
						req.method === 'POST'
					) {
						const reqBody = JSON.parse(rawBody || '{}');
						replyJson(res, 201, {
							data: {
								id: 'vol-created-no-storage',
								slug: 'canal-stewards-day',
								title: reqBody.title || 'Canal Stewards Day',
								status: reqBody.status || 'published'
							}
						});
						return;
					}
					replyJson(res, 201, { data: { id: 'child-row-1' } });
					return;
				}
				if (url.pathname === '/api/event-sponsorship-requests' && req.method === 'POST') {
					attempt += 1;
					const body = JSON.parse(rawBody || '{}');
					sponsorshipPosts.push(body);
					if (attempt === 1) {
						replyJson(res, 503, {
							error: 'Event sponsorship service unavailable during create.'
						});
						return;
					}
					replyJson(res, 201, {
						data: {
							id: 'req-vol-retried',
							status: 'pending',
							groupId: body.groupId,
							groupName: 'Desert Wheelmen',
							message: body.message
						}
					});
					return;
				}
				replyJson(res, 200, { data: {} });
			},
			newData: {
				hostGroups,
				ownerGroupIds: ['group-managed'],
				eventTypes: [
					{ slug: 'ride', event_type: 'Community Ride', description: 'Group ride support' }
				],
				currentUser: { id: 'organizer-1', email: 'alex@example.org' },
				isAdmin: false
			},
			editDataOnRedirect: {
				hostGroups,
				ownerGroupIds: ['group-managed'],
				eventTypes: [
					{ slug: 'ride', event_type: 'Community Ride', description: 'Group ride support' }
				],
				currentUser: { id: 'organizer-1', email: 'alex@example.org' },
				isAdmin: false,
				event: {
					id: 'vol-created-no-storage',
					slug: 'canal-stewards-day',
					title: 'Canal Stewards Day',
					summary: 'Cleanup crew',
					description: 'Cleanup along the canal',
					event_type_slug: 'ride',
					host_group_id: null,
					event_start: '2026-12-15T15:00:00.000Z',
					event_end: '2026-12-15T18:00:00.000Z',
					timezone: 'America/Phoenix',
					status: 'published'
				},
				opportunities: [],
				customQuestions: [],
				eventEmails: [],
				activeSponsorshipRequest: null
			}
		});

		const page = await gotoFixturePage(context, `${baseUrl}/__test/volunteer-flow?id=${fixtureId}`);

		await page.locator('#event-title').fill('Canal Stewards Day');
		await page.locator('#event-start').fill('2026-12-15T08:00');
		await page.locator('#volunteer-host-organization').click();
		await page.getByRole('option', { name: /Desert Wheelmen/i }).click();
		await page
			.locator('#volunteer-host-organization-sponsorship-note')
			.fill('Volunteer note preserved with throwing storage');

		await page
			.locator('#volunteer-form-action-bar')
			.getByRole('button', { name: /Publish/i })
			.click();

		const alertLocator = page.getByRole('alert');
		await alertLocator.waitFor({ state: 'visible' });
		assert.match(
			await alertLocator.innerText(),
			/Event sponsorship service unavailable during create/i
		);

		const retryBtn = page.getByRole('button', { name: /Retry sponsorship request/i });
		assert.equal(await retryBtn.isVisible(), true);
		assert.equal(await retryBtn.isDisabled(), false);

		await retryBtn.click();
		await page.waitForFunction(() => document.querySelectorAll('[role="alert"]').length === 0);
		assert.equal(sponsorshipPosts.length, 2);
		assert.deepEqual(sponsorshipPosts[1], {
			eventType: 'volunteer',
			eventId: 'vol-created-no-storage',
			groupId: 'group-external',
			message: 'Volunteer note preserved with throwing storage'
		});

		await context.close();
	}

	// 4. Direct /volunteer/[slug]/edit: staging marks dirty, failed event save preserves host_group_id, failed sponsorship POST shows retry warning, Save changes / Save draft submit sponsorship, and pending request stays visible when selecting a managed club
	for (const initialStatus of ['published', 'draft']) {
		const context = await browser.newContext();
		/** @type {any[]} */
		const eventUpdates = [];
		/** @type {any[]} */
		const sponsorshipPosts = [];
		/** @type {any[]} */
		const sponsorshipDeletes = [];
		let failNextEventPut = initialStatus === 'published';
		let failNextSponsorshipPost = true;

		const fixtureId = registerFixture({
			/**
			 * @param {http.IncomingMessage} req
			 * @param {http.ServerResponse} res
			 * @param {URL} url
			 * @param {string} rawBody
			 * @param {(res: http.ServerResponse, status: number, body: any) => void} replyJson
			 */
			handleApi(req, res, url, rawBody, replyJson) {
				if (url.pathname.startsWith('/api/v1/')) {
					if (req.method === 'GET') {
						replyJson(res, 200, { data: [] });
						return;
					}
					if (
						(url.pathname.includes('/volunteer-events/') ||
							url.pathname.includes('/volunteer_events/')) &&
						req.method === 'PUT'
					) {
						const body = JSON.parse(rawBody || '{}');
						eventUpdates.push(body);
						if (failNextEventPut) {
							failNextEventPut = false;
							replyJson(res, 500, { error: 'Simulated event update failure.' });
							return;
						}
						replyJson(res, 200, {
							data: {
								id: 'vol-edit-1',
								slug: 'kids-learn-to-ride',
								title: body.title || 'Kids Learn to Ride',
								status: body.status || initialStatus,
								host_group_id: body.host_group_id ?? null
							}
						});
						return;
					}
					replyJson(res, 200, { data: {} });
					return;
				}
				if (url.pathname === '/api/event-sponsorship-requests' && req.method === 'POST') {
					const body = JSON.parse(rawBody || '{}');
					sponsorshipPosts.push(body);
					if (failNextSponsorshipPost) {
						failNextSponsorshipPost = false;
						replyJson(res, 503, { error: 'Sponsorship queue temporarily unreachable.' });
						return;
					}
					replyJson(res, 201, {
						data: {
							id: 'req-edit-pending-1',
							status: 'pending',
							groupId: body.groupId,
							groupName: 'Desert Wheelmen',
							message: body.message
						}
					});
					return;
				}
				if (url.pathname === '/api/event-sponsorship-requests' && req.method === 'DELETE') {
					sponsorshipDeletes.push(JSON.parse(rawBody || '{}'));
					replyJson(res, 200, { ok: true });
					return;
				}
				replyJson(res, 200, { data: {} });
			},
			editData: {
				hostGroups,
				ownerGroupIds: ['group-managed'],
				eventTypes: [
					{ slug: 'ride', event_type: 'Community Ride', description: 'Group ride support' }
				],
				currentUser: { id: 'organizer-1', email: 'alex@example.org' },
				isAdmin: false,
				event: {
					id: 'vol-edit-1',
					slug: 'kids-learn-to-ride',
					title: 'Kids Learn to Ride',
					summary: 'Youth rodeo',
					description: 'Safety clinic and obstacle course',
					event_type_slug: 'ride',
					host_group_id: initialStatus === 'published' ? 'group-managed' : null,
					event_start: '2026-12-20T16:00:00.000Z',
					event_end: '2026-12-20T19:00:00.000Z',
					timezone: 'America/Phoenix',
					status: initialStatus
				},
				opportunities: [],
				customQuestions: [],
				eventEmails: [],
				activeSponsorshipRequest: null
			}
		});

		const page = await gotoFixturePage(
			context,
			`${baseUrl}/__test/volunteer-edit-flow?id=${fixtureId}`
		);

		const actionBar = page.locator('#volunteer-form-action-bar');
		assert.match(await actionBar.innerText(), /All changes saved/i);

		// Stage Desert Wheelmen -> dirty state updates immediately, no inline Send sponsorship request button
		await page.locator('#volunteer-host-organization').click();
		await page.getByRole('option', { name: /Desert Wheelmen/i }).click();
		await page
			.locator('#volunteer-host-organization-sponsorship-note')
			.fill('Youth rodeo marshals note');

		assert.match(await actionBar.innerText(), /Unsaved changes/i);
		assert.equal(await page.getByRole('button', { name: /Send sponsorship request/i }).count(), 0);
		if (initialStatus === 'draft') {
			assert.equal(await page.getByRole('button', { name: 'Host independently' }).count(), 0);
		} else {
			assert.equal(await page.getByRole('button', { name: 'Host independently' }).count(), 1);
		}

		const primarySaveButton =
			initialStatus === 'published'
				? actionBar.getByRole('button', { name: 'Save changes', exact: true })
				: actionBar.getByRole('button', { name: 'Save draft', exact: true });

		if (initialStatus === 'published') {
			// Failed save preserves existing host_group_id ('group-managed') when user cancels staging
			await primarySaveButton.click();
			await page.getByRole('alert').waitFor({ state: 'visible' });
			assert.equal(sponsorshipPosts.length, 0);
			await page.getByRole('button', { name: 'Cancel', exact: true }).click();
			assert.equal(
				await page.getByText('Tempe Bicycle Action Group', { exact: true }).isVisible(),
				true
			);
			assert.match(await actionBar.innerText(), /All changes saved/i);

			// Re-stage Desert Wheelmen for the sponsorship POST failure & save success checks
			await page.locator('#volunteer-host-organization').click();
			await page.getByRole('option', { name: /Desert Wheelmen/i }).click();
			await page
				.locator('#volunteer-host-organization-sponsorship-note')
				.fill('Youth rodeo marshals note');
		}

		// Save event succeeds, POST /api/event-sponsorship-requests fails -> retains staged values and shows Retry sponsorship request
		await primarySaveButton.click();
		const warningAlert = page.getByRole('alert').first();
		await warningAlert.waitFor({ state: 'visible' });
		assert.match(await warningAlert.innerText(), /Sponsorship queue temporarily unreachable/i);
		assert.equal(
			await page.getByRole('button', { name: /Retry sponsorship request/i }).isVisible(),
			true
		);
		assert.equal(
			await page.locator('#volunteer-host-organization-sponsorship-note').inputValue(),
			'Youth rodeo marshals note'
		);

		// Saving again via the primary save bar posts the staged sponsorship and updates activeSponsorshipRequest
		await primarySaveButton.click();
		await page.getByRole('button', { name: 'Cancel request', exact: true }).waitFor({
			state: 'visible'
		});
		assert.equal(sponsorshipPosts.length, 2);
		assert.deepEqual(sponsorshipPosts[1], {
			eventType: 'volunteer',
			eventId: 'vol-edit-1',
			groupId: 'group-external',
			message: 'Youth rodeo marshals note'
		});
		assert.match(await actionBar.innerText(), /All changes saved/i);

		// Selecting a managed club while pending keeps Pending approval and Cancel request visible alongside warning
		await page.locator('#volunteer-host-organization').click();
		await page.getByRole('option', { name: /Tempe Bicycle Action Group/i }).click();
		assert.equal(
			await page.getByRole('button', { name: 'Cancel request', exact: true }).isVisible(),
			true
		);
		assert.equal(await page.getByText(/Pending approval/i).isVisible(), true);
		assert.equal(
			await page.getByText(/will cancel your pending sponsorship request/i).isVisible(),
			true
		);
		assert.match(await actionBar.innerText(), /Unsaved changes/i);

		await context.close();
	}
});
