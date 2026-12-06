import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';
import { buildGroupNewsPreviewText } from '../groups/newsPreview.js';
import {
	buildGroupUpdateEmailSnapshot,
	countGroupUpdateEmailRecipients,
	listGroupUpdateEmailRecipients,
	normalizeGroupNewsPayload,
	normalizeGroupUpdateEmailAudienceStatuses,
	processQueuedGroupUpdateEmails,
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
	assert.match(
		privateSnapshot.bodyMarkdown,
		/https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/news\?open=board-meeting-notes/
	);
	assert.equal(
		privateSnapshot.audienceFilters.action_url,
		'https://3fp.org/groups/tempe-bicycle-action-group/news?open=board-meeting-notes'
	);
	assert.equal(privateSnapshot.audienceFilters.action_label, 'Read the member update');
	assert.equal(privateSnapshot.audienceFilters.is_private, true);
	assert.deepEqual(privateSnapshot.audienceFilters.statuses, ['active', 'past_due', 'cancelled']);

	const renderedPrivateEmail = await renderGroupUpdateEmailContent({
		body_template: privateSnapshot.bodyMarkdown,
		audience_filters: privateSnapshot.audienceFilters
	});
	assert.equal(
		renderedPrivateEmail.branding.actionUrl,
		'https://3fp.org/groups/tempe-bicycle-action-group/news?open=board-meeting-notes'
	);
	assert.equal(renderedPrivateEmail.branding.actionLabel, 'Read the member update');
	assert.match(
		renderedPrivateEmail.html,
		/https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/news\?open=board-meeting-notes/
	);

	/** @type {any[]} */
	const statusFiltersQueried = [];
	/** @type {any[]} */
	const insertedCampaigns = [];
	/** @type {any[]} */
	const activatedCampaignUpdates = [];
	/** @type {any[]} */
	const insertedSends = [];

	const serviceStub = {
		from(table) {
			if (table === 'group_memberships') {
				let selectedStatuses = [];
				let afterId = null;
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in(_col, values) {
						selectedStatuses = values;
						statusFiltersQueried.push(values);
						return this;
					},
					gt(_col, val) {
						afterId = val;
						return this;
					},
					order() {
						return this;
					},
					limit(maxCount) {
						const allMemberships = [
							{
								id: 'mem_active',
								user_id: 'u_active',
								status: 'active',
								started_at: '2026-01-01T00:00:00Z',
								ends_at: null
							},
							{
								id: 'mem_cancelled',
								user_id: 'u_cancelled',
								status: 'cancelled',
								started_at: '2026-01-03T00:00:00Z',
								ends_at: null
							},
							{
								id: 'mem_past_due',
								user_id: 'u_past_due',
								status: 'past_due',
								started_at: '2026-01-02T00:00:00Z',
								ends_at: null
							}
						];
						const filtered = allMemberships.filter(
							(row) =>
								selectedStatuses.includes(row.status) &&
								(afterId === null || row.id > String(afterId))
						);
						return Promise.resolve({
							data: filtered.slice(0, maxCount),
							error: null
						});
					}
				};
			}
			if (table === 'profiles') {
				let selectedUserIds = [];
				let afterUserId = null;
				return {
					select() {
						return this;
					},
					in(_col, userIds) {
						selectedUserIds = userIds;
						return this;
					},
					gt(_col, val) {
						afterUserId = val;
						return this;
					},
					order() {
						return this;
					},
					limit(maxCount) {
						const allProfiles = [
							{ user_id: 'u_active', email: 'active@example.org', full_name: 'Active Member' },
							{
								user_id: 'u_cancelled',
								email: 'cancelled@example.org',
								full_name: 'Cancelled Member'
							},
							{ user_id: 'u_past_due', email: 'pastdue@example.org', full_name: 'Past Due Member' }
						];
						const filtered = allProfiles.filter(
							(row) =>
								selectedUserIds.includes(row.user_id) &&
								(afterUserId === null || row.user_id > String(afterUserId))
						);
						return Promise.resolve({
							data: filtered.slice(0, maxCount),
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
					},
					update(payload) {
						assert.equal(
							insertedSends.length,
							2,
							'campaign must only become runnable after all delivery rows are inserted'
						);
						activatedCampaignUpdates.push(payload);
						return {
							eq() {
								return this;
							},
							select() {
								return Promise.resolve({ data: [{ id: 'email_batch_1' }], error: null });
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
	assert.equal(insertedCampaigns[0].status, 'draft');
	assert.equal(insertedCampaigns[0].scheduled_at, null);
	assert.equal(insertedCampaigns[0].audience_filters.queue_state, 'staging');
	assert.deepEqual(insertedCampaigns[0].audience_filters.statuses, ['past_due', 'cancelled']);
	assert.equal(
		insertedCampaigns[0].audience_filters.action_url,
		'https://3fp.org/groups/tempe-bicycle-action-group/news?open=board-meeting-notes'
	);
	assert.equal(activatedCampaignUpdates.length, 1);
	assert.equal(activatedCampaignUpdates[0].status, 'scheduled');
	assert.equal(activatedCampaignUpdates[0].audience_filters.queue_state, 'ready');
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
	const archiveHelperSource = readRepoFile('src/lib/server/groupNewsArchive.js');
	const archiveServerSource = readRepoFile('src/routes/groups/[slug]/news/+page.server.js');
	const archivePageSource = readRepoFile('src/routes/groups/[slug]/news/+page.svelte');
	const archiveViewSource = readRepoFile('src/lib/components/groups/GroupNewsArchiveView.svelte');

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
	assert.match(archiveServerSource, /loadGroupNewsArchive/);
	assert.match(archiveHelperSource, /listPublicGroupNewsSummaries/);
	assert.match(archiveHelperSource, /listPublishedGroupNewsSummaries/);
	assert.match(archiveHelperSource, /getPublicGroupNewsPostBySlug/);
	assert.doesNotMatch(archiveServerSource, /listPublicGroupNewsPosts/);
	assert.doesNotMatch(archiveServerSource, /listPublishedGroupNewsPosts/);
	assert.match(archivePageSource, /method="GET"/);
	assert.match(archivePageSource, /name="q"/);
	assert.match(archivePageSource, /<GroupNewsArchiveView[\s\S]*?variant="group"/);
	assert.match(archiveViewSource, /aria-label="Updates archive pages"/);
	assert.match(archiveViewSource, /\{#if detail\}[\s\S]*?\{@html detail\.bodyHtml\}/);
	assert.doesNotMatch(archivePageSource, /\brounded-/);
	const groupVariantMarkup = archiveViewSource.slice(
		archiveViewSource.indexOf('{:else if visiblePosts.length}'),
		archiveViewSource.indexOf('<style>')
	);
	assert.doesNotMatch(groupVariantMarkup, /\brounded-/);

	// Updates Studio mobile wrapping, bounded delete dialog, and AI assistant placement above title
	const learnEditorSource = readRepoFile('src/lib/components/learn/LearnEditor.svelte');
	assert.match(managePageSource, /max-h-\[calc\(100dvh-2rem\)\]/);
	assert.match(managePageSource, /overflow-y-auto/);
	assert.match(managePageSource, /open:flex open:flex-col/);
	assert.ok(
		editorSource.indexOf('class="ai-assistant"') < editorSource.indexOf('id="update-title-field"'),
		'AI assistant panel must stay positioned above the title field'
	);
	assert.match(editorSource, /flex-basis:\s*auto/);
	assert.match(managePageSource, /@media\s*\(pointer:\s*coarse\)/);
	assert.match(editorSource, /@media\s*\(pointer:\s*coarse\)/);
	assert.match(learnEditorSource, /@media\s*\(pointer:\s*coarse\)/);
});

/**
 * @param {any} t
 */
async function launchNewsStudioChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		/** @type {string[]} */
		const candidates = [];
		const cacheDirs = [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			path.join(os.homedir(), '.cache/ms-playwright')
		];
		for (const baseDir of cacheDirs) {
			if (!baseDir || !fs.existsSync(baseDir)) continue;
			for (const entry of fs.readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

function buildNewsStudioLayoutFixture() {
	const group = {
		id: 'group-tbag',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'tbag',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		country: 'United States',
		logo_url: ''
	};

	const unbrokenDialogTitle =
		'EmergencyRioSaladoMultiUsePathDetourAndMillAvenueBridgeNightLightingSchedule2026WithZeroSpacesInHeadlineForDialogOverflowCheck';

	const posts = Array.from({ length: 128 }, (_, idx) => {
		const dayNum = String((idx % 28) + 1).padStart(2, '0');
		if (idx === 0) {
			return {
				id: 'post-active-pub',
				slug: 'rio-salado-lighting-update',
				title: 'Rio Salado Multi-Use Path Lighting & Wayfinding Upgrade Schedule',
				summary: 'City crews begin installing low-glare LED path lighting next Monday.',
				preview_text: 'City crews begin installing low-glare LED path lighting next Monday.',
				body_markdown: 'Roll out at **8:00 AM** from Tempe Beach Park.',
				is_published: true,
				is_private: false,
				published_at: '2026-11-28T18:00:00.000Z',
				updated_at: '2026-11-28T18:00:00.000Z',
				created_at: '2026-11-28T18:00:00.000Z'
			};
		}
		if (idx === 1) {
			return {
				id: 'post-unbroken-title',
				slug: 'unbroken-corridor-detour-headline',
				title: unbrokenDialogTitle,
				summary:
					'Long unbroken corridor notice verifying mobile row wrapping and modal dialog bounds across 320px and 568x320 viewports.',
				preview_text:
					'Long unbroken corridor notice verifying mobile row wrapping and modal dialog bounds across 320px and 568x320 viewports.',
				body_markdown: 'Detour signs posted along the south bank.',
				is_published: true,
				is_private: true,
				published_at: '2026-11-27T18:00:00.000Z',
				updated_at: '2026-11-27T18:00:00.000Z',
				created_at: '2026-11-27T18:00:00.000Z'
			};
		}
		if (idx === 2) {
			return {
				id: 'post-draft-3',
				slug: 'winter-solstice-ride-draft',
				title: 'Winter Solstice Luminary Roll Draft Notes',
				summary: 'Route marshals meet 30 minutes early for light checks.',
				preview_text: 'Route marshals meet 30 minutes early for light checks.',
				body_markdown: 'Bring spare rechargeable tail lights.',
				is_published: false,
				is_private: false,
				published_at: null,
				updated_at: '2026-11-26T18:00:00.000Z',
				created_at: '2026-11-26T18:00:00.000Z'
			};
		}
		return {
			id: `post-archive-${idx + 1}`,
			slug: `archive-update-${idx + 1}`,
			title: `Archive Community Update #${idx + 1}`,
			summary: 'Monthly safe streets update.',
			preview_text: 'Monthly safe streets update.',
			body_markdown: 'Community update body.',
			is_published: true,
			is_private: false,
			published_at: `2025-06-${dayNum}T12:00:00.000Z`,
			updated_at: `2025-06-${dayNum}T12:00:00.000Z`,
			created_at: `2025-06-${dayNum}T12:00:00.000Z`
		};
	});

	const selectedPost = posts[0];

	return {
		group,
		is_admin: true,
		can_manage_social: true,
		sponsorship_requests: [],
		posts,
		memberEmailCount: 142,
		memberEmailCountsByStatus: {
			active: 142,
			past_due: 19,
			cancelled: 34
		},
		emailAudienceStatusOptions: ['active', 'past_due', 'cancelled'],
		selectedPost,
		selectedSlug: selectedPost.slug,
		initialValues: {
			postId: selectedPost.id,
			title: selectedPost.title,
			slug: selectedPost.slug,
			summary: selectedPost.summary,
			bodyMarkdown: selectedPost.body_markdown,
			isPrivate: false,
			emailAudienceStatuses: ['active']
		}
	};
}

test('Playwright verifies 0px horizontal scroll on 375x667, 360x800, and 320x568 viewports, full-width post rows, non-colliding footer buttons, scrollable 568x320 dialogs, and 44px coarse-pointer targets across all 10 control groups', async (t) => {
	const browser = await launchNewsStudioChromiumOrSkip(t);
	if (!browser) return;

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups/tempe-bicycle-action-group/manage/news');
				},
				data: {
					turnstileEnabled: false
				}
			};
		`,
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export function afterNavigate() {}
			export async function refreshAll() {}
			export function replaceState(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
				}
			}
			export async function goto(url) {
				if (typeof history !== 'undefined' && url) {
					history.replaceState(history.state, '', String(url));
				}
			}
		`,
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
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'virtual:NewsStudioShell.svelte': `
			<script>
				import ManageLayout from '/src/routes/groups/[slug]/manage/+layout.svelte';
				import ManageNewsPage from '/src/routes/groups/[slug]/manage/news/+page.svelte';
				let { data } = $props();
			</script>
			<ManageLayout {data}>
				<ManageNewsPage {data} form={null} />
			</ManageLayout>
		`,
		'virtual:news-studio-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import NewsStudioShell from 'virtual:NewsStudioShell.svelte';
			mount(NewsStudioShell, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	const fixtureData = buildNewsStudioLayoutFixture();
	const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-news-studio-layout-'));

	/** @type {http.Server | null} */
	let server = null;

	try {
		const buildResult = await buildVite({
			root: repoRoot,
			cacheDir: tempCacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [
				{
					name: 'news-studio-test-virtual-entries',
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
				svelte({ preprocess: vitePreprocess() }),
				tailwindcss()
			],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:news-studio-harness',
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
		assert.ok(harnessJs && harnessCss, 'Expected built News Studio harness JS and CSS');

		const serialized = JSON.stringify(fixtureData).replace(/</g, '\\u003c');
		const appHtml = `<!doctype html>
<html lang="en" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div class="app-shell">
		<main id="main-content" tabindex="-1" class="min-w-0 p-4">
			<div id="app"></div>
		</main>
	</div>
	<script>window.__FIXTURE_DATA = ${serialized};</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

		server = http.createServer((req, res) => {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__harness.js') {
				res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
				res.end(harnessJs);
				return;
			}
			if (url.pathname === '/__harness.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
				res.end(harnessCss);
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(appHtml);
		});

		await new Promise((resolveListen) =>
			server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP server address');
		}

		const testUrl = `http://127.0.0.1:${address.port}/groups/tempe-bicycle-action-group/manage/news`;

		const coarseContext = await browser.newContext({
			viewport: { width: 375, height: 667 },
			hasTouch: true,
			isMobile: true
		});
		await coarseContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await coarseContext.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));

		await page.goto(testUrl, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
			timeout: 30_000
		});
		await page
			.locator('[role="group"][aria-label="Editor format"] button')
			.first()
			.waitFor({ state: 'visible', timeout: 30_000 });
		assert.deepEqual(pageErrors, [], `Unexpected browser errors: ${pageErrors.join('\n')}`);

		const coarsePointerActive = await page.evaluate(
			() => window.matchMedia('(pointer: coarse)').matches
		);
		assert.equal(coarsePointerActive, true, 'Expected coarse pointer media query in touch context');

		/**
		 * @param {string} stateLabel
		 */
		const assertZeroHorizontalScroll = async (stateLabel) => {
			const metrics = await page.evaluate(() => {
				const viewportWidth = window.innerWidth;
				const docScrollWidth = document.documentElement.scrollWidth;
				const main = document.getElementById('main-content');
				const scope = document.querySelector('.news-manage');
				if (!main || !scope) {
					throw new Error('Missing #main-content or .news-manage');
				}
				const offending = [...scope.querySelectorAll('*')]
					.filter((el) => {
						if (el.classList.contains('sr-only')) return false;
						if (el.closest('[hidden], dialog:not([open])')) return false;
						const style = getComputedStyle(el);
						if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
							return false;
						if (el.closest('.learn-editor')) return false;
						const rect = el.getBoundingClientRect();
						return rect.width > 0 && (rect.right > viewportWidth + 0.5 || rect.left < -0.5);
					})
					.slice(0, 5)
					.map((el) => {
						const r = el.getBoundingClientRect();
						return {
							tag: el.tagName,
							className: typeof el.className === 'string' ? el.className : '',
							text: (el.textContent || '').trim().slice(0, 40),
							left: Math.round(r.left * 10) / 10,
							right: Math.round(r.right * 10) / 10
						};
					});

				return {
					viewportWidth,
					docScrollWidth,
					mainScrollWidth: main.scrollWidth,
					mainClientWidth: main.clientWidth,
					offending
				};
			});

			assert.equal(
				metrics.docScrollWidth,
				metrics.viewportWidth,
				`Expected 0px horizontal scroll (docScrollWidth === ${metrics.viewportWidth}) in ${stateLabel}, got ${metrics.docScrollWidth}`
			);
			assert.ok(
				metrics.mainScrollWidth <= metrics.mainClientWidth + 1,
				`Expected #main-content scrollWidth <= ${metrics.mainClientWidth} in ${stateLabel}, got ${metrics.mainScrollWidth}`
			);
			assert.deepEqual(
				metrics.offending,
				[],
				`Expected zero overflowing elements in ${stateLabel}: ${JSON.stringify(metrics.offending)}`
			);
		};

		const mobileViewports = [
			{ width: 375, height: 667 },
			{ width: 360, height: 800 },
			{ width: 320, height: 568 }
		];

		for (const vp of mobileViewports) {
			await page.setViewportSize(vp);
			const vpLabel = `${vp.width}x${vp.height}`;

			// 1. Default state: closed dialog stays hidden, 3-digit badge fits, rows stack full-width, footer buttons never collide
			const layoutMetrics = await page.evaluate(() => {
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('.news-manage dialog')
				);
				const countBadge = document.querySelector('.updates-count');
				const header = document.querySelector('.updates-header');
				const aiSection = document.querySelector('.ai-assistant');
				const titleField = document.getElementById('update-title-field');
				const postRows = [...document.querySelectorAll('.post-row')];
				const audienceSection = document.querySelector('.audience-section');
				const editorCard = document.querySelector('.editor-card');
				const footerActions = document.querySelector('.footer-actions');
				const footerBtns = footerActions ? [...footerActions.querySelectorAll('button')] : [];

				if (
					!dialog ||
					!countBadge ||
					!header ||
					!aiSection ||
					!titleField ||
					!postRows.length ||
					!audienceSection ||
					!editorCard ||
					!footerActions
				) {
					throw new Error('Missing expected Updates Studio elements');
				}

				const cardRect = editorCard.getBoundingClientRect();
				const footerActionsRect = footerActions.getBoundingClientRect();
				const buttonBoxes = footerBtns.map((btn) => {
					const r = btn.getBoundingClientRect();
					return {
						label: (btn.textContent || '').trim() || btn.getAttribute('aria-label') || '',
						left: r.left,
						right: r.right,
						top: r.top,
						bottom: r.bottom,
						width: r.width,
						height: r.height,
						whiteSpace: getComputedStyle(btn).whiteSpace,
						insideCard: r.left >= cardRect.left - 0.5 && r.right <= cardRect.right + 0.5
					};
				});

				/** @type {string[]} */
				const collisions = [];
				for (let i = 0; i < buttonBoxes.length; i += 1) {
					for (let j = i + 1; j < buttonBoxes.length; j += 1) {
						const a = buttonBoxes[i];
						const b = buttonBoxes[j];
						const overlapsX = a.left < b.right - 0.5 && b.left < a.right - 0.5;
						const overlapsY = a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
						if (overlapsX && overlapsY) {
							collisions.push(`${a.label} <-> ${b.label}`);
						}
					}
				}

				const rowChecks = postRows.map((row) => {
					const link = row.querySelector('.post-card-link');
					const date = row.querySelector('.post-date');
					const body = row.querySelector('.post-body');
					const meta = row.querySelector('.post-meta');
					if (!link || !date || !body || !meta) {
						throw new Error('Missing post row sub-elements');
					}
					const bodyRect = body.getBoundingClientRect();
					const dateRect = date.getBoundingClientRect();
					const metaRect = meta.getBoundingClientRect();
					const linkRect = link.getBoundingClientRect();
					return {
						rowDirection: getComputedStyle(row).flexDirection,
						linkDirection: getComputedStyle(link).flexDirection,
						dateDirection: getComputedStyle(date).flexDirection,
						rowClientWidth: row.clientWidth,
						bodyWidth: bodyRect.width,
						dateAboveBody: dateRect.bottom <= bodyRect.top + 1,
						metaBelowLink: metaRect.top >= linkRect.bottom - 1
					};
				});

				const audienceContent = audienceSection.querySelector('.audience-content');
				if (!audienceContent) {
					throw new Error('Missing .audience-content');
				}
				const audienceStyle = getComputedStyle(audienceSection);
				const expectedNaturalAudienceHeight =
					audienceContent.getBoundingClientRect().height +
					parseFloat(audienceStyle.paddingTop) +
					parseFloat(audienceStyle.paddingBottom) +
					parseFloat(audienceStyle.borderTopWidth) +
					parseFloat(audienceStyle.borderBottomWidth);

				return {
					closedDialogDisplay: getComputedStyle(dialog).display,
					countText: (countBadge.textContent || '').trim(),
					headerWrap: getComputedStyle(header).flexWrap,
					aiAboveTitle:
						aiSection.getBoundingClientRect().bottom <= titleField.getBoundingClientRect().top + 1,
					audienceFlexBasis: audienceStyle.flexBasis,
					audienceHeight: audienceSection.getBoundingClientRect().height,
					expectedNaturalAudienceHeight,
					footerActionsWidth: footerActionsRect.width,
					buttonBoxes,
					collisions,
					rowChecks
				};
			});

			assert.equal(
				layoutMetrics.closedDialogDisplay,
				'none',
				`Closed delete dialog must stay hidden on ${vpLabel}`
			);
			assert.equal(layoutMetrics.countText, '128', 'Expected 3-digit updates count badge');
			assert.equal(layoutMetrics.headerWrap, 'wrap');
			assert.equal(layoutMetrics.aiAboveTitle, true, 'AI assistant must remain above title field');
			assert.equal(layoutMetrics.audienceFlexBasis, 'auto');
			assert.ok(
				Math.abs(layoutMetrics.audienceHeight - layoutMetrics.expectedNaturalAudienceHeight) <= 1.5,
				`Expected .audience-section height (${layoutMetrics.audienceHeight}px) to match natural content height (${layoutMetrics.expectedNaturalAudienceHeight}px) on ${vpLabel}`
			);

			for (const rowCheck of layoutMetrics.rowChecks) {
				assert.equal(rowCheck.rowDirection, 'column', `Expected stacked .post-row on ${vpLabel}`);
				assert.equal(
					rowCheck.linkDirection,
					'column',
					`Expected stacked .post-card-link on ${vpLabel}`
				);
				assert.equal(
					rowCheck.dateDirection,
					'row',
					`Expected horizontal top-strip .post-date on ${vpLabel}`
				);
				assert.ok(
					Math.abs(rowCheck.bodyWidth - rowCheck.rowClientWidth) <= 1,
					`Expected full-width .post-body (${rowCheck.rowClientWidth}px) on ${vpLabel}, got ${rowCheck.bodyWidth}px`
				);
				assert.equal(rowCheck.dateAboveBody, true);
				assert.equal(rowCheck.metaBelowLink, true);
			}

			assert.deepEqual(
				layoutMetrics.buttonBoxes.map((b) => b.label),
				['Delete post', 'Unpublish to draft', 'Update published post']
			);
			assert.deepEqual(
				layoutMetrics.collisions,
				[],
				`Expected zero footer button collisions on ${vpLabel}`
			);
			for (const btnBox of layoutMetrics.buttonBoxes) {
				assert.equal(
					btnBox.insideCard,
					true,
					`Expected ${btnBox.label} inside .editor-card borders on ${vpLabel}`
				);
				if (btnBox.label !== 'Delete post') {
					assert.equal(btnBox.whiteSpace, 'normal');
					assert.ok(
						Math.abs(btnBox.width - layoutMetrics.footerActionsWidth) <= 1,
						`Expected full readable width (${layoutMetrics.footerActionsWidth}px) for ${btnBox.label} on ${vpLabel}, got ${btnBox.width}px`
					);
				}
			}

			await assertZeroHorizontalScroll(`${vpLabel} (default state)`);

			// 2. Open AI assistant panel and verify 0px horizontal scroll + 44px targets across all 10 control groups
			await page.locator('.ai-header button').click();
			await page.locator('#news-ai-panel').waitFor({ state: 'visible' });
			await assertZeroHorizontalScroll(`${vpLabel} (AI assistant open)`);

			const touchTargets = await page.evaluate(() => {
				/** @type {{ group: string, selector: string }[]} */
				const specs = [
					{ group: '1:header-actions', selector: '.btn-new, .btn-toggle' },
					{ group: '2:inline-post-delete', selector: '.btn-delete-inline' },
					{ group: '3:show-more-posts', selector: '.btn-show-more' },
					{ group: '4:ai-header-and-clear', selector: '.ai-header button, .ai-clear-btn' },
					{ group: '5:ai-quick-prompts', selector: '.quick-prompt' },
					{
						group: '6:ai-style-and-send',
						selector: '.ai-style-select select, .ai-send-btn'
					},
					{ group: '7:update-title-input', selector: '#update-title-input' },
					{
						group: '8:visibility-and-audience-switches',
						selector: '.visibility-toggle, .audience-toggle'
					},
					{ group: '9:recipient-status-chips', selector: '.status-chip' },
					{
						group: '10:editor-format-toggles',
						selector: '.learn-editor-shell [role="group"][aria-label="Editor format"] button'
					}
				];

				return specs.map(({ group, selector }) => {
					const elements = [...document.querySelectorAll(selector)];
					return {
						group,
						count: elements.length,
						boxes: elements.map((el) => {
							const r = el.getBoundingClientRect();
							return {
								text:
									(el.textContent || '').trim().slice(0, 30) ||
									el.getAttribute('aria-label') ||
									el.id,
								width: Math.round(r.width * 100) / 100,
								height: Math.round(r.height * 100) / 100
							};
						})
					};
				});
			});

			assert.equal(touchTargets.length, 10, 'Expected all 10 control groups checked');
			for (const entry of touchTargets) {
				assert.ok(entry.count >= 1, `Expected visible controls for ${entry.group} on ${vpLabel}`);
				for (const box of entry.boxes) {
					assert.ok(
						box.width >= 43.9 && box.height >= 43.9,
						`Expected >=44x44px coarse target in ${entry.group} (${box.text}) on ${vpLabel}, got ${box.width}x${box.height}`
					);
				}
			}

			// Close AI assistant before dialog check
			await page.locator('.ai-header button').click();

			// 3. Open native delete confirmation modal on the post with an unbroken headline and verify wrapping & bounds
			await page.locator('.btn-delete-inline').nth(1).click();
			await page.locator('dialog[open]').waitFor({ state: 'visible' });
			await assertZeroHorizontalScroll(`${vpLabel} (delete dialog open)`);

			const dialogCheck = await page.evaluate(() => {
				const dialog = /** @type {HTMLDialogElement | null} */ (
					document.querySelector('dialog[open]')
				);
				const titleP = dialog?.querySelector('.dialog-target-title');
				const dialogBtns = dialog ? [...dialog.querySelectorAll('button')] : [];
				if (!dialog || !titleP || dialogBtns.length !== 2) {
					throw new Error('Missing open delete dialog elements');
				}
				const dRect = dialog.getBoundingClientRect();
				const tRect = titleP.getBoundingClientRect();
				const [cancelRect, deleteRect] = dialogBtns.map((b) => b.getBoundingClientRect());
				const overlaps =
					cancelRect.left < deleteRect.right - 0.5 &&
					deleteRect.left < cancelRect.right - 0.5 &&
					cancelRect.top < deleteRect.bottom - 0.5 &&
					deleteRect.top < cancelRect.bottom - 0.5;
				return {
					dialogFitsViewport: dRect.left >= 0 && dRect.right <= window.innerWidth + 0.5,
					titleFitsDialog: tRect.right <= dRect.right - 2 && tRect.height > 32,
					buttonsFitDialog:
						cancelRect.left >= dRect.left &&
						cancelRect.right <= dRect.right &&
						deleteRect.left >= dRect.left &&
						deleteRect.right <= dRect.right,
					buttonsMin44:
						cancelRect.width >= 43.9 &&
						cancelRect.height >= 43.9 &&
						deleteRect.width >= 43.9 &&
						deleteRect.height >= 43.9,
					overlaps
				};
			});

			assert.equal(dialogCheck.dialogFitsViewport, true, `Dialog must fit ${vpLabel}`);
			assert.equal(
				dialogCheck.titleFitsDialog,
				true,
				`Unbroken title must wrap inside dialog on ${vpLabel}`
			);
			assert.equal(dialogCheck.buttonsFitDialog, true, `Dialog buttons must fit ${vpLabel}`);
			assert.equal(dialogCheck.buttonsMin44, true, `Dialog buttons must be >=44px on ${vpLabel}`);
			assert.equal(dialogCheck.overlaps, false, `Dialog buttons must not collide on ${vpLabel}`);

			await page.locator('dialog[open] button', { hasText: 'Cancel' }).click();
			await page.waitForFunction(() => !document.querySelector('dialog[open]'));
		}

		// 4. Verify short landscape 568x320 viewport bounds and scrolls native <dialog>
		await page.setViewportSize({ width: 568, height: 320 });
		await page.locator('.btn-delete-inline').nth(1).click();
		await page.locator('dialog[open]').waitFor({ state: 'visible' });

		const landscapeDialog = await page.evaluate(() => {
			const dialog = /** @type {HTMLDialogElement | null} */ (
				document.querySelector('dialog[open]')
			);
			if (!dialog) throw new Error('Expected open dialog at 568x320');
			const style = getComputedStyle(dialog);
			const rectBefore = dialog.getBoundingClientRect();
			const isScrollable = dialog.scrollHeight > dialog.clientHeight;
			dialog.scrollTop = dialog.scrollHeight;
			const deleteBtn = [...dialog.querySelectorAll('button')].find((b) =>
				(b.textContent || '').includes('Delete permanently')
			);
			if (!deleteBtn) throw new Error('Missing Delete permanently button');
			const btnRect = deleteBtn.getBoundingClientRect();
			const dialogRect = dialog.getBoundingClientRect();
			return {
				overflowY: style.overflowY,
				top: rectBefore.top,
				bottom: rectBefore.bottom,
				height: rectBefore.height,
				isScrollable,
				deleteVisibleAfterScroll:
					btnRect.top >= dialogRect.top - 0.5 && btnRect.bottom <= dialogRect.bottom + 0.5
			};
		});

		assert.equal(landscapeDialog.overflowY, 'auto');
		assert.ok(landscapeDialog.top >= 0, `Expected dialog top >= 0, got ${landscapeDialog.top}`);
		assert.ok(
			landscapeDialog.bottom <= 320.5 && landscapeDialog.height <= 288.5,
			`Expected dialog bounded within 568x320 (<=288px), got height=${landscapeDialog.height}, bottom=${landscapeDialog.bottom}`
		);
		assert.equal(landscapeDialog.isScrollable, true, 'Expected 568x320 dialog to scroll');
		assert.equal(
			landscapeDialog.deleteVisibleAfterScroll,
			true,
			'Expected Delete permanently button reachable by scrolling 568x320 dialog'
		);

		await coarseContext.close();

		// 5. Verify desktop (>640px) fine-pointer layout and compact control heights remain unchanged
		const desktopContext = await browser.newContext({
			viewport: { width: 1024, height: 768 },
			hasTouch: false,
			isMobile: false
		});
		await desktopContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const desktopPage = await desktopContext.newPage();
		await desktopPage.goto(testUrl, { waitUntil: 'load' });
		await desktopPage.waitForFunction(
			() => Boolean(/** @type {any} */ (window).__TEST_READY),
			null,
			{ timeout: 30_000 }
		);
		await desktopPage
			.locator('[role="group"][aria-label="Editor format"] button')
			.first()
			.waitFor({ state: 'visible', timeout: 30_000 });

		const desktopMetrics = await desktopPage.evaluate(() => {
			const row = document.querySelector('.post-row');
			const link = document.querySelector('.post-card-link');
			const footer = document.querySelector('.editor-footer');
			const deleteInline = document.querySelector('.btn-delete-inline');
			const formatBtn = document.querySelector(
				'.learn-editor-shell [role="group"][aria-label="Editor format"] button'
			);
			const switchLabel = document.querySelector('.visibility-toggle');
			if (!row || !link || !footer || !deleteInline || !formatBtn || !switchLabel) {
				throw new Error('Missing desktop Updates Studio elements');
			}
			return {
				coarseMatches: window.matchMedia('(pointer: coarse)').matches,
				rowDirection: getComputedStyle(row).flexDirection,
				linkDirection: getComputedStyle(link).flexDirection,
				footerDirection: getComputedStyle(footer).flexDirection,
				deleteInlineHeight: deleteInline.getBoundingClientRect().height,
				formatBtnHeight: formatBtn.getBoundingClientRect().height,
				switchHeight: switchLabel.getBoundingClientRect().height
			};
		});

		assert.equal(desktopMetrics.coarseMatches, false);
		assert.equal(desktopMetrics.rowDirection, 'row');
		assert.equal(desktopMetrics.linkDirection, 'row');
		assert.equal(desktopMetrics.footerDirection, 'row');
		assert.equal(desktopMetrics.deleteInlineHeight, 36);
		assert.ok(desktopMetrics.formatBtnHeight < 36);
		assert.equal(desktopMetrics.switchHeight, 26);

		await desktopContext.close();
	} finally {
		await browser.close();
		if (server) {
			await new Promise((resolveClose) => {
				server?.closeAllConnections?.();
				server?.close(() => resolveClose(undefined));
			});
		}
		fs.rmSync(tempCacheDir, { recursive: true, force: true });
	}
});

/**
 * Parses PostgREST `in.(...)` filter strings into value arrays.
 * @param {string | null} rawFilter
 */
function parsePostgrestInFilter(rawFilter) {
	if (!rawFilter || !rawFilter.startsWith('in.(') || !rawFilter.endsWith(')')) return null;
	const inner = rawFilter.slice(4, -1);
	if (!inner) return [];
	return inner.split(',').map((entry) => entry.replace(/^"|"$/g, ''));
}

/**
 * Starts an in-process HTTP PostgREST server enforcing `api.max_rows = 1000` and Kong's 8KB URI limit.
 * @param {{
 *   group_memberships: any[],
 *   profiles: any[],
 *   group_membership_emails: any[],
 *   group_membership_email_sends: any[]
 * }} tables
 * @param {{
 *   onAfterGet?: (ctx: { table: string, url: URL, returnedRows: any[] }) => Promise<void> | void,
 *   onBeforePost?: (ctx: { table: string, rows: any[], postIndexForTable: number }) => Promise<{ status: number, body: any } | null> | { status: number, body: any } | null,
 *   onAfterPost?: (ctx: { table: string, insertedRows: any[], postIndexForTable: number }) => Promise<void> | void,
 *   onBeforePatch?: (ctx: { table: string, url: URL, parsedBody: any, matchedRows: any[] }) => Promise<{ status: number, body: any } | null> | { status: number, body: any } | null
 * }} [hooks]
 */
function startMaxRowsPostgrestServer(tables, hooks = {}) {
	const MAX_ROWS = 1000;
	const MAX_URI_BYTES = 8192;
	/** @type {{ method: string, path: string, offset: number, cursor: string | null, limit: number, returned: number }[]} */
	const requestLog = [];
	/** @type {Record<string, number>} */
	const postCountsByTable = {};
	let emailSeq = 1;
	let sendSeq = 1;

	const respondJson = (req, res, statusCode, rows) => {
		const accept = req.headers.accept || '';
		if (accept.includes('application/vnd.pgrst.object+json')) {
			if (!rows.length) {
				res.writeHead(406, { 'content-type': 'application/json; charset=utf-8' });
				res.end(
					JSON.stringify({
						code: 'PGRST116',
						details: 'The result contains 0 rows',
						hint: null,
						message: 'JSON object requested, multiple (or no) rows returned'
					})
				);
				return;
			}
			res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify(rows[0]));
			return;
		}
		res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify(rows));
	};

	const server = http.createServer(async (req, res) => {
		const rawUrl = req.url ?? '/';
		if (Buffer.byteLength(rawUrl, 'utf8') > MAX_URI_BYTES) {
			res.writeHead(414, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ message: '414 Request-URI Too Large' }));
			return;
		}

		const url = new URL(rawUrl, 'http://127.0.0.1');
		const table = url.pathname.replace(/^\/rest\/v1\//, '');
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString('utf8');
		const parsedBody = rawBody ? JSON.parse(rawBody) : null;

		const applyFilters = (rows) => {
			let filtered = [...rows];
			for (const [key, value] of url.searchParams.entries()) {
				if (['select', 'order', 'offset', 'limit', 'columns'].includes(key)) continue;
				if (value.startsWith('eq.')) {
					const expected = value.slice(3);
					filtered = filtered.filter((row) => String(row[key] ?? '') === expected);
				} else if (value.startsWith('gt.')) {
					const lower = value.slice(3);
					filtered = filtered.filter(
						(row) => row[key] !== null && row[key] !== undefined && String(row[key]) > String(lower)
					);
				} else if (value.startsWith('gte.')) {
					const lower = value.slice(4);
					filtered = filtered.filter(
						(row) =>
							row[key] !== null && row[key] !== undefined && String(row[key]) >= String(lower)
					);
				} else if (value.startsWith('lt.')) {
					const upper = value.slice(3);
					filtered = filtered.filter(
						(row) => row[key] !== null && row[key] !== undefined && String(row[key]) < String(upper)
					);
				} else if (value.startsWith('lte.')) {
					const upper = value.slice(4);
					filtered = filtered.filter(
						(row) =>
							row[key] !== null && row[key] !== undefined && String(row[key]) <= String(upper)
					);
				} else if (value === 'is.null') {
					filtered = filtered.filter((row) => row[key] === null || row[key] === undefined);
				} else if (value === 'not.is.null') {
					filtered = filtered.filter((row) => row[key] !== null && row[key] !== undefined);
				} else if (value.startsWith('in.(')) {
					const allowed = new Set(parsePostgrestInFilter(value) ?? []);
					filtered = filtered.filter((row) => allowed.has(String(row[key] ?? '')));
				} else if (value.startsWith('cs.')) {
					const needle = JSON.parse(value.slice(3));
					filtered = filtered.filter((row) =>
						Object.entries(needle).every(([k, v]) => row[key]?.[k] === v)
					);
				}
			}
			const orderParam = url.searchParams.get('order');
			if (orderParam) {
				const specs = orderParam.split(',').map((part) => {
					const [col, dir] = part.split('.');
					return { col, desc: dir === 'desc' };
				});
				filtered.sort((left, right) => {
					for (const { col, desc } of specs) {
						const a = String(left[col] ?? '');
						const b = String(right[col] ?? '');
						if (a !== b) return desc ? b.localeCompare(a) : a.localeCompare(b);
					}
					return 0;
				});
			} else if (table === 'group_membership_email_sends') {
				// Simulate heap order where updated 'sent' tuples appear ahead of 'pending' tuples
				// so any unpaginated read capped at api.max_rows=1000 would miss remaining pending rows.
				filtered.sort((left, right) => {
					const rank = (row) => (row.send_state === 'sent' ? 0 : 1);
					return rank(left) - rank(right);
				});
			}
			return filtered;
		};

		if (req.method === 'GET') {
			const source = tables[table];
			if (!source) {
				res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ message: `Unknown table ${table}` }));
				return;
			}
			const filtered = applyFilters(source);
			const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
			const requestedLimit = url.searchParams.has('limit')
				? Number.parseInt(url.searchParams.get('limit') ?? `${MAX_ROWS}`, 10)
				: MAX_ROWS;
			const effectiveLimit = Math.min(requestedLimit, MAX_ROWS);
			const sliced = filtered.slice(offset, offset + effectiveLimit).map((row) => ({ ...row }));
			let cursor = null;
			for (const [, val] of url.searchParams.entries()) {
				if (val.startsWith('gt.')) {
					cursor = val.slice(3);
					break;
				}
			}
			requestLog.push({
				method: 'GET',
				path: table,
				offset,
				cursor,
				limit: effectiveLimit,
				returned: sliced.length
			});
			await hooks.onAfterGet?.({ table, url, returnedRows: sliced });
			respondJson(req, res, 200, sliced);
			return;
		}

		if (req.method === 'POST') {
			const rows = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
			if (table === 'group_membership_email_sends' && rows.length > MAX_ROWS) {
				res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ message: `Batch size ${rows.length} exceeds ${MAX_ROWS}` }));
				return;
			}
			postCountsByTable[table] = (postCountsByTable[table] ?? 0) + 1;
			const postIndexForTable = postCountsByTable[table];
			const intercepted = await hooks.onBeforePost?.({ table, rows, postIndexForTable });
			if (intercepted) {
				res.writeHead(intercepted.status, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify(intercepted.body));
				return;
			}

			const inserted = rows.map((row) => {
				const record = {
					id:
						row.id ??
						(table === 'group_membership_emails'
							? `00000000-0000-4000-8888-${String(emailSeq++).padStart(12, '0')}`
							: `00000000-0000-4000-7777-${String(sendSeq++).padStart(12, '0')}`),
					created_at: row.created_at ?? '2026-11-30T12:00:00.000Z',
					...row
				};
				tables[table].push(record);
				return record;
			});
			requestLog.push({
				method: 'POST',
				path: table,
				offset: 0,
				cursor: null,
				limit: rows.length,
				returned: inserted.length
			});
			await hooks.onAfterPost?.({ table, insertedRows: inserted, postIndexForTable });
			respondJson(req, res, 201, inserted);
			return;
		}

		if (req.method === 'PATCH') {
			const source = tables[table];
			const matchedRows = applyFilters(source);
			const intercepted = await hooks.onBeforePatch?.({
				table,
				url,
				parsedBody,
				matchedRows
			});
			if (intercepted) {
				res.writeHead(intercepted.status, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify(intercepted.body));
				return;
			}

			const matched = new Set(matchedRows);
			const updated = [];
			for (const row of source) {
				if (matched.has(row)) {
					Object.assign(row, parsedBody);
					updated.push({ ...row });
				}
			}
			respondJson(req, res, 200, updated);
			return;
		}

		if (req.method === 'DELETE') {
			const matched = new Set(applyFilters(tables[table]));
			tables[table] = tables[table].filter((row) => !matched.has(row));
			if (table === 'group_membership_emails') {
				const remainingEmailIds = new Set(tables.group_membership_emails.map((row) => row.id));
				tables.group_membership_email_sends = tables.group_membership_email_sends.filter((row) =>
					remainingEmailIds.has(row.email_id)
				);
			}
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end('[]');
			return;
		}

		res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ message: `Unsupported ${req.method}` }));
	});

	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.removeListener('error', reject);
			const addr = server.address();
			if (!addr || typeof addr !== 'object') {
				reject(new Error('Failed to bind PostgREST test server'));
				return;
			}
			resolve({
				origin: `http://127.0.0.1:${addr.port}`,
				requestLog,
				close: () =>
					new Promise((done) => {
						server.closeAllConnections?.();
						server.close(() => done(undefined));
					})
			});
		});
	});
}

test('audience over 1,000 paginates group_memberships and profiles past PostgREST api.max_rows=1000 and delivers published item to every eligible member', async () => {
	const groupId = '11111111-1111-4111-8111-111111111111';
	const eligibleCount = 1065;
	/** @type {any[]} */
	const memberships = [];
	/** @type {any[]} */
	const profiles = [];
	const expectedEmails = new Set();

	for (let i = 1; i <= eligibleCount; i += 1) {
		const hex = i.toString(16).padStart(12, '0');
		const userId = `00000000-0000-4000-8100-${hex}`;
		const membershipId = `00000000-0000-4000-8200-${hex}`;
		const status = i <= 900 ? 'active' : i <= 1010 ? 'past_due' : 'cancelled';
		const email = `member-${String(i).padStart(4, '0')}@example.org`;
		expectedEmails.add(email);

		// Add an older membership for the first 50 members so deduplication spans >1,000 rows too
		if (i <= 50) {
			memberships.push({
				id: `00000000-0000-4000-8050-${hex}`,
				group_id: groupId,
				user_id: userId,
				status: 'active',
				started_at: '2025-01-01T00:00:00.000Z',
				ends_at: null,
				created_at: '2025-01-01T00:00:00.000Z'
			});
		}

		memberships.push({
			id: membershipId,
			group_id: groupId,
			user_id: userId,
			status,
			started_at: '2026-02-01T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-02-01T00:00:00.000Z'
		});
		profiles.push({
			user_id: userId,
			email,
			full_name: `Eligible Member ${i}`
		});
	}

	// Add ineligible rows: 25 expired memberships, 10 paused/expired statuses, and 10 blank-email profiles
	for (let j = 1; j <= 25; j += 1) {
		const hex = j.toString(16).padStart(12, '0');
		const userId = `00000000-0000-4000-8300-${hex}`;
		memberships.push({
			id: `00000000-0000-4000-8400-${hex}`,
			group_id: groupId,
			user_id: userId,
			status: 'active',
			started_at: '2025-01-01T00:00:00.000Z',
			ends_at: '2025-06-01T00:00:00.000Z',
			created_at: '2025-01-01T00:00:00.000Z'
		});
		profiles.push({
			user_id: userId,
			email: `expired-${j}@example.org`,
			full_name: `Expired ${j}`
		});
	}
	for (let k = 1; k <= 10; k += 1) {
		const hex = k.toString(16).padStart(12, '0');
		const pausedUserId = `00000000-0000-4000-8500-${hex}`;
		memberships.push({
			id: `00000000-0000-4000-8600-${hex}`,
			group_id: groupId,
			user_id: pausedUserId,
			status: 'paused',
			started_at: '2026-02-01T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-02-01T00:00:00.000Z'
		});
		profiles.push({
			user_id: pausedUserId,
			email: `paused-${k}@example.org`,
			full_name: `Paused ${k}`
		});

		const noEmailUserId = `00000000-0000-4000-8700-${hex}`;
		memberships.push({
			id: `00000000-0000-4000-8800-${hex}`,
			group_id: groupId,
			user_id: noEmailUserId,
			status: 'active',
			started_at: '2026-02-01T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-02-01T00:00:00.000Z'
		});
		profiles.push({
			user_id: noEmailUserId,
			email: '   ',
			full_name: `No Email ${k}`
		});
	}

	/** @type {{ group_memberships: any[], profiles: any[], group_membership_emails: any[], group_membership_email_sends: any[] }} */
	const tables = {
		group_memberships: memberships,
		profiles,
		group_membership_emails: [],
		group_membership_email_sends: []
	};

	const postgrest = await startMaxRowsPostgrestServer(tables);
	try {
		const serviceSupabase = createClient(postgrest.origin, 'test-service-key', {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		// Sanity-check: unpaginated read is capped at 1,000 rows by PostgREST api.max_rows=1000
		const { data: unpaginated } = await serviceSupabase
			.from('group_memberships')
			.select('id')
			.eq('group_id', groupId);
		assert.equal(unpaginated?.length, 1000);

		const audienceStatuses = ['active', 'past_due', 'cancelled'];
		const counted = await countGroupUpdateEmailRecipients(serviceSupabase, groupId, {
			statuses: audienceStatuses
		});
		assert.equal(counted, eligibleCount);

		const recipients = await listGroupUpdateEmailRecipients(serviceSupabase, groupId, {
			statuses: audienceStatuses
		});
		assert.equal(recipients.length, eligibleCount);
		assert.equal(new Set(recipients.map((r) => r.recipient_email)).size, eligibleCount);

		// Confirm deduplicated members kept the newest 0x8200 membership rather than older 0x8050 row
		const firstMember = recipients.find((r) => r.recipient_email === 'member-0001@example.org');
		assert.equal(firstMember?.membership_id, '00000000-0000-4000-8200-000000000001');
		const lastMember = recipients.find((r) => r.recipient_email === 'member-1065@example.org');
		assert.ok(lastMember, 'member beyond 1,000 limit must be included');

		// Confirm group_memberships used keyset cursor pagination (zero non-zero offsets) and profiles used bounded batches
		const cursorMembershipReads = postgrest.requestLog.filter(
			(entry) => entry.method === 'GET' && entry.path === 'group_memberships' && entry.cursor
		);
		assert.ok(
			cursorMembershipReads.length >= 1,
			'expected keyset cursor read on group_memberships'
		);
		const offsetReads = postgrest.requestLog.filter(
			(entry) => entry.method === 'GET' && entry.offset > 0
		);
		assert.equal(offsetReads.length, 0, 'expected zero non-zero OFFSET queries');
		const profileReads = postgrest.requestLog.filter(
			(entry) => entry.method === 'GET' && entry.path === 'profiles'
		);
		assert.ok(profileReads.length >= 6, 'expected batched profile reads under URI & max_rows caps');

		const group = {
			id: groupId,
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		};
		const publishedPost = {
			id: '22222222-2222-4222-8222-222222222222',
			slug: 'citywide-bike-lane-count',
			title: 'Citywide Bike Lane Count',
			summary: 'Over 1,000 riders mobilized.',
			body_markdown: 'Every eligible member receives this update.',
			is_private: false,
			published_at: '2026-11-30T12:00:00.000Z'
		};

		const queued = await queueGroupUpdateEmailBatch(serviceSupabase, {
			group,
			post: publishedPost,
			requestedByUserId: '00000000-0000-4000-8100-000000000001',
			origin: 'https://3fp.org',
			audienceStatuses
		});
		assert.equal(queued.queuedCount, eligibleCount);
		assert.equal(tables.group_membership_email_sends.length, eligibleCount);

		/** @type {Map<string, any>} */
		const deliveredByEmail = new Map();
		let ticks = 0;
		while (ticks < 100) {
			ticks += 1;
			const batchResult = await processQueuedGroupUpdateEmails(serviceSupabase, {
				sendEmail: async (payload) => {
					deliveredByEmail.set(payload.to, payload);
				},
				batchLimit: 250
			});
			if (batchResult.processed === 0) break;
		}

		assert.equal(deliveredByEmail.size, eligibleCount);
		for (const expectedEmail of expectedEmails) {
			const delivered = deliveredByEmail.get(expectedEmail);
			assert.ok(delivered, `expected published update email for ${expectedEmail}`);
			assert.equal(delivered.subject, 'Tempe Bicycle Action Group: Citywide Bike Lane Count');
			assert.match(
				delivered.html,
				/https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/news\?open=citywide-bike-lane-count/
			);
		}
		assert.equal(tables.group_membership_emails[0].status, 'sent');
		assert.equal(tables.group_membership_emails[0].sent_count, eligibleCount);
		assert.equal(tables.group_membership_emails[0].failed_count, 0);
	} finally {
		await postgrest.close();
	}
});

test('staged campaign enqueue prevents early sends, premature finalization, stranded rows, and retry duplicates across second-batch failure and cron interleaving', async () => {
	const groupId = '11111111-2222-4333-8444-555555555555';
	const eligibleCount = 1350;
	/** @type {any[]} */
	const memberships = [];
	/** @type {any[]} */
	const profiles = [];
	const expectedEmails = new Set();

	for (let i = 1; i <= eligibleCount; i += 1) {
		const hex = i.toString(16).padStart(12, '0');
		const userId = `00000000-0000-4000-9100-${hex}`;
		const email = `staged-${String(i).padStart(4, '0')}@example.org`;
		expectedEmails.add(email);
		memberships.push({
			id: `00000000-0000-4000-9200-${hex}`,
			group_id: groupId,
			user_id: userId,
			status: 'active',
			started_at: '2026-03-01T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-03-01T00:00:00.000Z'
		});
		profiles.push({
			user_id: userId,
			email,
			full_name: `Staged Rider ${i}`
		});
	}

	/** @type {{ group_memberships: any[], profiles: any[], group_membership_emails: any[], group_membership_email_sends: any[] }} */
	const tables = {
		group_memberships: memberships,
		profiles,
		group_membership_emails: [],
		group_membership_email_sends: []
	};

	/** @type {Map<string, number>} */
	const sendCountsByRecipient = new Map();
	const recordSend = async (payload) => {
		sendCountsByRecipient.set(payload.to, (sendCountsByRecipient.get(payload.to) ?? 0) + 1);
	};

	/** @type {any} */
	let serviceSupabase = null;
	let failSecondDeliveryBatchOnce = true;
	let simulatePostCommitActivationTimeoutOnce = true;
	let cronInterleavedOnFailedAttempt = false;
	let cronInterleavedOnSucceededAttempt = false;

	const postgrest = await startMaxRowsPostgrestServer(tables, {
		onBeforePatch: ({ table, parsedBody, matchedRows }) => {
			// On the retry's final activation PATCH (status: 'draft' -> 'scheduled'), simulate a
			// response error AFTER the database row has already committed 'scheduled'.
			if (
				table === 'group_membership_emails' &&
				parsedBody?.status === 'scheduled' &&
				simulatePostCommitActivationTimeoutOnce &&
				matchedRows.length === 1
			) {
				simulatePostCommitActivationTimeoutOnce = false;
				Object.assign(matchedRows[0], parsedBody);
				return {
					status: 504,
					body: { message: 'Gateway timeout after activation commit' }
				};
			}
			return null;
		},
		onBeforePost: async ({ table, postIndexForTable }) => {
			// Attempt 1 inserts Batch 1 (postIndex 1) then Batch 2 (postIndex 2): fail Batch 2!
			if (
				table === 'group_membership_email_sends' &&
				failSecondDeliveryBatchOnce &&
				postIndexForTable === 2
			) {
				failSecondDeliveryBatchOnce = false;
				return {
					status: 500,
					body: { message: 'Simulated database error on second delivery batch insert' }
				};
			}
			return null;
		},
		onAfterPost: async ({ table, postIndexForTable }) => {
			if (table !== 'group_membership_email_sends') return;

			// Interleave cron right after Batch 1 (1,000 rows) is durable, BEFORE Batch 2 (350 rows) runs!
			if (postIndexForTable === 1) {
				const interleaved = await processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: recordSend,
					batchLimit: 1000
				});
				assert.equal(interleaved.processed, 0, 'cron must not process a staged campaign early');
				assert.equal(interleaved.sent, 0);
				assert.equal(sendCountsByRecipient.size, 0, 'zero early sends allowed during staging');
				cronInterleavedOnFailedAttempt = true;
			}

			// On manager retry (postIndex 3 is retry Batch 1 of 1,000 rows, before postIndex 4's 350 rows),
			// interleave cron with batchLimit=1000 to verify cron cannot send Batch 1, finalize early,
			// and strand Batch 2!
			if (postIndexForTable === 3) {
				const interleaved = await processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: recordSend,
					batchLimit: 1000
				});
				assert.equal(interleaved.processed, 0, 'cron must not finalize incomplete staged batch');
				assert.equal(interleaved.sent, 0);
				assert.equal(tables.group_membership_emails[0]?.status, 'draft');
				cronInterleavedOnSucceededAttempt = true;
			}
		}
	});

	try {
		serviceSupabase = createClient(postgrest.origin, 'test-service-key', {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		const group = {
			id: groupId,
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		};
		const post = {
			id: '33333333-3333-4333-8333-333333333333',
			slug: 'atomic-staging-check',
			title: 'Atomic Staging Check',
			summary: 'No partial campaign leaks.',
			body_markdown: 'All recipients become runnable together.',
			is_private: false,
			published_at: '2026-11-30T12:00:00.000Z'
		};

		// Attempt 1: Batch 1 inserts, cron interleaves (sends 0), Batch 2 fails -> clean rollback!
		await assert.rejects(
			() =>
				queueGroupUpdateEmailBatch(serviceSupabase, {
					group,
					post,
					requestedByUserId: '00000000-0000-4000-9100-000000000001',
					origin: 'https://3fp.org',
					audienceStatuses: ['active']
				}),
			/** @param {any} err */
			(err) =>
				/Simulated database error on second delivery batch insert/.test(
					String(err?.message ?? err ?? '')
				)
		);
		assert.equal(cronInterleavedOnFailedAttempt, true);
		assert.equal(sendCountsByRecipient.size, 0, 'no early sends before rollback');
		assert.equal(tables.group_membership_emails.length, 0, 'failed staged campaign cleaned up');
		assert.equal(tables.group_membership_email_sends.length, 0, 'no orphaned delivery rows left');

		// Attempt 2 (manager retry): cron interleaves between Batch 1 and Batch 2 without premature
		// send/finalization, then Batch 2 completes and campaign activates to 'scheduled'.
		const retried = await queueGroupUpdateEmailBatch(serviceSupabase, {
			group,
			post,
			requestedByUserId: '00000000-0000-4000-9100-000000000001',
			origin: 'https://3fp.org',
			audienceStatuses: ['active']
		});
		assert.equal(cronInterleavedOnSucceededAttempt, true);
		assert.equal(retried.queuedCount, eligibleCount);
		assert.equal(tables.group_membership_emails.length, 1);
		assert.equal(tables.group_membership_emails[0].status, 'scheduled');
		assert.equal(tables.group_membership_email_sends.length, eligibleCount);
		assert.equal(sendCountsByRecipient.size, 0, 'still zero sends prior to post-activation cron');

		// Drain queue via cron: every recipient receives exactly 1 email, zero stranded rows.
		let ticks = 0;
		while (ticks < 50) {
			ticks += 1;
			const result = await processQueuedGroupUpdateEmails(serviceSupabase, {
				sendEmail: recordSend,
				batchLimit: 300
			});
			if (result.processed === 0) break;
		}

		assert.equal(sendCountsByRecipient.size, eligibleCount, 'zero omissions');
		for (const email of expectedEmails) {
			assert.equal(sendCountsByRecipient.get(email), 1, `expected exactly 1 send for ${email}`);
		}
		const strandedPending = tables.group_membership_email_sends.filter(
			(row) => row.send_state !== 'sent'
		);
		assert.equal(strandedPending.length, 0, 'zero stranded delivery rows');
		assert.equal(tables.group_membership_emails[0].status, 'sent');
		assert.equal(tables.group_membership_emails[0].sent_count, eligibleCount);
		assert.equal(tables.group_membership_emails[0].failed_count, 0);
	} finally {
		await postgrest.close();
	}
});

test('cursor-convergent audience selection remains complete and duplicate-free when more than 1,000 memberships change during the scan', async () => {
	const groupId = '44444444-4444-4444-8444-444444444444';
	const initialCount = 2200;
	/** @type {any[]} */
	const memberships = [];
	/** @type {any[]} */
	const profiles = [];

	// Initial 2,200 active members with IDs in 0x5000 block so we can insert both < cursor (0x1000) and > cursor (0x9000)
	for (let i = 1; i <= initialCount; i += 1) {
		const hex = i.toString(16).padStart(12, '0');
		const userId = `00000000-0000-4000-a100-${hex}`;
		memberships.push({
			id: `00000000-0000-4000-5000-${hex}`,
			group_id: groupId,
			user_id: userId,
			status: 'active',
			started_at: '2026-01-15T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-01-15T00:00:00.000Z'
		});
		profiles.push({
			user_id: userId,
			email: `initial-${String(i).padStart(4, '0')}@example.org`,
			full_name: `Initial Member ${i}`
		});
	}

	// Pre-seed profiles for 600 brand-new members who will join mid-scan
	for (let n = 1; n <= 600; n += 1) {
		const hex = n.toString(16).padStart(12, '0');
		profiles.push({
			user_id: `00000000-0000-4000-b100-${hex}`,
			email: `joined-${String(n).padStart(4, '0')}@example.org`,
			full_name: `Joined Mid-Scan ${n}`
		});
	}

	/** @type {{ group_memberships: any[], profiles: any[], group_membership_emails: any[], group_membership_email_sends: any[] }} */
	const tables = {
		group_memberships: memberships,
		profiles,
		group_membership_emails: [],
		group_membership_email_sends: []
	};

	let membershipPageReads = 0;
	let totalMutatedMemberships = 0;

	const postgrest = await startMaxRowsPostgrestServer(tables, {
		onAfterGet: ({ table, url }) => {
			if (table !== 'group_memberships') return;
			// Only count full-group page scans (not targeted per-user reconciliation batches)
			if (url.searchParams.has('user_id')) return;
			membershipPageReads += 1;

			// Right after Pass 1 Page 1 (1,000 rows: initial-0001..initial-1000) returns,
			// mutate 1,250 memberships before Page 2 executes!
			if (membershipPageReads === 1) {
				// 1. 500 already-scanned Page-1 members (1..500) cancel/expire or are deleted
				// (OFFSET pagination would shift 1001..1500 backward by 500 and skip all 500 of them!)
				const deletedIds = new Set();
				for (let i = 1; i <= 250; i += 1) {
					deletedIds.add(`00000000-0000-4000-5000-${i.toString(16).padStart(12, '0')}`);
				}
				tables.group_memberships = tables.group_memberships.filter(
					(row) => !deletedIds.has(row.id)
				);
				totalMutatedMemberships += 250;

				for (let i = 251; i <= 500; i += 1) {
					const targetId = `00000000-0000-4000-5000-${i.toString(16).padStart(12, '0')}`;
					const row = tables.group_memberships.find((entry) => entry.id === targetId);
					if (row) {
						row.status = i <= 375 ? 'paused' : 'expired';
						totalMutatedMemberships += 1;
					}
				}

				// 2. 350 new members insert with UUIDs BEFORE Page 1's cursor (0x1000 < 0x5000)
				// and 250 new members insert with UUIDs AFTER Page 1's cursor (0x9000 > 0x5000)
				for (let n = 1; n <= 600; n += 1) {
					const hex = n.toString(16).padStart(12, '0');
					const block = n <= 350 ? '1000' : '9000';
					tables.group_memberships.push({
						id: `00000000-0000-4000-${block}-${hex}`,
						group_id: groupId,
						user_id: `00000000-0000-4000-b100-${hex}`,
						status: n % 3 === 0 ? 'past_due' : 'active',
						started_at: '2026-06-01T00:00:00.000Z',
						ends_at: null,
						created_at: '2026-06-01T00:00:00.000Z'
					});
					totalMutatedMemberships += 1;
				}

				// 3. 150 existing eligible members ahead of Page 1's cursor (1601..1750) renew mid-scan:
				// their >cursor 0x5000 row becomes 'expired' while a new 'active' 0x2000 row (<cursor!) is inserted!
				for (let r = 1601; r <= 1750; r += 1) {
					const hex = r.toString(16).padStart(12, '0');
					const oldRow = tables.group_memberships.find(
						(entry) => entry.id === `00000000-0000-4000-5000-${hex}`
					);
					if (oldRow) {
						oldRow.status = 'expired';
						tables.group_memberships.push({
							id: `00000000-0000-4000-2000-${hex}`,
							group_id: groupId,
							user_id: oldRow.user_id,
							status: 'active',
							started_at: '2026-07-01T00:00:00.000Z',
							ends_at: null,
							created_at: '2026-07-01T00:00:00.000Z'
						});
						totalMutatedMemberships += 1;
					}
				}
			}
		}
	});

	try {
		const serviceSupabase = createClient(postgrest.origin, 'test-service-key', {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		const recipients = await listGroupUpdateEmailRecipients(serviceSupabase, groupId, {
			statuses: ['active', 'past_due', 'cancelled']
		});

		assert.equal(totalMutatedMemberships, 1250, 'expected >1,000 memberships mutating mid-scan');

		// Expected exact post-churn audience:
		// - initial 501..2200 (1,700 members, including 1001..1500 that OFFSET skips and 1601..1750 whose IDs moved <cursor)
		// - joined 1..600 (600 members, both <cursor and >cursor)
		// - 0 exited members (initial 1..500)
		const expectedCount = 1700 + 600;
		assert.equal(recipients.length, expectedCount);

		const recipientEmails = recipients.map((r) => r.recipient_email);
		const uniqueRecipientEmails = new Set(recipientEmails);
		assert.equal(uniqueRecipientEmails.size, expectedCount, 'expected zero duplicate recipients');

		for (let exited = 1; exited <= 500; exited += 1) {
			assert.equal(
				uniqueRecipientEmails.has(`initial-${String(exited).padStart(4, '0')}@example.org`),
				false,
				`exited member initial-${exited} should not receive update`
			);
		}
		for (let kept = 501; kept <= 2200; kept += 1) {
			assert.equal(
				uniqueRecipientEmails.has(`initial-${String(kept).padStart(4, '0')}@example.org`),
				true,
				`untouched/renewed eligible member initial-${kept} must not be skipped`
			);
		}
		for (let joined = 1; joined <= 600; joined += 1) {
			assert.equal(
				uniqueRecipientEmails.has(`joined-${String(joined).padStart(4, '0')}@example.org`),
				true,
				`mid-scan joined member joined-${joined} must be included`
			);
		}

		// Verify renewed member 1650 references the new 0x2000 active membership ID
		const renewedSample = recipients.find((r) => r.recipient_email === 'initial-1650@example.org');
		assert.equal(
			renewedSample?.membership_id,
			`00000000-0000-4000-2000-${(1650).toString(16).padStart(12, '0')}`
		);

		const nonZeroOffsets = postgrest.requestLog.filter(
			(entry) => entry.method === 'GET' && entry.offset > 0
		);
		assert.equal(nonZeroOffsets.length, 0, 'audience scan must not use non-zero OFFSET');

		// Also verify continuous multi-pass churn where renewals (<cursor) occur on EVERY pass
		// (exhausting stabilization passes and exercising targeted per-user + watermark reconciliation,
		// including a brand-new <cursor join and a behind-cursor status exit mid-final-pass):
		const finalPassJoinUserId = '00000000-0000-4000-b999-000000000001';
		tables.profiles.push({
			user_id: finalPassJoinUserId,
			email: 'final-pass-join@example.org',
			full_name: 'Final Pass Joiner'
		});
		let fullScanPage1Count = 0;
		let multiPassReads = 0;
		let continuousRenewalIndex = 1801;
		const multiPassHooksServer = await startMaxRowsPostgrestServer(tables, {
			onAfterGet: ({ table, url }) => {
				if (
					table !== 'group_memberships' ||
					url.searchParams.has('user_id') ||
					url.searchParams.has('updated_at') ||
					url.searchParams.has('created_at')
				) {
					return;
				}
				multiPassReads += 1;
				// On Page 1 of EVERY full-group scan pass (passes 1..4), renew 10 more members ahead of cursor
				// into a smaller UUID (<cursor) so no two consecutive passes match!
				if (!url.searchParams.toString().includes('gt.')) {
					fullScanPage1Count += 1;
					if (continuousRenewalIndex <= 1840) {
						for (let step = 0; step < 10 && continuousRenewalIndex <= 1840; step += 1) {
							const idx = continuousRenewalIndex++;
							const hex = idx.toString(16).padStart(12, '0');
							const existingRow = tables.group_memberships.find(
								(entry) => entry.id === `00000000-0000-4000-5000-${hex}`
							);
							if (existingRow) {
								existingRow.status = 'expired';
								tables.group_memberships.push({
									id: `00000000-0000-4000-0500-${hex}`,
									group_id: groupId,
									user_id: existingRow.user_id,
									status: 'active',
									started_at: '2026-08-01T00:00:00.000Z',
									ends_at: null,
									created_at: '2026-08-01T00:00:00.000Z'
								});
							}
						}
					}

					// Right after Page 1 of the 4th (final) pass, inject a brand-new <cursor join AND
					// expire an already-scanned Page-1 member behind the cursor!
					if (fullScanPage1Count === 4) {
						const liveNowIso = new Date().toISOString();
						tables.group_memberships.push({
							id: '00000000-0000-4000-0200-000000000001',
							group_id: groupId,
							user_id: finalPassJoinUserId,
							status: 'active',
							started_at: liveNowIso,
							ends_at: null,
							created_at: liveNowIso,
							updated_at: liveNowIso
						});
						const behindCursorRow = tables.group_memberships.find(
							(entry) =>
								entry.id === `00000000-0000-4000-5000-${(501).toString(16).padStart(12, '0')}`
						);
						if (behindCursorRow) {
							behindCursorRow.status = 'expired';
							behindCursorRow.updated_at = liveNowIso;
						}
					}
				}
			}
		});
		try {
			const continuousClient = createClient(multiPassHooksServer.origin, 'test-service-key', {
				auth: { persistSession: false, autoRefreshToken: false }
			});
			const continuousRecipients = await listGroupUpdateEmailRecipients(continuousClient, groupId, {
				statuses: ['active', 'past_due', 'cancelled']
			});
			assert.ok(
				multiPassReads >= 8,
				'expected multiple stabilization passes under continuous churn'
			);
			assert.equal(continuousRecipients.length, expectedCount);
			const continuousEmails = new Set(continuousRecipients.map((r) => r.recipient_email));
			assert.equal(continuousEmails.size, expectedCount);
			assert.equal(
				continuousEmails.has('final-pass-join@example.org'),
				true,
				'mid-final-pass <cursor join must be captured via watermark reconciliation'
			);
			assert.equal(
				continuousEmails.has('initial-0501@example.org'),
				false,
				'mid-final-pass behind-cursor exit must be excluded via watermark reconciliation'
			);
			for (let idx = 1801; idx <= 1840; idx += 1) {
				const sample = continuousRecipients.find(
					(r) => r.recipient_email === `initial-${String(idx).padStart(4, '0')}@example.org`
				);
				assert.equal(
					sample?.membership_id,
					`00000000-0000-4000-0500-${idx.toString(16).padStart(12, '0')}`
				);
			}
		} finally {
			await multiPassHooksServer.close();
		}
	} finally {
		await postgrest.close();
	}
});

test('overlapping cron runs and provider-success status-write failures never repeat a successful send', async () => {
	const groupId = '55555555-5555-4555-8555-555555555555';
	const overlapRecipientCount = 60;
	/** @type {any[]} */
	const memberships = [];
	/** @type {any[]} */
	const profiles = [];

	for (let i = 1; i <= overlapRecipientCount; i += 1) {
		const hex = i.toString(16).padStart(12, '0');
		const userId = `00000000-0000-4000-c100-${hex}`;
		memberships.push({
			id: `00000000-0000-4000-c200-${hex}`,
			group_id: groupId,
			user_id: userId,
			status: 'active',
			started_at: '2026-04-01T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-04-01T00:00:00.000Z'
		});
		profiles.push({
			user_id: userId,
			email: `overlap-${String(i).padStart(3, '0')}@example.org`,
			full_name: `Overlap Rider ${i}`
		});
	}

	/** @type {{ group_memberships: any[], profiles: any[], group_membership_emails: any[], group_membership_email_sends: any[] }} */
	const overlapTables = {
		group_memberships: memberships,
		profiles,
		group_membership_emails: [],
		group_membership_email_sends: []
	};

	const overlapServer = await startMaxRowsPostgrestServer(overlapTables);
	try {
		const serviceSupabase = createClient(overlapServer.origin, 'test-service-key', {
			auth: { persistSession: false, autoRefreshToken: false }
		});
		const group = {
			id: groupId,
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		};

		const queued = await queueGroupUpdateEmailBatch(serviceSupabase, {
			group,
			post: {
				id: '66666666-6666-4666-8666-666666666666',
				slug: 'overlap-safety-bulletin',
				title: 'Overlap Safety Bulletin',
				summary: 'Concurrent cron test.',
				body_markdown: 'Idempotent claiming prevents duplicate emails.',
				is_private: false
			},
			requestedByUserId: '00000000-0000-4000-c100-000000000001',
			origin: 'https://3fp.org',
			audienceStatuses: ['active']
		});
		assert.equal(queued.queuedCount, overlapRecipientCount);

		/** @type {Map<string, number>} */
		const overlapDeliveries = new Map();
		const slowSendEmail = async (payload) => {
			await new Promise((resolve) => setTimeout(resolve, 4));
			overlapDeliveries.set(payload.to, (overlapDeliveries.get(payload.to) ?? 0) + 1);
		};

		// Run 4 overlapping cron workers concurrently in waves until drained
		for (let wave = 0; wave < 10; wave += 1) {
			const waveResults = await Promise.all([
				processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: slowSendEmail,
					batchLimit: 20
				}),
				processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: slowSendEmail,
					batchLimit: 20
				}),
				processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: slowSendEmail,
					batchLimit: 20
				}),
				processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: slowSendEmail,
					batchLimit: 20
				})
			]);
			const waveProcessed = waveResults.reduce((sum, item) => sum + item.processed, 0);
			if (waveProcessed === 0) break;
		}

		assert.equal(overlapDeliveries.size, overlapRecipientCount);
		for (let i = 1; i <= overlapRecipientCount; i += 1) {
			const email = `overlap-${String(i).padStart(3, '0')}@example.org`;
			assert.equal(overlapDeliveries.get(email), 1, `duplicate delivery detected for ${email}`);
		}
		assert.equal(overlapTables.group_membership_emails[0].status, 'sent');
		assert.equal(overlapTables.group_membership_emails[0].sent_count, overlapRecipientCount);
		assert.equal(overlapTables.group_membership_emails[0].failed_count, 0);
	} finally {
		await overlapServer.close();
	}

	// Part 2: Provider-success / database-status-write failures + reconciliation
	// Covers:
	// - r2: status writes to BOTH group_membership_email_sends and group_membership_emails fail in Run 1 -> reconciled in-memory on Run 2 without re-send
	// - r4: status write to group_membership_email_sends fails in Run 1 (reconcile_sent saved on campaign), worker restarts (fresh journal) -> reconciled durably to 'sent' on Run 2 without re-send
	// - r6: total DB blackout after sendEmail succeeds + worker crash/restart (fresh journal) -> never re-sent before lease expiry, then fails closed after lease expiry with 0 duplicate sends
	/** @type {any[]} */
	const reconcileMemberships = [];
	/** @type {any[]} */
	const reconcileProfiles = [];
	for (let i = 1; i <= 6; i += 1) {
		const hex = i.toString(16).padStart(12, '0');
		const userId = `00000000-0000-4000-d100-${hex}`;
		reconcileMemberships.push({
			id: `00000000-0000-4000-d200-${hex}`,
			group_id: groupId,
			user_id: userId,
			status: 'active',
			started_at: '2026-05-01T00:00:00.000Z',
			ends_at: null,
			created_at: '2026-05-01T00:00:00.000Z'
		});
		reconcileProfiles.push({
			user_id: userId,
			email: `reconcile-${i}@example.org`,
			full_name: `Reconcile Rider ${i}`
		});
	}

	/** @type {{ group_memberships: any[], profiles: any[], group_membership_emails: any[], group_membership_email_sends: any[] }} */
	const reconcileTables = {
		group_memberships: reconcileMemberships,
		profiles: reconcileProfiles,
		group_membership_emails: [],
		group_membership_email_sends: []
	};

	let injectRun1WriteFailures = false;
	const reconcileServer = await startMaxRowsPostgrestServer(reconcileTables, {
		onBeforePatch: ({ table, parsedBody, matchedRows }) => {
			if (!injectRun1WriteFailures) return null;

			if (table === 'group_membership_email_sends' && parsedBody?.send_state === 'sent') {
				const targetEmail = matchedRows[0]?.recipient_email;
				if (
					targetEmail === 'reconcile-2@example.org' ||
					targetEmail === 'reconcile-3@example.org' ||
					targetEmail === 'reconcile-4@example.org' ||
					targetEmail === 'reconcile-6@example.org'
				) {
					return {
						status: 503,
						body: { message: `Simulated status write failure after send for ${targetEmail}` }
					};
				}
			}

			if (table === 'group_membership_emails' && parsedBody?.audience_filters?.reconcile_sent) {
				// Simulate total DB blackout for r2 and r6 (even campaign fallback write fails),
				// while allowing both r3 and r4's concurrent durable campaign fallback writes to succeed!
				const r3Row = reconcileTables.group_membership_email_sends.find(
					(row) => row.recipient_email === 'reconcile-3@example.org'
				);
				const r4Row = reconcileTables.group_membership_email_sends.find(
					(row) => row.recipient_email === 'reconcile-4@example.org'
				);
				const allowedDurableIds = new Set([r3Row?.id, r4Row?.id].filter(Boolean));
				const keys = Object.keys(parsedBody.audience_filters.reconcile_sent);
				const onlyAllowedDurableKeys =
					keys.length > 0 && keys.every((key) => allowedDurableIds.has(key));
				if (!onlyAllowedDurableKeys) {
					return {
						status: 503,
						body: { message: 'Simulated total DB write outage after provider success' }
					};
				}
			}
			return null;
		}
	});

	try {
		const serviceSupabase = createClient(reconcileServer.origin, 'test-service-key', {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		const queued = await queueGroupUpdateEmailBatch(serviceSupabase, {
			group: {
				id: groupId,
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group'
			},
			post: {
				id: '77777777-7777-4777-8777-777777777777',
				slug: 'status-write-failure-bulletin',
				title: 'Status Write Failure Bulletin',
				summary: 'Idempotent reconciliation test.',
				body_markdown: 'Provider-accepted sends are never repeated.',
				is_private: false
			},
			requestedByUserId: '00000000-0000-4000-d100-000000000001',
			origin: 'https://3fp.org',
			audienceStatuses: ['active']
		});
		assert.equal(queued.queuedCount, 6);

		/** @type {Map<string, number>} */
		const providerSendCounts = new Map();
		const trackSend = async (payload) => {
			providerSendCounts.set(payload.to, (providerSendCounts.get(payload.to) ?? 0) + 1);
		};

		const baseTimeMs = Date.now() + 1000;
		const worker1Journal = new Map();
		const worker2Journal = new Map();
		injectRun1WriteFailures = true;
		const [run1A, run1B] = await Promise.all([
			processQueuedGroupUpdateEmails(serviceSupabase, {
				sendEmail: trackSend,
				batchLimit: 3,
				now: baseTimeMs,
				claimLeaseMs: 15 * 60 * 1000,
				reconciliationJournal: worker1Journal
			}),
			processQueuedGroupUpdateEmails(serviceSupabase, {
				sendEmail: trackSend,
				batchLimit: 3,
				now: baseTimeMs,
				claimLeaseMs: 15 * 60 * 1000,
				reconciliationJournal: worker2Journal
			})
		]);
		injectRun1WriteFailures = false;

		assert.equal(run1A.sent + run1B.sent, 6);
		for (let i = 1; i <= 6; i += 1) {
			assert.equal(providerSendCounts.get(`reconcile-${i}@example.org`), 1);
		}
		// Campaign must remain 'sending' because r2, r3, r4, and r6 still have send_state='pending' with claim tokens
		assert.equal(reconcileTables.group_membership_emails[0].status, 'sending');
		assert.equal(reconcileTables.group_membership_emails[0].sent_count, 2);

		// Simulate r6's worker crashing (remove r6 from both journals while merging surviving journal for r2),
		// and first run a separate restarted worker (fresh empty journal) at +1 minute:
		// - BOTH r3 and r4 reconcile to 'sent' via durable audience_filters.reconcile_sent!
		// - r2 and r6 are NOT re-sent (protected by active claim tokens)!
		for (const [k, v] of worker2Journal.entries()) {
			worker1Journal.set(k, v);
		}
		const r6Row = reconcileTables.group_membership_email_sends.find(
			(row) => row.recipient_email === 'reconcile-6@example.org'
		);
		worker1Journal.delete(r6Row.id);

		const restartedWorkerRun = await processQueuedGroupUpdateEmails(serviceSupabase, {
			sendEmail: trackSend,
			batchLimit: 25,
			now: baseTimeMs + 60 * 1000,
			claimLeaseMs: 15 * 60 * 1000,
			reconciliationJournal: new Map()
		});
		assert.equal(restartedWorkerRun.sent, 0, 'restarted worker must not repeat any send');
		const r3AfterRestart = reconcileTables.group_membership_email_sends.find(
			(row) => row.recipient_email === 'reconcile-3@example.org'
		);
		const r4AfterRestart = reconcileTables.group_membership_email_sends.find(
			(row) => row.recipient_email === 'reconcile-4@example.org'
		);
		assert.equal(r3AfterRestart?.send_state, 'sent', 'r3 reconciled from durable campaign map');
		assert.equal(r4AfterRestart?.send_state, 'sent', 'r4 reconciled from durable campaign map');
		assert.equal(
			'reconcile_sent' in reconcileTables.group_membership_emails[0].audience_filters,
			false,
			'reconcile_sent pruned after durable reconciliation'
		);

		// Now worker 1 runs at +2 minutes and reconciles r2 from its in-memory journal without re-sending!
		const worker1RecoveryRun = await processQueuedGroupUpdateEmails(serviceSupabase, {
			sendEmail: trackSend,
			batchLimit: 25,
			now: baseTimeMs + 2 * 60 * 1000,
			claimLeaseMs: 15 * 60 * 1000,
			reconciliationJournal: worker1Journal
		});
		assert.equal(worker1RecoveryRun.sent, 0, 'in-memory reconciliation must not repeat any send');
		const r2AfterRecovery = reconcileTables.group_membership_email_sends.find(
			(row) => row.recipient_email === 'reconcile-2@example.org'
		);
		assert.equal(r2AfterRecovery?.send_state, 'sent');
		assert.equal(reconcileTables.group_membership_emails[0].status, 'sending');
		assert.equal(reconcileTables.group_membership_emails[0].sent_count, 5);

		// Finally, at +20 minutes (past the 15-minute claim lease), r6's unconfirmed claim from the
		// simulated total-DB-blackout + worker crash fails closed WITHOUT repeating sendEmail!
		const postExpiryRun = await processQueuedGroupUpdateEmails(serviceSupabase, {
			sendEmail: trackSend,
			batchLimit: 25,
			now: baseTimeMs + 20 * 60 * 1000,
			claimLeaseMs: 15 * 60 * 1000,
			reconciliationJournal: new Map()
		});
		assert.equal(postExpiryRun.sent, 0);
		assert.equal(postExpiryRun.failed, 1);

		for (let i = 1; i <= 6; i += 1) {
			assert.equal(
				providerSendCounts.get(`reconcile-${i}@example.org`),
				1,
				`recipient reconcile-${i} must never receive a duplicate send`
			);
		}
		const r6Final = reconcileTables.group_membership_email_sends.find(
			(row) => row.recipient_email === 'reconcile-6@example.org'
		);
		assert.equal(r6Final?.send_state, 'failed');
		assert.equal(reconcileTables.group_membership_emails[0].status, 'failed');
		assert.equal(reconcileTables.group_membership_emails[0].sent_count, 5);
		assert.equal(reconcileTables.group_membership_emails[0].failed_count, 1);
	} finally {
		await reconcileServer.close();
	}
});

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

/**
 * Resolves live local Supabase REST API credentials when `.cache/supabase-local` is running.
 */
function resolveLocalSupabaseApiStatus() {
	try {
		const raw = execFileSync(
			process.platform === 'win32' ? 'npx.cmd' : 'npx',
			['supabase', '--workdir', '.cache/supabase-local', 'status', '-o', 'json'],
			{
				cwd: repoRoot,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore']
			}
		);
		const parsed = JSON.parse(raw);
		if (parsed?.API_URL && parsed?.SERVICE_ROLE_KEY) {
			return {
				apiUrl: String(parsed.API_URL),
				serviceRoleKey: String(parsed.SERVICE_ROLE_KEY)
			};
		}
	} catch {
		// Fall through when local Supabase PostgREST container is not running.
	}
	return null;
}

test(
	'live local Supabase PostgREST (api.max_rows=1000) queues and delivers published group update to all >1,000 eligible members',
	{ skip: !databaseUrl },
	async (t) => {
		if (!databaseUrl) return;
		const parsedDbUrl = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));

		const apiStatus = resolveLocalSupabaseApiStatus();
		if (!apiStatus) {
			t.skip('Local Supabase API status unavailable');
			return;
		}

		const runSql = (sql) =>
			execFileSync('psql', [databaseUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		const pidHex = (process.pid % 0xffff).toString(16).padStart(4, '0');
		const groupId = `99999999-${pidHex}-4999-8999-999999999901`;
		const postId = `99999999-${pidHex}-4999-8999-999999999902`;
		const ownerId = `99999999-${pidHex}-4999-8999-000000000000`;
		const groupSlug = `pagination-regression-${process.pid}`;
		const emailDomain = `aud-${process.pid}.example.org`;
		const eligibleCount = 1045;
		const expiredCount = 15;
		const totalSeededUsers = eligibleCount + expiredCount;

		const serviceSupabase = createClient(apiStatus.apiUrl, apiStatus.serviceRoleKey, {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		try {
			runSql(`
				insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
				values (
					'${ownerId}'::uuid,
					'owner@${emailDomain}',
					'authenticated',
					'authenticated',
					'{}'::jsonb,
					'{}'::jsonb,
					timezone('utc', now()),
					timezone('utc', now())
				)
				on conflict (id) do nothing;

				insert into public.profiles (user_id, email, full_name)
				values ('${ownerId}'::uuid, 'owner@${emailDomain}', 'Organizer Owner')
				on conflict (user_id) do update
				set email = excluded.email, full_name = excluded.full_name;

				insert into public.groups (id, slug, name, state_region, country, is_published)
				values ('${groupId}'::uuid, '${groupSlug}', 'Large Audience Cycling Club', 'AZ', 'US', true);

				insert into public.group_news_posts (
					id, group_id, slug, title, summary, body_markdown, is_private, published_at, created_by_user_id, updated_by_user_id
				)
				values (
					'${postId}'::uuid,
					'${groupId}'::uuid,
					'thousand-member-bulletin',
					'Thousand Member Bulletin',
					'Important route notice for all club members.',
					'Roadwork starts Monday on Mill Ave.',
					false,
					timezone('utc', now()),
					'${ownerId}'::uuid,
					'${ownerId}'::uuid
				);

				insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
				select
					('99999999-${pidHex}-4999-8100-' || lpad(to_hex(i), 12, '0'))::uuid,
					'rider-' || lpad(i::text, 4, '0') || '@${emailDomain}',
					'authenticated',
					'authenticated',
					'{}'::jsonb,
					'{}'::jsonb,
					timezone('utc', now()),
					timezone('utc', now())
				from generate_series(1, ${totalSeededUsers}) as g(i);

				insert into public.profiles (user_id, email, full_name)
				select
					('99999999-${pidHex}-4999-8100-' || lpad(to_hex(i), 12, '0'))::uuid,
					'rider-' || lpad(i::text, 4, '0') || '@${emailDomain}',
					'Rider ' || i::text
				from generate_series(1, ${totalSeededUsers}) as g(i)
				on conflict (user_id) do update
				set email = excluded.email, full_name = excluded.full_name;

				insert into public.group_memberships (id, group_id, user_id, status, started_at, ends_at, created_at)
				select
					('99999999-${pidHex}-4999-8200-' || lpad(to_hex(i), 12, '0'))::uuid,
					'${groupId}'::uuid,
					('99999999-${pidHex}-4999-8100-' || lpad(to_hex(i), 12, '0'))::uuid,
					case
						when i <= 850 then 'active'
						when i <= 975 then 'past_due'
						else 'cancelled'
					end,
					timezone('utc', now()) - interval '10 days',
					case
						when i <= ${eligibleCount} then null
						else timezone('utc', now()) - interval '1 day'
					end,
					timezone('utc', now()) - interval '10 days'
				from generate_series(1, ${totalSeededUsers}) as g(i);
			`);

			// Confirm live PostgREST enforces api.max_rows=1000 on unpaginated reads
			const { data: cappedRows, error: cappedErr } = await serviceSupabase
				.from('group_memberships')
				.select('id')
				.eq('group_id', groupId);
			assert.equal(cappedErr, null);
			assert.equal(cappedRows?.length, 1000);

			const audienceStatuses = ['active', 'past_due', 'cancelled'];
			const recipientCount = await countGroupUpdateEmailRecipients(serviceSupabase, groupId, {
				statuses: audienceStatuses
			});
			assert.equal(recipientCount, eligibleCount);

			const queued = await queueGroupUpdateEmailBatch(serviceSupabase, {
				group: {
					id: groupId,
					slug: groupSlug,
					name: 'Large Audience Cycling Club'
				},
				post: {
					id: postId,
					slug: 'thousand-member-bulletin',
					title: 'Thousand Member Bulletin',
					summary: 'Important route notice for all club members.',
					body_markdown: 'Roadwork starts Monday on Mill Ave.',
					is_private: false
				},
				requestedByUserId: ownerId,
				origin: 'https://3fp.org',
				audienceStatuses
			});
			assert.equal(queued.queuedCount, eligibleCount);
			assert.ok(queued.emailId);

			/** @type {Map<string, number>} */
			const deliveredCounts = new Map();
			let safetyTicks = 0;
			while (safetyTicks < 60) {
				safetyTicks += 1;
				const [workerA, workerB, workerC] = await Promise.all([
					processQueuedGroupUpdateEmails(serviceSupabase, {
						sendEmail: async (payload) => {
							deliveredCounts.set(payload.to, (deliveredCounts.get(payload.to) ?? 0) + 1);
						},
						batchLimit: 150
					}),
					processQueuedGroupUpdateEmails(serviceSupabase, {
						sendEmail: async (payload) => {
							deliveredCounts.set(payload.to, (deliveredCounts.get(payload.to) ?? 0) + 1);
						},
						batchLimit: 150
					}),
					processQueuedGroupUpdateEmails(serviceSupabase, {
						sendEmail: async (payload) => {
							deliveredCounts.set(payload.to, (deliveredCounts.get(payload.to) ?? 0) + 1);
						},
						batchLimit: 150
					})
				]);
				if (workerA.processed + workerB.processed + workerC.processed === 0) break;
			}

			assert.equal(deliveredCounts.size, eligibleCount);
			for (const [email, count] of deliveredCounts.entries()) {
				assert.equal(count, 1, `expected exactly 1 live Postgres delivery for ${email}`);
			}
			assert.equal(deliveredCounts.get(`rider-0001@${emailDomain}`), 1);
			assert.equal(deliveredCounts.get(`rider-1000@${emailDomain}`), 1);
			assert.equal(deliveredCounts.get(`rider-1045@${emailDomain}`), 1);
			assert.equal(deliveredCounts.has(`rider-1046@${emailDomain}`), false);

			const { data: finalCampaign, error: campaignErr } = await serviceSupabase
				.from('group_membership_emails')
				.select('status,sent_count,failed_count')
				.eq('id', queued.emailId)
				.single();
			assert.equal(campaignErr, null);
			assert.equal(finalCampaign?.status, 'sent');
			assert.equal(finalCampaign?.sent_count, eligibleCount);
			assert.equal(finalCampaign?.failed_count, 0);
		} finally {
			runSql(`
				delete from public.groups where id = '${groupId}'::uuid;
				delete from auth.users
				where id = '${ownerId}'::uuid
					or id::text like '99999999-${pidHex}-4999-8100-%';
			`);
		}
	}
);
