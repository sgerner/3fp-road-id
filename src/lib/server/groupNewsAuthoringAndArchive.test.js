import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import {
	buildGroupNewsPreviewText,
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
				let selectedStatuses = [];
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
					order() {
						return this;
					},
					range(from, to) {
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
						const filtered = allMemberships.filter((row) => selectedStatuses.includes(row.status));
						return Promise.resolve({
							data: filtered.slice(from, to + 1),
							error: null
						});
					}
				};
			}
			if (table === 'profiles') {
				let selectedUserIds = [];
				return {
					select() {
						return this;
					},
					in(_col, userIds) {
						selectedUserIds = userIds;
						return this;
					},
					order() {
						return this;
					},
					range(from, to) {
						const allProfiles = [
							{ user_id: 'u_active', email: 'active@example.org', full_name: 'Active Member' },
							{ user_id: 'u_past_due', email: 'pastdue@example.org', full_name: 'Past Due Member' },
							{
								user_id: 'u_cancelled',
								email: 'cancelled@example.org',
								full_name: 'Cancelled Member'
							}
						];
						const filtered = allProfiles.filter((row) => selectedUserIds.includes(row.user_id));
						return Promise.resolve({
							data: filtered.slice(from, to + 1),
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
	const archiveHelperSource = readRepoFile('src/lib/server/groupNewsArchive.js');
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
	assert.match(archiveServerSource, /loadGroupNewsArchive/);
	assert.match(archiveHelperSource, /listPublicGroupNewsSummaries/);
	assert.match(archiveHelperSource, /listPublishedGroupNewsSummaries/);
	assert.match(archiveHelperSource, /getPublicGroupNewsPostBySlug/);
	assert.doesNotMatch(archiveServerSource, /listPublicGroupNewsPosts/);
	assert.doesNotMatch(archiveServerSource, /listPublishedGroupNewsPosts/);
	assert.match(archivePageSource, /method="GET"/);
	assert.match(archivePageSource, /name="q"/);
	assert.match(archivePageSource, /aria-label="Updates archive pages"/);
	assert.match(archivePageSource, /\{#if detail\}[\s\S]*?\{@html detail\.bodyHtml\}/);
	assert.doesNotMatch(archivePageSource, /\brounded-/);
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
 */
function startMaxRowsPostgrestServer(tables) {
	const MAX_ROWS = 1000;
	const MAX_URI_BYTES = 8192;
	/** @type {{ method: string, path: string, offset: number, limit: number, returned: number }[]} */
	const requestLog = [];
	let sendSeq = 1;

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
				} else if (value.startsWith('lte.')) {
					const upper = value.slice(4);
					filtered = filtered.filter(
						(row) => row[key] !== null && String(row[key]) <= String(upper)
					);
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
			const sliced = filtered.slice(offset, offset + effectiveLimit);
			requestLog.push({
				method: 'GET',
				path: table,
				offset,
				limit: effectiveLimit,
				returned: sliced.length
			});
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify(sliced));
			return;
		}

		if (req.method === 'POST') {
			const rows = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
			if (table === 'group_membership_email_sends' && rows.length > MAX_ROWS) {
				res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ message: `Batch size ${rows.length} exceeds ${MAX_ROWS}` }));
				return;
			}
			const inserted = rows.map((row, idx) => {
				const record = {
					id:
						row.id ??
						(table === 'group_membership_emails'
							? `00000000-0000-4000-8888-${String(tables[table].length + idx + 1).padStart(12, '0')}`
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
				limit: rows.length,
				returned: inserted.length
			});
			const accept = req.headers.accept || '';
			const payload = accept.includes('application/vnd.pgrst.object+json') ? inserted[0] : inserted;
			res.writeHead(201, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify(payload));
			return;
		}

		if (req.method === 'PATCH') {
			const source = tables[table];
			const matched = new Set(applyFilters(source));
			const updated = [];
			for (const row of source) {
				if (matched.has(row)) {
					Object.assign(row, parsedBody);
					updated.push(row);
				}
			}
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify(updated));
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

		// Confirm both group_memberships and profiles reads were paginated/batched
		const membershipReads = postgrest.requestLog.filter(
			(entry) => entry.method === 'GET' && entry.path === 'group_memberships' && entry.offset > 0
		);
		assert.ok(membershipReads.length >= 1, 'expected second page read on group_memberships');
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

			/** @type {Set<string>} */
			const deliveredRecipients = new Set();
			let safetyTicks = 0;
			while (safetyTicks < 60) {
				safetyTicks += 1;
				const batchSummary = await processQueuedGroupUpdateEmails(serviceSupabase, {
					sendEmail: async (payload) => {
						deliveredRecipients.add(payload.to);
					},
					batchLimit: 250
				});
				if (batchSummary.processed === 0) break;
			}

			assert.equal(deliveredRecipients.size, eligibleCount);
			assert.equal(deliveredRecipients.has(`rider-0001@${emailDomain}`), true);
			assert.equal(deliveredRecipients.has(`rider-1000@${emailDomain}`), true);
			assert.equal(deliveredRecipients.has(`rider-1045@${emailDomain}`), true);
			assert.equal(deliveredRecipients.has(`rider-1046@${emailDomain}`), false);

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
