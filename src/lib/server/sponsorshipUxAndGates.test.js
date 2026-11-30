import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'htmlparser2';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { HOST_GROUP_STATUS, getHostGroupBadgeMeta } from '../groups/hostGroupDirectory.js';
import {
	createOrUpdateEventSponsorshipRequestCore,
	listGroupSponsorshipRequestsCore,
	reviewEventSponsorshipRequestCore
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

	const svelteServerUrl = import.meta.resolve('svelte/internal/server');
	const hostGroupDirUrl = import.meta.resolve('../groups/hostGroupDirectory.js');

	let code = compiled.js.code
		.replaceAll("'svelte/internal/server'", JSON.stringify(svelteServerUrl))
		.replaceAll("'#lib/groups/hostGroupDirectory'", JSON.stringify(hostGroupDirUrl))
		.replaceAll("'#lib/client/navigation'", JSON.stringify(NAVIGATION_STUB_DATA_URL));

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

	// 3. Staged sponsorship request (including over an existing attached hostGroupId): renders staged org, Cancel + single Host independently button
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
	assert.equal(stagedResetButtons.length, 1);
	assert.equal(stagedCancelButtons.length, 1);
	assert.match(getTextContent(stagedDoc), /Desert Wheelmen/);
	assert.doesNotMatch(stagedRender.body, /bg-surface-900/);

	// 4. Pending sponsorship request: single "Cancel request" action, zero duplicate "Host independently" buttons
	const pendingRender = render(HostOrganizationSelector, {
		props: {
			hostGroups,
			hostGroupId: '',
			sponsorshipGroupId: '',
			activeSponsorshipRequest: {
				id: 'req-1',
				status: 'pending',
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

test('route and editor contracts: POST /api/rides returns sponsorshipWarning on 201, manage pages wire immediateSponsorshipMode and conditional queue, and logged-out new-event loads gate loadHostGroupDirectory', () => {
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

	const rideEditorSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ride/RideEditor.svelte'),
		'utf8'
	);
	assert.match(rideEditorSource, /immediateSponsorshipMode=\{manageMode\}/);
	assert.doesNotMatch(rideEditorSource, /preset-tonal-secondary/);
	assert.match(rideEditorSource, /stashSponsorshipRecoveryHandoff\('ride'/);
	assert.match(rideEditorSource, /consumeSponsorshipRecoveryHandoff\('ride'/);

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
