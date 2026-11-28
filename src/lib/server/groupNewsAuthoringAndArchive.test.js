import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	buildGroupNewsPreviewText,
	buildGroupUpdateEmailSnapshot,
	normalizeGroupNewsPayload,
	normalizeGroupUpdateEmailAudienceStatuses,
	queueGroupUpdateEmailBatch,
	renderGroupUpdateEmailContent,
	resolveGroupNewsPostSlug
} from './groupNewsCore.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function readRepoFile(relativePath) {
	return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('normalizeGroupNewsPayload maps public and private flags accurately and treats summary as optional', () => {
	const publicForm = new FormData();
	publicForm.set('title', 'Saturday Social Loop');
	publicForm.set('bodyMarkdown', 'Roll out at **8:00 AM** from Tempe Beach Park.');
	publicForm.set('summary', '   ');
	// Public Update leaves isPrivate unchecked (not present in FormData)

	const publicPayload = normalizeGroupNewsPayload(publicForm);
	assert.equal(publicPayload.title, 'Saturday Social Loop');
	assert.equal(publicPayload.summary, null);
	assert.equal(publicPayload.is_private, false);
	assert.equal(
		buildGroupNewsPreviewText(publicPayload),
		'Roll out at 8:00 AM from Tempe Beach Park.'
	);

	const privateForm = new FormData();
	privateForm.set('title', 'Board Dues Reminder');
	privateForm.set('summary', 'Members-only renewal details.');
	privateForm.set('bodyMarkdown', 'Please renew before Friday.');
	privateForm.set('isPrivate', 'on');

	const privatePayload = normalizeGroupNewsPayload(privateForm);
	assert.equal(privatePayload.is_private, true);
	assert.equal(privatePayload.summary, 'Members-only renewal details.');
});

test('email snapshot and batch queue persist exact active, past_due, and cancelled statuses and omit public archive links for private updates', async () => {
	assert.deepEqual(normalizeGroupUpdateEmailAudienceStatuses(['active', 'past_due', 'cancelled']), [
		'active',
		'past_due',
		'cancelled'
	]);
	assert.deepEqual(normalizeGroupUpdateEmailAudienceStatuses(['past_due', 'cancelled']), [
		'past_due',
		'cancelled'
	]);
	assert.deepEqual(normalizeGroupUpdateEmailAudienceStatuses([]), ['active']);

	const group = {
		id: 'group_tbag',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group'
	};

	const publicSnapshot = await buildGroupUpdateEmailSnapshot({
		group,
		post: {
			id: 'post_pub',
			slug: 'spring-ride',
			title: 'Spring Ride',
			summary: 'Join us Saturday.',
			body_markdown: 'Meet at 8am.',
			is_private: false
		},
		origin: 'https://3fp.org',
		audienceStatuses: ['active', 'past_due']
	});
	assert.match(
		publicSnapshot.bodyMarkdown,
		/https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/news\?open=spring-ride/
	);
	assert.equal(
		publicSnapshot.audienceFilters.action_url,
		'https://3fp.org/groups/tempe-bicycle-action-group/news?open=spring-ride'
	);
	assert.deepEqual(publicSnapshot.audienceFilters.statuses, ['active', 'past_due']);

	const privateSnapshot = await buildGroupUpdateEmailSnapshot({
		group,
		post: {
			id: 'post_priv',
			slug: 'board-meeting-notes',
			title: 'Board Meeting Notes',
			summary: 'Internal member notes.',
			body_markdown: 'Zoom link inside.',
			is_private: true
		},
		origin: 'https://3fp.org',
		audienceStatuses: ['active', 'past_due', 'cancelled']
	});
	assert.doesNotMatch(privateSnapshot.bodyMarkdown, /\/groups\/tempe-bicycle-action-group\/news/);
	assert.equal('action_url' in privateSnapshot.audienceFilters, false);
	assert.equal('action_label' in privateSnapshot.audienceFilters, false);
	assert.equal(privateSnapshot.audienceFilters.is_private, true);
	assert.deepEqual(privateSnapshot.audienceFilters.statuses, ['active', 'past_due', 'cancelled']);

	const renderedPrivateEmail = await renderGroupUpdateEmailContent({
		body_template: privateSnapshot.bodyMarkdown,
		audience_filters: privateSnapshot.audienceFilters
	});
	assert.equal(renderedPrivateEmail.branding.actionUrl, undefined);
	assert.equal(renderedPrivateEmail.branding.actionLabel, undefined);
	assert.doesNotMatch(renderedPrivateEmail.html, /\/groups\/tempe-bicycle-action-group\/news/);

	/** @type {any[]} */
	const statusFiltersQueried = [];
	/** @type {any[]} */
	const insertedCampaigns = [];
	/** @type {any[]} */
	const insertedSends = [];

	const serviceStub = {
		from(table) {
			if (table === 'group_memberships') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in(_col, values) {
						statusFiltersQueried.push(values);
						const allMemberships = [
							{
								id: 'mem_active',
								user_id: 'u_active',
								status: 'active',
								started_at: '2026-01-01T00:00:00Z',
								ends_at: null
							},
							{
								id: 'mem_past_due',
								user_id: 'u_past_due',
								status: 'past_due',
								started_at: '2026-01-02T00:00:00Z',
								ends_at: null
							},
							{
								id: 'mem_cancelled',
								user_id: 'u_cancelled',
								status: 'cancelled',
								started_at: '2026-01-03T00:00:00Z',
								ends_at: null
							}
						];
						return Promise.resolve({
							data: allMemberships.filter((row) => values.includes(row.status)),
							error: null
						});
					}
				};
			}
			if (table === 'profiles') {
				return {
					select() {
						return this;
					},
					in(_col, userIds) {
						const allProfiles = [
							{ user_id: 'u_active', email: 'active@example.org', full_name: 'Active Member' },
							{ user_id: 'u_past_due', email: 'pastdue@example.org', full_name: 'Past Due Member' },
							{
								user_id: 'u_cancelled',
								email: 'cancelled@example.org',
								full_name: 'Cancelled Member'
							}
						];
						return Promise.resolve({
							data: allProfiles.filter((row) => userIds.includes(row.user_id)),
							error: null
						});
					}
				};
			}
			if (table === 'group_membership_emails') {
				return {
					insert(payload) {
						insertedCampaigns.push(payload);
						return {
							select() {
								return {
									single() {
										return Promise.resolve({ data: { id: 'email_batch_1' }, error: null });
									}
								};
							}
						};
					}
				};
			}
			if (table === 'group_membership_email_sends') {
				return {
					insert(rows) {
						insertedSends.push(...rows);
						return Promise.resolve({ error: null });
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};

	const queued = await queueGroupUpdateEmailBatch(serviceStub, {
		group,
		post: {
			id: 'post_priv',
			slug: 'board-meeting-notes',
			title: 'Board Meeting Notes',
			summary: null,
			body_markdown: 'Important update.',
			is_private: true
		},
		requestedByUserId: 'owner_1',
		origin: 'https://3fp.org',
		audienceStatuses: ['past_due', 'cancelled']
	});

	assert.equal(queued.queuedCount, 2);
	assert.deepEqual(statusFiltersQueried, [['past_due', 'cancelled']]);
	assert.deepEqual(insertedCampaigns[0].audience_filters.statuses, ['past_due', 'cancelled']);
	assert.equal('action_url' in insertedCampaigns[0].audience_filters, false);
	assert.deepEqual(insertedSends.map((row) => row.recipient_email).sort(), [
		'cancelled@example.org',
		'pastdue@example.org'
	]);
});

test('resolveGroupNewsPostSlug assigns slugs to new or draft updates and locks slugs after first publication', async () => {
	const existingSlugs = new Set(['weekend-ride']);
	let slugLookupCount = 0;

	const supabaseStub = {
		from(table) {
			assert.equal(table, 'group_news_posts');
			let candidateSlug = '';
			let excludedId = null;
			return {
				select() {
					return this;
				},
				eq(col, val) {
					if (col === 'slug') candidateSlug = val;
					return this;
				},
				neq(col, val) {
					if (col === 'id') excludedId = val;
					return this;
				},
				then(resolve) {
					slugLookupCount += 1;
					const taken = existingSlugs.has(candidateSlug) && excludedId !== 'draft_same_slug';
					return Promise.resolve({ count: taken ? 1 : 0, error: null }).then(resolve);
				}
			};
		}
	};

	// 1. New post collides with existing 'weekend-ride' -> 'weekend-ride-2'
	const newSlug = await resolveGroupNewsPostSlug(supabaseStub, {
		groupId: 'group_1',
		existingPost: null,
		requestedSlug: '',
		title: 'Weekend Ride!'
	});
	assert.equal(newSlug, 'weekend-ride-2');

	// 2. Unpublished draft renamed -> updates slug to match new title
	const renamedDraftSlug = await resolveGroupNewsPostSlug(supabaseStub, {
		groupId: 'group_1',
		existingPost: {
			id: 'draft_1',
			slug: 'initial-working-title',
			published_at: null
		},
		requestedSlug: '',
		title: 'Tuesday Night Gravel'
	});
	assert.equal(renamedDraftSlug, 'tuesday-night-gravel');

	// 3. Published post edited with a brand-new title -> slug stays locked without even querying DB
	const lookupsBeforePublishedEdit = slugLookupCount;
	const lockedSlug = await resolveGroupNewsPostSlug(supabaseStub, {
		groupId: 'group_1',
		existingPost: {
			id: 'pub_1',
			slug: 'original-published-slug',
			published_at: '2026-06-15T18:00:00Z'
		},
		requestedSlug: 'attempted-overwrite-slug',
		title: 'Completely Edited Headline Without Breaking Shared Links'
	});
	assert.equal(lockedSlug, 'original-published-slug');
	assert.equal(slugLookupCount, lookupsBeforePublishedEdit);
});

test('editor, management route, and public archive templates enforce visibility, audience inputs, in-place saves, shared native dialog, and 24-card pagination', () => {
	const editorSource = readRepoFile('src/lib/components/groups/GroupNewsEditorForm.svelte');
	const manageServerSource = readRepoFile('src/routes/groups/[slug]/manage/news/+page.server.js');
	const managePageSource = readRepoFile('src/routes/groups/[slug]/manage/news/+page.svelte');
	const archiveServerSource = readRepoFile('src/routes/groups/[slug]/news/+page.server.js');
	const archivePageSource = readRepoFile('src/routes/groups/[slug]/news/+page.svelte');

	// Visibility switch is non-inverted, optional summary field is exposed, and audience statuses submit
	assert.doesNotMatch(editorSource, /checked=\{!formIsPrivate\}/);
	assert.match(editorSource, /name="isPrivate"[\s\S]*?checked=\{formIsPrivate\}/);
	assert.match(editorSource, /name="emailAudienceStatuses"/);
	assert.match(editorSource, /<textarea[\s\S]*?name="summary"/);

	// Zero pre-submit generate_metadata requests and progressive enhancement enabled
	assert.doesNotMatch(editorSource, /generate_metadata/);
	assert.doesNotMatch(editorSource, /generateSummaryAndSlug/);
	assert.match(editorSource, /use:enhance/);

	// No duplicate New button in editor header; Reset only on unsaved drafts
	assert.doesNotMatch(editorSource, /\?\s*'New'\s*:\s*'Reset'/);
	assert.match(editorSource, /\{#if !isEditing && resetHref\}/);
	assert.match(managePageSource, /<span>New<\/span>/);

	// Manage server action saves/deletes in place without HTTP 303 redirects
	assert.doesNotMatch(manageServerSource, /redirect\(\s*303/);
	assert.match(manageServerSource, /resolveGroupNewsPostSlug/);

	// Shared native <dialog> via showModal(), solid AdminNotice banners, no window.confirm, no rounded/blur classes
	assert.match(managePageSource, /<AdminNotice/);
	assert.match(managePageSource, /<dialog\b/);
	assert.match(managePageSource, /\.showModal\(\)/);
	assert.doesNotMatch(managePageSource, /\bconfirm\s*\(/);
	assert.doesNotMatch(managePageSource, /delete-modal-overlay/);
	assert.doesNotMatch(managePageSource, /\brounded-/);
	assert.doesNotMatch(editorSource, /\brounded-/);
	assert.doesNotMatch(editorSource, /border-radius/);
	assert.doesNotMatch(managePageSource, /border-radius/);

	// Public archive paginates 24 summaries, loads single open post, exposes GET search and page links, and avoids rounded classes
	assert.match(archiveServerSource, /ARCHIVE_PAGE_SIZE = 24/);
	assert.match(archiveServerSource, /listPublicGroupNewsSummaries/);
	assert.match(archiveServerSource, /listPublishedGroupNewsSummaries/);
	assert.match(archiveServerSource, /getPublicGroupNewsPostBySlug/);
	assert.doesNotMatch(archiveServerSource, /listPublicGroupNewsPosts/);
	assert.doesNotMatch(archiveServerSource, /listPublishedGroupNewsPosts/);
	assert.match(archivePageSource, /method="GET"/);
	assert.match(archivePageSource, /name="q"/);
	assert.match(archivePageSource, /aria-label="Updates archive pages"/);
	assert.match(archivePageSource, /\{#if detail\}[\s\S]*?\{@html detail\.bodyHtml\}/);
	assert.doesNotMatch(archivePageSource, /\brounded-/);
});
