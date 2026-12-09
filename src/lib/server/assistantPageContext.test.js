import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';
import {
	capCurrentPageContextText,
	MAX_CURRENT_PAGE_CONTEXT_CHARS,
	normalizeSafeAssistantPathname,
	normalizeSelectedOccurrenceId,
	resolveAssistantPageContext
} from './assistantPageContext.js';
import { persistLearnedAssistantContext, runAssistantTurn } from './assistantCore.js';
import { SAFETY_REPORT_FALLBACK_ID, shouldSkipArticleFeedbackInsert } from './learnCatalog.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/**
 * @param {Record<string, any[]>} fixtures
 */
function createTableSupabase(fixtures = {}) {
	/** @type {Array<{ table: string, selectCols: string }>} */
	const selectLog = [];
	/** @type {Record<string, any[]>} */
	const writes = { profileUpdates: [], profileUpserts: [], feedbackInserts: [] };

	return {
		selectLog,
		writes,
		from(table) {
			const rows = fixtures[table] || [];
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {string | undefined} */
			let occStatus = undefined;
			/** @type {string | null} */
			let occMinStart = null;
			/** @type {number | null} */
			let occLimit = null;
			let maxRows = rows.length || 50;

			const evaluateRows = () => {
				const withDefaults = rows.map((r) =>
					table === 'activity_events' ? { timezone: 'America/Phoenix', ...r } : { ...r }
				);
				let matched = withDefaults.filter((r) => filters.every((fn) => fn(r)));
				if (occStatus !== undefined || occMinStart !== null) {
					const minEpoch = occMinStart ? Date.parse(occMinStart) : Number.NEGATIVE_INFINITY;
					matched = matched
						.map((row) => {
							let occs = Array.isArray(row.upcoming_occurrences)
								? [...row.upcoming_occurrences]
								: row.upcoming_occurrences === undefined && row.next_occurrence_start
									? [
											{
												starts_at: row.next_occurrence_start,
												ends_at: row.next_occurrence_end ?? null,
												status: 'scheduled'
											}
										]
									: [];
							if (occStatus !== undefined) {
								occs = occs.filter((occ) => occ?.status === occStatus);
							}
							if (occMinStart !== null) {
								occs = occs.filter((occ) => Date.parse(occ?.starts_at) >= minEpoch);
							}
							occs.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
							if (typeof occLimit === 'number') {
								occs = occs.slice(0, occLimit);
							}
							return occs.length > 0 ? { ...row, upcoming_occurrences: occs } : null;
						})
						.filter((row) => row !== null);
				}
				return matched;
			};

			const builder = {
				select(cols = '*') {
					selectLog.push({ table, selectCols: String(cols) });
					return builder;
				},
				eq(col, val) {
					if (col === 'upcoming_occurrences.status') {
						occStatus = String(val);
						return builder;
					}
					filters.push((row) => row?.[col] === val);
					return builder;
				},
				neq(col, val) {
					filters.push((row) => row?.[col] !== val);
					return builder;
				},
				in(col, vals) {
					const allowed = new Set((vals || []).map((v) => String(v)));
					filters.push((row) => allowed.has(String(row?.[col] ?? '')));
					return builder;
				},
				gte(col, val) {
					if (col === 'upcoming_occurrences.starts_at') {
						occMinStart = String(val);
						return builder;
					}
					filters.push((row) => String(row?.[col] ?? '') >= String(val));
					return builder;
				},
				or(clauseString) {
					const parts = String(clauseString || '')
						.split(',')
						.map((c) => c.trim())
						.filter(Boolean);
					filters.push((row) =>
						parts.some((part) => {
							const ilike = part.match(/^([a-z0-9_]+)\.ilike\.(.+)$/i);
							if (ilike) {
								const needle = ilike[2].replace(/^%+|%+$/g, '').toLowerCase();
								return String(row?.[ilike[1]] ?? '')
									.toLowerCase()
									.includes(needle);
							}
							const inMatch = part.match(/^([a-z0-9_]+)\.in\.\(([^)]*)\)$/i);
							if (inMatch) {
								const allowed = inMatch[2].split(',').map((s) => s.trim());
								return allowed.includes(String(row?.[inMatch[1]] ?? ''));
							}
							const eqMatch = part.match(/^([a-z0-9_]+)\.eq\.(.+)$/i);
							if (eqMatch) {
								return String(row?.[eqMatch[1]] ?? '') === eqMatch[2];
							}
							return false;
						})
					);
					return builder;
				},
				order() {
					return builder;
				},
				limit(n, /** @type {{ referencedTable?: string }} */ { referencedTable } = {}) {
					if (referencedTable === 'upcoming_occurrences') {
						occLimit = Number(n) || null;
						return builder;
					}
					maxRows = Number(n) || maxRows;
					return builder;
				},
				maybeSingle() {
					const matched = evaluateRows();
					return Promise.resolve({ data: matched[0] ?? null, error: null });
				},
				single() {
					const matched = evaluateRows();
					return Promise.resolve(
						matched[0]
							? { data: matched[0], error: null }
							: { data: null, error: { message: 'Not found' } }
					);
				},
				insert(payload) {
					if (table === 'learn_article_feedback_events') {
						writes.feedbackInserts.push(payload);
					}
					return Promise.resolve({ data: payload, error: null });
				},
				update(payload) {
					return {
						eq() {
							return {
								eq() {
									if (table === 'profiles') writes.profileUpdates.push(payload);
									return Promise.resolve({ data: payload, error: null });
								}
							};
						}
					};
				},
				upsert(payload) {
					if (table === 'profiles') writes.profileUpserts.push(payload);
					return Promise.resolve({ data: payload, error: null });
				},
				then(resolve, reject) {
					try {
						const matched = evaluateRows().slice(0, maxRows);
						return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
					} catch (err) {
						return Promise.reject(err).then(resolve, reject);
					}
				}
			};
			return builder;
		}
	};
}

test('normalizeSafeAssistantPathname validates with isSafeInternalPath and rejects unsafe or traversal paths', () => {
	assert.equal(
		normalizeSafeAssistantPathname('/groups/tempe-bicycle-action-group?tab=about#rides'),
		'/groups/tempe-bicycle-action-group'
	);
	assert.equal(
		normalizeSafeAssistantPathname('/learn/safer-cycling-better-messages/'),
		'/learn/safer-cycling-better-messages'
	);
	assert.equal(normalizeSafeAssistantPathname('//evil.example/groups/tbag'), '');
	assert.equal(normalizeSafeAssistantPathname('https://evil.example/groups/tbag'), '');
	assert.equal(normalizeSafeAssistantPathname('/groups/../admin'), '');
	assert.equal(normalizeSafeAssistantPathname('/groups/%2e%2e/admin'), '');
	assert.equal(normalizeSafeAssistantPathname('/groups\\tempe'), '');
	assert.equal(normalizeSafeAssistantPathname('javascript:alert(1)'), '');
});

test('discover turns ground /groups/[slug], /ride/[slug], /volunteer/[slug], /learn/[slug], and /learn/safer-cycling-better-messages while blocking drafts and capping context <= 2400 chars', async () => {
	const longDescription = 'Advocating for safer streets and bike lanes across Tempe. '.repeat(120);
	const supabase = createTableSupabase({
		groups: [
			{
				id: 'g-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				tagline: 'Safer biking and community rides in Tempe, AZ.',
				description: longDescription,
				city: 'Tempe',
				state_region: 'AZ',
				service_area_description: 'Tempe and East Valley',
				activity_frequency: 'Monthly social rides and advocacy meetings',
				typical_activity_day_time: 'Second Tuesday at 6:30 PM',
				how_to_join_instructions: 'Show up to any monthly ride or join online.',
				website_url: 'https://biketempe.org',
				is_published: true
			},
			{
				id: 'g-draft',
				slug: 'secret-unpublished-club',
				name: 'Secret Draft Club',
				tagline: 'Unpublished internal draft',
				city: 'Phoenix',
				state_region: 'AZ',
				is_published: false
			}
		],
		activity_events: [
			{
				id: 'r-loop',
				slug: 'tempe-town-lake-social-roll',
				title: 'Tempe Town Lake Social Roll',
				summary: 'Casual 12-mile no-drop evening loop.',
				description: 'Bring front and rear lights.',
				starts_at: '2026-12-05T01:30:00.000Z',
				next_occurrence_start: '2026-12-05T01:30:00.000Z',
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				host_group_id: 'g-tbag',
				activity_type: 'ride',
				status: 'published',
				contact_email: 'private-ride-host@example.org',
				contact_phone: '555-0199'
			},
			{
				id: 'r-draft',
				slug: 'draft-secret-ride',
				title: 'Draft Secret Ride',
				summary: 'Private draft ride',
				activity_type: 'ride',
				status: 'draft'
			}
		],
		ride_details: [
			{
				activity_event_id: 'r-loop',
				estimated_distance_miles: 12,
				estimated_duration_minutes: 75,
				is_no_drop: true,
				pace_notes: '10-12 mph conversational pace',
				surface_types: ['paved']
			}
		],
		volunteer_events: [
			{
				id: 'v-valet',
				slug: 'tempe-arts-bike-valet',
				title: 'Tempe Arts Bike Valet',
				summary: 'Park bikes safely for festival visitors.',
				description: 'Two-hour shifts checking in bicycles.',
				event_start: '2026-12-10T17:00:00.000Z',
				timezone: 'America/Phoenix',
				location_name: 'Mill Avenue & 5th St',
				location_address: 'Tempe, AZ',
				max_volunteers: 18,
				host_group_id: 'g-tbag',
				status: 'published',
				contact_email: 'private-valet-organizer@example.org'
			},
			{
				id: 'v-draft',
				slug: 'unpublished-volunteer-shift',
				title: 'Unpublished Shift',
				status: 'draft'
			}
		],
		volunteer_opportunities: [
			{
				id: 'opp-1',
				event_id: 'v-valet',
				title: 'Check-In Greeter',
				description: 'Tag incoming bikes and hand claim tickets to riders.'
			}
		],
		learn_articles: [
			{
				id: 'art-crash',
				slug: 'crash-response',
				title: 'Crash Response',
				summary: 'Immediate steps to stay safe after a bike crash.',
				reader_summary: 'Move out of traffic, check injuries, and document details.',
				key_takeaways: ['Call 911 if injured', 'Record driver plate and insurance'],
				category_name: 'Education',
				content_type: 'safety',
				body_markdown: '## 1. Stay Safe\nMove out of active lanes.',
				is_published: true,
				created_by_user_id: 'author-1'
			},
			{
				id: 'art-draft',
				slug: 'private-draft-guide',
				title: 'Private Unpublished Draft Guide',
				summary: 'Confidential draft notes',
				body_markdown: 'Top secret draft content.',
				is_published: false,
				created_by_user_id: 'author-1'
			}
		]
	});

	// 1. Bounded <= 2,400 chars check on /groups/tempe-bicycle-action-group
	const groupCtx = await resolveAssistantPageContext({
		pathname: '/groups/tempe-bicycle-action-group',
		supabase,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.ok(groupCtx);
	assert.ok(
		groupCtx.text.length <= MAX_CURRENT_PAGE_CONTEXT_CHARS,
		`Expected <= 2400 chars, got ${groupCtx.text.length}`
	);
	assert.equal(capCurrentPageContextText('X'.repeat(5000)).length <= 2400, true);

	// Model turn receives <current_page_context> and never persists page location to user profile
	/** @type {string} */
	let capturedPrompt = '';
	const user = { id: 'viewer-user-1' };
	const groupTurn = await runAssistantTurn({
		supabase,
		pathname: '/groups/tempe-bicycle-action-group',
		user,
		messages: [{ role: 'user', content: 'When does this group usually meet and how do I join?' }],
		now: new Date('2026-12-01T00:00:00.000Z'),
		aiModelOverride: {
			model: { provider: 'openai', model: 'gpt-6-luna' },
			client: {
				async generateContent({ contents }) {
					capturedPrompt = JSON.stringify(contents);
					return {
						text: JSON.stringify({
							reply:
								'**Tempe Bicycle Action Group** meets on the **Second Tuesday at 6:30 PM** for monthly rides and advocacy meetings. Show up to any ride or visit `/groups/tempe-bicycle-action-group` to join.',
							follow_up_question: 'Want to see upcoming Tempe rides?',
							// Simulate model attempting to echo page location into learned_context
							learned_context: {
								location: 'Tempe, AZ',
								interests: ['advocacy'],
								recommendation_focus: ['groups']
							}
						}),
						toolCalls: []
					};
				}
			}
		}
	});
	assert.match(capturedPrompt, /<current_page_context>/);
	assert.match(capturedPrompt, /Tempe Bicycle Action Group/);
	assert.match(capturedPrompt, /Second Tuesday at 6:30 PM/);
	assert.equal(groupTurn.learnedContext?.location ?? null, null);
	assert.equal(groupTurn.chatGroundedLocation, null);

	await persistLearnedAssistantContext({
		supabase,
		user,
		profile: { id: 'prof-1', user_id: user.id, metadata: {} },
		recommendationContext: { location: '', interests: [], recommendation_focus: [] },
		assistantMemory: { learned_location: '', learned_interests: [], recent_topics: [] },
		learnedContext: groupTurn.learnedContext,
		chatStatedLocation: groupTurn.chatGroundedLocation,
		latestUserMessage: 'When does this group usually meet and how do I join?',
		navigationTarget: groupTurn.navigationTarget,
		historyContext: groupTurn.historyContext
	});
	assert.equal(supabase.writes.profileUpdates[0]?.metadata?.recommendation_context?.location, null);

	// 2. Deterministic fallback turns ground /ride/[slug] and /volunteer/[slug] without private contact leaks
	const rideFallback = await runAssistantTurn({
		supabase,
		pathname: '/ride/tempe-town-lake-social-roll',
		messages: [{ role: 'user', content: 'Tell me about this ride.' }],
		aiModelOverride: null,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.match(rideFallback.reply, /Casual 12-mile no-drop evening loop|Tempe Beach Park/);
	assert.doesNotMatch(rideFallback.reply, /private-ride-host@example\.org|555-0199/);
	assert.equal(rideFallback.navigationTarget?.url, '/ride/tempe-town-lake-social-roll');

	const volunteerFallback = await runAssistantTurn({
		supabase,
		pathname: '/volunteer/tempe-arts-bike-valet',
		messages: [{ role: 'user', content: 'What is this volunteer event?' }],
		aiModelOverride: null,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.match(volunteerFallback.reply, /Park bikes safely|Mill Avenue/);
	assert.doesNotMatch(volunteerFallback.reply, /private-valet-organizer@example\.org/);

	// 3. /learn/[slug], /learn/safer-cycling-better-messages, and /learn/safe-passing-laws on Discover tab
	const reportDiscover = await runAssistantTurn({
		supabase,
		pathname: '/learn/safer-cycling-better-messages',
		messages: [{ role: 'user', content: 'What is this report about?' }],
		aiModelOverride: null
	});
	assert.equal(reportDiscover.context.pageGrounded, true);
	assert.equal(reportDiscover.navigationTarget?.url, '/learn/safer-cycling-better-messages');

	const lawsCtx = await resolveAssistantPageContext({
		pathname: '/learn/safe-passing-laws',
		supabase
	});
	assert.ok(lawsCtx);
	assert.equal(lawsCtx.url, '/learn/safe-passing-laws');
	assert.equal(lawsCtx.title, 'State Safe-Passing Laws');
	assert.match(lawsCtx.text, /Learn Safe-Passing Laws Directory \(\/learn\/safe-passing-laws\)/);
	assert.doesNotMatch(lawsCtx.text, /Safer Cycling, Better Messages/);

	const lawsDiscover = await runAssistantTurn({
		supabase,
		pathname: '/learn/safe-passing-laws',
		messages: [{ role: 'user', content: 'What is on this page?' }],
		aiModelOverride: null
	});
	assert.equal(lawsDiscover.context.pageGrounded, true);
	assert.equal(lawsDiscover.navigationTarget?.url, '/learn/safe-passing-laws');
	assert.match(lawsDiscover.reply, /safe-passing laws across all 50 US states/i);

	const learnDiscover = await runAssistantTurn({
		supabase,
		pathname: '/learn/crash-response',
		messages: [{ role: 'user', content: 'Summarize this guide.' }],
		aiModelOverride: null
	});
	assert.equal(learnDiscover.context.pageGrounded, true);
	assert.match(learnDiscover.reply, /Immediate steps to stay safe|Call 911/);

	// 4. Unpublished drafts are NEVER exposed via pathname grounding
	for (const draftPath of [
		'/groups/secret-unpublished-club',
		'/ride/draft-secret-ride',
		'/volunteer/unpublished-volunteer-shift',
		'/learn/private-draft-guide'
	]) {
		const unauthCtx = await resolveAssistantPageContext({
			pathname: draftPath,
			supabase,
			user: { id: 'random-visitor' }
		});
		assert.equal(unauthCtx, null, `Expected null context for unpublished ${draftPath}`);
	}
	// Author of a Learn draft IS authorized by canAccessLearnAiArticle
	const authorDraftCtx = await resolveAssistantPageContext({
		pathname: '/learn/private-draft-guide',
		supabase,
		user: { id: 'author-1' }
	});
	assert.ok(authorDraftCtx);
});

test('/roadid/[code] grounds claimed status and Crash Response checklist while never reading or sending PII to AI models', async () => {
	const serviceSupabase = createTableSupabase({
		qr_codes: [{ code: 'AB23CD45', profile_id: 'rider-owner-uuid' }],
		road_id_profiles: [
			{
				user_id: 'rider-owner-uuid',
				full_name: 'Jane Secret Rider',
				phone: '602-555-0144',
				blood_type: 'O-',
				allergies: 'Penicillin',
				medication: 'Albuterol'
			}
		],
		emergency_contacts: [
			{
				id: 1,
				profile_id: 'rider-owner-uuid',
				contact_name: 'Sam Secret Contact',
				contact_phone: '602-555-0188',
				contact_relationship: 'Spouse'
			}
		]
	});

	const publicSupabase = createTableSupabase({
		learn_articles: [],
		learn_article_chunks: []
	});

	/** @type {string} */
	let capturedModelInput = '';
	const turn = await runAssistantTurn({
		supabase: publicSupabase,
		serviceSupabase,
		pathname: '/roadid/AB23CD45',
		messages: [
			{ role: 'user', content: 'Is this bracelet claimed and what should I do at a crash?' }
		],
		aiModelOverride: {
			model: { provider: 'openai', model: 'gpt-6-luna' },
			client: {
				async generateContent({ contents }) {
					capturedModelInput = JSON.stringify(contents);
					return {
						text: JSON.stringify({
							reply:
								'This bracelet is **claimed**. Read emergency details directly on the page card, call **911** if anyone is hurt, move out of traffic, exchange driver info, and document the scene.',
							follow_up_question: null,
							learned_context: null
						}),
						toolCalls: []
					};
				}
			}
		}
	});

	// Verify only qr_codes(code,profile_id) was queried—never road_id_profiles or emergency_contacts
	assert.deepEqual(serviceSupabase.selectLog, [
		{ table: 'qr_codes', selectCols: 'code,profile_id' }
	]);
	assert.match(capturedModelInput, /Claimed bracelet/);
	assert.match(capturedModelInput, /Check for Injuries/);
	for (const pii of [
		'Jane Secret Rider',
		'602-555-0144',
		'Penicillin',
		'Albuterol',
		'Sam Secret Contact',
		'602-555-0188',
		'O-'
	]) {
		assert.equal(
			capturedModelInput.includes(pii),
			false,
			`Expected PII "${pii}" never to appear in AI prompt`
		);
		assert.equal(turn.reply.includes(pii), false, `Expected PII "${pii}" never to appear in reply`);
	}

	// Digital qr- Ride Tag codes resolve case-insensitively when claimed, while unlinked qr- codes
	// report as unregistered rather than an unclaimed physical bracelet (matching lookupRoadIdCode).
	const digitalDb = createTableSupabase({
		qr_codes: [
			{ code: 'qr-23456789abcdefgh', profile_id: 'rider-owner-uuid' },
			{ code: 'qr-9999888877776666', profile_id: null }
		]
	});
	const claimedDigitalCtx = await resolveAssistantPageContext({
		pathname: '/roadid/QR-23456789ABCDEFGH',
		serviceSupabase: digitalDb
	});
	assert.equal(claimedDigitalCtx?.claimed, true);
	assert.equal(claimedDigitalCtx?.codeFound, true);

	const unlinkedDigitalCtx = await resolveAssistantPageContext({
		pathname: '/roadid/qr-9999888877776666',
		serviceSupabase: digitalDb
	});
	assert.equal(unlinkedDigitalCtx?.claimed, false);
	assert.equal(unlinkedDigitalCtx?.codeFound, false);
});

test('statewide backfills distinguish exact city, service-area, and statewide labels ("Active in Wisconsin.", "Upcoming ride in Arizona.")', async () => {
	const supabase = createTableSupabase({
		groups: [
			{
				id: 'wi-madison',
				slug: 'madison-bikes',
				name: 'Madison Bikes',
				city: 'Madison',
				state_region: 'WI',
				service_area_description: 'Greater Dane County',
				is_published: true
			},
			{
				id: 'wi-dane-service',
				slug: 'dane-trail-stewards',
				name: 'Dane Trail Stewards',
				city: 'Middleton',
				state_region: 'WI',
				service_area_description: 'Middleton and Madison metro',
				is_published: true
			},
			{
				id: 'wi-green-bay',
				slug: 'bay-shore-bicycle-club',
				name: 'Bay Shore Bicycle Club',
				city: 'Green Bay',
				state_region: 'WI',
				service_area_description: 'Brown County',
				is_published: true
			},
			{
				id: 'az-phx-club',
				slug: 'phoenix-spokes-people',
				name: 'Phoenix Spokes People',
				city: 'Phoenix',
				state_region: 'AZ',
				service_area_description: 'Central Phoenix',
				is_published: true
			}
		],
		activity_events: [
			{
				id: 'az-flg-ride',
				slug: 'flagstaff-pine-loop',
				title: 'Flagstaff Pine Loop',
				start_location_name: 'Wheeler Park',
				start_location_address: 'Flagstaff, AZ',
				next_occurrence_start: '2026-12-10T16:00:00.000Z',
				upcoming_occurrences: [
					{
						starts_at: '2026-12-10T16:00:00.000Z',
						ends_at: '2026-12-10T18:00:00.000Z',
						status: 'scheduled'
					}
				],
				activity_type: 'ride',
				status: 'published',
				host_group_id: null
			},
			{
				id: 'az-phx-ride',
				slug: 'downtown-phoenix-cruise',
				title: 'Downtown Phoenix Cruise',
				start_location_name: 'Civic Space Park',
				start_location_address: '424 N Central Ave, Phoenix, AZ',
				next_occurrence_start: '2026-12-11T02:00:00.000Z',
				upcoming_occurrences: [
					{
						starts_at: '2026-12-11T02:00:00.000Z',
						ends_at: '2026-12-11T04:00:00.000Z',
						status: 'scheduled'
					}
				],
				activity_type: 'ride',
				status: 'published',
				host_group_id: 'az-phx-club'
			}
		],
		volunteer_events: [
			{
				id: 'wi-mke-vol',
				slug: 'milwaukee-trail-cleanup',
				title: 'Milwaukee Trail Cleanup',
				location_name: 'Hank Aaron State Trail',
				location_address: 'Milwaukee, WI',
				event_start: '2026-12-12T15:00:00.000Z',
				status: 'published',
				host_group_id: 'wi-green-bay'
			}
		]
	});

	/**
	 * @param {string} toolName
	 * @param {Record<string, any>} args
	 * @param {Date} [now]
	 */
	const runToolSearch = async (toolName, args, now = new Date('2026-12-01T00:00:00.000Z')) => {
		const turn = await runAssistantTurn({
			supabase,
			messages: [{ role: 'user', content: 'Find listings' }],
			now,
			aiModelOverride: {
				model: { provider: 'openai', model: 'gpt-6-luna' },
				client: {
					async generateContent({ config }) {
						if (config?.tools) {
							return {
								text: '',
								toolCalls: [
									{
										id: 'call_1',
										callId: 'call_1',
										name: toolName,
										args
									}
								]
							};
						}
						return {
							text: JSON.stringify({
								reply: 'Here are matching results.',
								follow_up_question: null,
								learned_context: null
							}),
							toolCalls: []
						};
					}
				}
			}
		});
		return turn.recommendations;
	};

	const groups = await runToolSearch('search_groups', {
		city: 'Madison',
		state: 'WI',
		limit: 6
	});
	const bySlug = new Map(groups.map((g) => [g.url, g]));
	assert.equal(bySlug.get('/groups/madison-bikes')?.reason, 'Based in Madison, WI.');
	assert.equal(bySlug.get('/groups/dane-trail-stewards')?.reason, 'Active near Madison, WI.');
	assert.equal(bySlug.get('/groups/bay-shore-bicycle-club')?.reason, 'Active in Wisconsin.');

	const rides = await runToolSearch('search_rides', {
		city: 'Flagstaff',
		state: 'AZ',
		limit: 6
	});
	const rideByUrl = new Map(rides.map((r) => [r.url, r]));
	assert.equal(rideByUrl.get('/ride/flagstaff-pine-loop')?.reason, 'Starts in Flagstaff, AZ.');
	assert.equal(rideByUrl.get('/ride/downtown-phoenix-cruise')?.reason, 'Upcoming ride in Arizona.');

	const volunteers = await runToolSearch('search_volunteer_events', {
		city: 'Madison',
		state: 'WI',
		limit: 6
	});
	assert.equal(volunteers[0]?.reason, 'Volunteer event in Wisconsin.');
});

test('Round 2 timeout after Round 1 search_guides preserves navigationTarget.url === "/learn", close-pass routes to learn, and SAFETY_REPORT_FALLBACK_ID skips feedback inserts', async () => {
	const supabase = createTableSupabase({
		learn_articles: [
			{
				id: 'art-1',
				slug: 'crash-response',
				title: 'Crash Response',
				summary: 'Steps after a bike crash.',
				category_name: 'Education',
				content_type: 'safety',
				is_published: true
			}
		],
		learn_article_chunks: []
	});

	// 1. Close-pass questions route to learn + search_guides in deterministic fallback
	const closePassTurn = await runAssistantTurn({
		supabase,
		messages: [{ role: 'user', content: 'What should I do when drivers close-pass me?' }],
		aiModelOverride: null
	});
	assert.equal(closePassTurn.navigationTarget?.url, '/learn');
	assert.equal(closePassTurn.context.articleSignals.forceArticlePrimary, true);

	// 2. Round 1 calls search_guides, Round 2 exceeds turnTimeoutMs (simulating 5,200ms budget expiry)
	// Use a prompt whose deterministic fallback plan would otherwise be get_involved so we prove
	// ensureNavigationTargetFromSearch wins over plan.routeKey!

	let modelCallCount = 0;
	const timedOutTurn = await runAssistantTurn({
		supabase,
		// Deliberately phrase user message so inferDeterministicPlan would return routeKey: 'get_involved'
		messages: [{ role: 'user', content: 'How can I help make streets calmer?' }],
		turnTimeoutMs: 120,
		aiModelOverride: {
			model: { provider: 'openai', model: 'gpt-6-luna' },
			client: {
				async generateContent({ config }) {
					modelCallCount += 1;
					if (modelCallCount === 1) {
						return {
							text: '',
							toolCalls: [
								{
									id: 'call_1',
									callId: 'call_1',
									name: 'search_guides',
									args: { query: 'safer cycling passing messages', limit: 4 }
								}
							]
						};
					}
					// Round 2 stalls past the turn deadline
					return await new Promise((_, reject) => {
						const timer = setTimeout(() => reject(new Error('Round 2 exceeded 5200ms')), 2000);
						config?.signal?.addEventListener('abort', () => {
							clearTimeout(timer);
							reject(new Error('Aborted on timeout'));
						});
					});
				}
			}
		}
	});

	assert.equal(modelCallCount, 2);
	assert.equal(timedOutTurn.navigationTarget?.url, '/learn');
	const reportRec = timedOutTurn.recommendations.find(
		(rec) => rec.url === '/learn/safer-cycling-better-messages'
	);
	if (reportRec) {
		assert.equal(reportRec.articleId, null);
	}

	// 3. SAFETY_REPORT_FALLBACK_ID (and static catalog fallback UUIDs) are excluded from learn_article_feedback_events inserts
	assert.equal(shouldSkipArticleFeedbackInsert(SAFETY_REPORT_FALLBACK_ID), true);
	assert.equal(shouldSkipArticleFeedbackInsert('00000000-0000-4000-8000-000000003f91'), true);
	assert.equal(shouldSkipArticleFeedbackInsert(''), true);
	assert.equal(shouldSkipArticleFeedbackInsert('11111111-1111-4111-8111-111111111111'), false);
});

test('detail-page deterministic fallback preserves explicit navigation actions and empty searches instead of replacing with pageContext.summary', async () => {
	const supabase = createTableSupabase({
		groups: [
			{
				id: 'g-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				tagline: 'Safer biking and community rides in Tempe, AZ.',
				description: 'Advocating for safer streets in Tempe.',
				city: 'Tempe',
				state_region: 'AZ',
				is_published: true
			}
		],
		activity_events: [
			{
				id: 'r-loop',
				slug: 'tempe-town-lake-social-roll',
				title: 'Tempe Town Lake Social Roll',
				summary: 'Casual 12-mile no-drop evening loop.',
				starts_at: '2026-12-05T01:30:00.000Z',
				next_occurrence_start: '2026-12-05T01:30:00.000Z',
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				host_group_id: 'g-tbag',
				activity_type: 'ride',
				status: 'published'
			}
		],
		ride_details: [],
		volunteer_events: [],
		learn_articles: [
			{
				id: 'art-crash',
				slug: 'crash-response',
				title: 'Crash Response',
				summary: 'Immediate steps to stay safe after a bike crash.',
				body_markdown: '## 1. Stay Safe\nMove out of active lanes.',
				is_published: true
			}
		],
		qr_codes: [{ code: 'AB23CD45', profile_id: 'rider-owner-uuid' }]
	});

	for (const detailPathname of [
		'/groups/tempe-bicycle-action-group',
		'/ride/tempe-town-lake-social-roll',
		'/learn/crash-response',
		'/roadid/AB23CD45'
	]) {
		const donateTurn = await runAssistantTurn({
			supabase,
			serviceSupabase: supabase,
			pathname: detailPathname,
			messages: [{ role: 'user', content: 'Where can I donate?' }],
			aiModelOverride: null,
			now: new Date('2026-12-01T00:00:00.000Z')
		});
		assert.equal(
			donateTurn.navigationTarget?.url,
			'/donate',
			`Expected /donate navigationTarget on ${detailPathname}`
		);
		assert.match(donateTurn.reply, /3fp\.org\/donate|\/donate/);
		assert.doesNotMatch(
			donateTurn.reply,
			/Safer biking and community rides in Tempe|Casual 12-mile no-drop|Immediate steps to stay safe|Ride Tag bracelet AB23CD45/
		);
	}

	// Explicit merch, get-involved, creation routes, and "donate to this group" also keep explicit actions
	const donateGroupTurn = await runAssistantTurn({
		supabase,
		pathname: '/groups/tempe-bicycle-action-group',
		messages: [{ role: 'user', content: 'How can I donate to this group?' }],
		aiModelOverride: null,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.equal(donateGroupTurn.navigationTarget?.url, '/donate');
	assert.match(donateGroupTurn.reply, /\/donate/);

	const merchTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/tempe-town-lake-social-roll',
		messages: [{ role: 'user', content: 'Where can I buy a 3FP jersey?' }],
		aiModelOverride: null,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.equal(merchTurn.navigationTarget?.url, '/merch');
	assert.match(merchTurn.reply, /\/merch/);

	const getInvolvedTurn = await runAssistantTurn({
		supabase,
		pathname: '/groups/tempe-bicycle-action-group',
		messages: [{ role: 'user', content: 'How can I get involved?' }],
		aiModelOverride: null,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.equal(getInvolvedTurn.navigationTarget?.url, '/get-involved');
	assert.match(getInvolvedTurn.reply, /\/get-involved/);

	// Empty search result on an open detail page reports no matches for that search instead of dumping page summary
	const emptyRideSearchTurn = await runAssistantTurn({
		supabase,
		pathname: '/groups/tempe-bicycle-action-group',
		messages: [{ role: 'user', content: 'Are there rides in Madison, WI?' }],
		aiModelOverride: null,
		now: new Date('2026-12-01T00:00:00.000Z')
	});
	assert.equal(emptyRideSearchTurn.navigationTarget?.url, '/ride?state_region=WI&city=Madison');
	assert.equal(emptyRideSearchTurn.recommendations.length, 0);
	assert.match(emptyRideSearchTurn.reply, /Madison, WI/);
	assert.doesNotMatch(emptyRideSearchTurn.reply, /Safer biking and community rides in Tempe/);
});

test('recurring ride with moved meetup grounds next occurrence date and location override from the same occurrence', async () => {
	const supabase = createTableSupabase({
		groups: [
			{
				id: 'g-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ',
				is_published: true
			}
		],
		activity_events: [
			{
				id: 'r-recurring',
				slug: 'east-valley-social-roll',
				title: 'East Valley Social Roll',
				summary: 'Weekly evening community cruise.',
				starts_at: '2026-11-20T01:30:00.000Z',
				next_occurrence_start: '2026-12-12T01:30:00.000Z',
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				host_group_id: 'g-tbag',
				activity_type: 'ride',
				status: 'published',
				upcoming_occurrences: [
					{
						id: 'occ-past',
						starts_at: '2026-11-28T01:30:00.000Z',
						ends_at: '2026-11-28T03:00:00.000Z',
						status: 'scheduled',
						start_location_name: 'Old Past Park',
						start_location_address: '100 Past Ave, Tempe, AZ'
					},
					{
						id: 'occ-cancelled',
						starts_at: '2026-12-05T01:30:00.000Z',
						ends_at: '2026-12-05T03:00:00.000Z',
						status: 'cancelled',
						start_location_name: 'Cancelled Meetup Spot',
						start_location_address: '200 Cancelled St, Tempe, AZ'
					},
					{
						id: 'occ-moved',
						starts_at: '2026-12-12T01:30:00.000Z',
						ends_at: '2026-12-12T03:00:00.000Z',
						status: 'scheduled',
						title_override: 'Full Moon Canal Special',
						start_location_name: 'Papago Park Ramada 1',
						start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
						end_location_name: 'Pedal Haus Brewery',
						end_location_address: '730 S Mill Ave, Tempe, AZ'
					},
					{
						id: 'occ-later',
						starts_at: '2026-12-19T01:30:00.000Z',
						ends_at: '2026-12-19T03:00:00.000Z',
						status: 'scheduled',
						start_location_name: null,
						start_location_address: null
					}
				]
			},
			{
				id: 'r-name-only-override',
				slug: 'canal-coffee-spin',
				title: 'Canal Coffee Spin',
				summary: 'Morning coffee ride.',
				starts_at: '2026-11-20T14:00:00.000Z',
				next_occurrence_start: '2026-12-13T14:00:00.000Z',
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				activity_type: 'ride',
				status: 'published',
				upcoming_occurrences: [
					{
						id: 'occ-name-only',
						starts_at: '2026-12-13T14:00:00.000Z',
						ends_at: '2026-12-13T16:00:00.000Z',
						status: 'scheduled',
						start_location_name: 'Kiwanis Park Boat Ramp',
						start_location_address: null
					}
				]
			}
		],
		ride_details: [
			{
				activity_event_id: 'r-recurring',
				estimated_distance_miles: 14,
				is_no_drop: true,
				end_location_name: 'Tempe Beach Park',
				end_location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
			}
		],
		volunteer_events: []
	});

	const now = new Date('2026-12-01T00:00:00.000Z');
	const rideCtx = await resolveAssistantPageContext({
		pathname: '/ride/east-valley-social-roll',
		supabase,
		now
	});
	assert.ok(rideCtx);
	assert.match(rideCtx.text, /Dec 11, 2026/);
	assert.match(rideCtx.text, /Papago Park Ramada 1, 625 N Galvin Pkwy, Phoenix, AZ/);
	assert.match(rideCtx.text, /Full Moon Canal Special/);
	assert.match(rideCtx.text, /Finish location: Pedal Haus Brewery, 730 S Mill Ave, Tempe, AZ/);
	assert.doesNotMatch(
		rideCtx.text,
		/Tempe Beach Park|80 W Rio Salado Pkwy|Old Past Park|Cancelled Meetup/
	);
	assert.equal(rideCtx.subtitle, 'Papago Park Ramada 1, 625 N Galvin Pkwy, Phoenix, AZ');
	assert.match(rideCtx.summary, /Meet at Papago Park Ramada 1, 625 N Galvin Pkwy, Phoenix, AZ/);

	const fallbackTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/east-valley-social-roll',
		messages: [{ role: 'user', content: 'When and where does this ride meet?' }],
		aiModelOverride: null,
		now
	});
	assert.match(fallbackTurn.reply, /Papago Park Ramada 1/);
	assert.doesNotMatch(fallbackTurn.reply, /Tempe Beach Park/);

	// Name-only occurrence override does not splice in the stale series street address
	const nameOnlyCtx = await resolveAssistantPageContext({
		pathname: '/ride/canal-coffee-spin',
		supabase,
		now
	});
	assert.ok(nameOnlyCtx);
	assert.equal(nameOnlyCtx.subtitle, 'Kiwanis Park Boat Ramp');
	assert.doesNotMatch(nameOnlyCtx.text, /Tempe Beach Park|80 W Rio Salado Pkwy/);

	// Host group page context also grounds the moved meetup on upcoming hosted rides
	const groupCtx = await resolveAssistantPageContext({
		pathname: '/groups/tempe-bicycle-action-group',
		supabase,
		now
	});
	assert.ok(groupCtx);
	assert.match(groupCtx.text, /Papago Park Ramada 1/);
	assert.doesNotMatch(groupCtx.text, /East Valley Social Roll.*Tempe Beach Park/);
});

test('selectedOccurrenceId grounds a later selected ride occurrence in both model and fallback turns and labels unselected rides as the next scheduled ride', async () => {
	assert.equal(normalizeSelectedOccurrenceId('occ-later-2'), 'occ-later-2');
	assert.equal(
		normalizeSelectedOccurrenceId('11111111-1111-4111-8111-111111111111'),
		'11111111-1111-4111-8111-111111111111'
	);
	assert.equal(normalizeSelectedOccurrenceId('occ-1; drop table'), '');
	assert.equal(normalizeSelectedOccurrenceId('../occ-1'), '');
	assert.equal(normalizeSelectedOccurrenceId('x'.repeat(121)), '');

	const supabase = createTableSupabase({
		groups: [
			{
				id: 'g-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ',
				is_published: true
			}
		],
		activity_events: [
			{
				id: 'r-series',
				slug: 'east-valley-social-roll',
				title: 'East Valley Social Roll',
				summary: 'Weekly evening community cruise.',
				starts_at: '2026-11-20T01:30:00.000Z',
				next_occurrence_start: '2026-12-12T01:30:00.000Z',
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				host_group_id: 'g-tbag',
				activity_type: 'ride',
				status: 'published',
				upcoming_occurrences: [
					{
						id: 'occ-past',
						starts_at: '2026-11-28T01:30:00.000Z',
						ends_at: '2026-11-28T03:00:00.000Z',
						status: 'scheduled',
						start_location_name: 'Past Park',
						start_location_address: '100 Past Ave, Tempe, AZ'
					},
					{
						id: 'occ-cancelled',
						starts_at: '2026-12-05T01:30:00.000Z',
						ends_at: '2026-12-05T03:00:00.000Z',
						status: 'cancelled',
						start_location_name: 'Cancelled Plaza',
						start_location_address: '200 Cancelled St, Tempe, AZ'
					},
					{
						id: 'occ-earliest',
						starts_at: '2026-12-12T01:30:00.000Z',
						ends_at: '2026-12-12T03:00:00.000Z',
						status: 'scheduled',
						title_override: 'Full Moon Canal Special',
						start_location_name: 'Papago Park Ramada 1',
						start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
						end_location_name: 'Pedal Haus Brewery',
						end_location_address: '730 S Mill Ave, Tempe, AZ'
					},
					{
						id: 'occ-later',
						starts_at: '2026-12-19T01:30:00.000Z',
						ends_at: '2026-12-19T03:00:00.000Z',
						status: 'scheduled',
						title_override: 'Holiday Lights Canal Cruise',
						start_location_name: 'Mesa Riverview Park',
						start_location_address: '2100 W Rio Salado Pkwy, Mesa, AZ',
						end_location_name: 'Cider Corps',
						end_location_address: '31 S Robson, Mesa, AZ'
					}
				]
			}
		],
		ride_details: [
			{
				activity_event_id: 'r-series',
				estimated_distance_miles: 14,
				is_no_drop: true,
				end_location_name: 'Tempe Beach Park',
				end_location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
			}
		],
		volunteer_events: []
	});

	const now = new Date('2026-12-01T00:00:00.000Z');

	// 1. Visitor selects the later occurrence (Dec 18 local in America/Phoenix) on /ride/[slug]
	const selectedCtx = await resolveAssistantPageContext({
		pathname: '/ride/east-valley-social-roll',
		selectedOccurrenceId: 'occ-later',
		supabase,
		now
	});
	assert.ok(selectedCtx);
	assert.equal(selectedCtx.selectedOccurrenceId, 'occ-later');
	assert.match(selectedCtx.text, /Selected occurrence title: Holiday Lights Canal Cruise/);
	assert.match(selectedCtx.text, /Selected ride start: Dec 18, 2026/);
	assert.match(
		selectedCtx.text,
		/Start location: Mesa Riverview Park, 2100 W Rio Salado Pkwy, Mesa, AZ/
	);
	assert.match(selectedCtx.text, /Finish location: Cider Corps, 31 S Robson, Mesa, AZ/);
	assert.doesNotMatch(
		selectedCtx.text,
		/Papago Park Ramada 1|Full Moon Canal Special|Pedal Haus Brewery|Dec 11, 2026/
	);
	assert.match(selectedCtx.summary, /Selected ride starts Dec 18, 2026/);
	assert.match(
		selectedCtx.summary,
		/Meet at Mesa Riverview Park, 2100 W Rio Salado Pkwy, Mesa, AZ/
	);

	// Model prompt and deterministic fallback both reflect the selected later occurrence
	/** @type {string} */
	let capturedPrompt = '';
	await runAssistantTurn({
		supabase,
		pathname: '/ride/east-valley-social-roll',
		selectedOccurrenceId: 'occ-later',
		messages: [{ role: 'user', content: 'When and where does this ride meet?' }],
		now,
		aiModelOverride: {
			model: { provider: 'openai', model: 'gpt-6-luna' },
			client: {
				async generateContent({ contents }) {
					capturedPrompt = JSON.stringify(contents);
					return {
						text: JSON.stringify({
							reply:
								'The selected **Holiday Lights Canal Cruise** occurrence meets on **Dec 18, 2026 at 6:30 PM MST** at **Mesa Riverview Park, 2100 W Rio Salado Pkwy, Mesa, AZ**.',
							follow_up_question: null,
							learned_context: null
						}),
						toolCalls: []
					};
				}
			}
		}
	});
	assert.match(capturedPrompt, /Holiday Lights Canal Cruise/);
	assert.match(capturedPrompt, /Mesa Riverview Park/);
	assert.doesNotMatch(capturedPrompt, /Papago Park Ramada 1/);

	const selectedFallback = await runAssistantTurn({
		supabase,
		pathname: '/ride/east-valley-social-roll',
		selectedOccurrenceId: 'occ-later',
		messages: [{ role: 'user', content: 'When and where does this ride meet?' }],
		aiModelOverride: null,
		now
	});
	assert.match(selectedFallback.reply, /Selected ride starts Dec 18, 2026/);
	assert.match(selectedFallback.reply, /Mesa Riverview Park/);
	assert.doesNotMatch(selectedFallback.reply, /Papago Park Ramada 1/);

	// 2. When no occurrence (or a past/cancelled/stale occurrence) is passed, fall back to earliest future and label explicitly as Next scheduled ride
	for (const staleId of ['', 'occ-past', 'occ-cancelled', 'missing-occ']) {
		const fallbackCtx = await resolveAssistantPageContext({
			pathname: '/ride/east-valley-social-roll',
			selectedOccurrenceId: staleId,
			supabase,
			now
		});
		assert.ok(fallbackCtx);
		assert.equal(fallbackCtx.selectedOccurrenceId, null);
		assert.match(fallbackCtx.text, /Next scheduled ride start: Dec 11, 2026/);
		assert.match(fallbackCtx.summary, /Next scheduled ride starts Dec 11, 2026/);
		assert.match(fallbackCtx.summary, /Papago Park Ramada 1/);
	}
});

/** @type {Record<string, string>} */
const RIDE_TEST_VIRTUAL_MODULES = {
	'$app/state': `
		const activePath =
			typeof window !== 'undefined' && window.location?.pathname
				? window.location.pathname
				: '/ride/dawn-to-dusk';
		export const page = {
			url: new URL(activePath, 'https://3fp.org'),
			params: { slug: activePath.split('/').filter(Boolean)[1] || 'dawn-to-dusk' },
			data: {}
		};
	`,
	'$app/env': `export const browser = typeof window !== 'undefined'; export const dev = false;`,
	'$app/env/public': `
		export const PUBLIC_TURNSTILE_SITE_KEY = '';
		export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
		export const PUBLIC_SUPABASE_URL = 'http://127.0.0.1:9';
		export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
		export const PUBLIC_URL_BASE = 'https://3fp.org';
	`,
	'$app/environment': `export const browser = typeof window !== 'undefined'; export const dev = false; export const building = false; export const version = 'test';`,
	'$app/navigation': `
		export const goto = async () => {};
		export const invalidate = async () => {};
		export const invalidateAll = async () => {};
		export const refreshAll = async () => {};
		export const afterNavigate = () => {};
		export const beforeNavigate = () => {};
		export const replaceState = (url) => window.history.replaceState(window.history.state, '', url);
	`,
	'virtual:RideDetailAssistantHost.svelte': `
		<script>
			import GlobalAssistant from '/src/lib/components/ai/GlobalAssistant.svelte';
			import RidePage from '/src/routes/ride/[slug]/+page.svelte';
			import { setAssistantContext } from '/src/lib/ai/assistantContext.svelte.js';

			let { data, pathname = '/ride/dawn-to-dusk' } = $props();
			const assistantContext = setAssistantContext();
			assistantContext.setPathname(pathname);
		</script>
		<RidePage {data} />
		<GlobalAssistant {pathname} />
	`,
	'virtual:ride-assistant-entry': `
		import { mount } from 'svelte';
		import Host from 'virtual:RideDetailAssistantHost.svelte';

		try {
			mount(Host, {
				target: document.getElementById('app'),
				props: {
					data: window.__RIDE_FIXTURE_DATA,
					pathname: window.location.pathname || '/ride/dawn-to-dusk'
				}
			});
			window.__RIDE_HOST_MOUNTED = true;
		} catch (err) {
			window.__RIDE_BOOT_ERROR = String(err?.stack || err);
			window.__RIDE_HOST_MOUNTED = true;
		}
	`
};

function createRideVirtualPlugin() {
	return {
		name: 'ride-detail-assistant-test-virtuals',
		/** @param {string} id */
		resolveId(id) {
			if (id in RIDE_TEST_VIRTUAL_MODULES) return `\0${id}`;
			return null;
		},
		/** @param {string} id */
		load(id) {
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (key in RIDE_TEST_VIRTUAL_MODULES) return RIDE_TEST_VIRTUAL_MODULES[key];
			}
			return null;
		}
	};
}

function findCachedPlaywrightShells() {
	/** @type {string[]} */
	const cacheDirs = [];
	if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
		cacheDirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
	}
	cacheDirs.push(join(homedir(), '.cache/ms-playwright'));

	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !existsSync(baseDir)) continue;
		try {
			const entries = readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
				} else if (entry.startsWith('chromium-')) {
					paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

async function launchChromiumForRideTest() {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const executablePath = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

async function buildRideAssistantClientBundle() {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'vite-ride-assistant-client-'));
	try {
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
			plugins: [createRideVirtualPlugin(), svelte({ preprocess: vitePreprocess() })],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-assistant-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'ride-harness.js',
						assetFileNames: 'ride-harness.[ext]'
					}
				}
			}
		});
		const outputs = Array.isArray(buildResult)
			? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
			: 'output' in buildResult
				? buildResult.output
				: [];
		/** @type {Map<string, { body: string | Uint8Array, contentType: string }>} */
		const assets = new Map();
		for (const item of outputs) {
			if (item.type === 'chunk') {
				assets.set(`/${item.fileName}`, {
					body: item.code,
					contentType: 'application/javascript; charset=utf-8'
				});
			} else if (item.type === 'asset') {
				const ext = item.fileName.split('.').pop()?.toLowerCase();
				const contentType = ext === 'css' ? 'text/css; charset=utf-8' : 'application/octet-stream';
				assets.set(`/${item.fileName}`, {
					body: typeof item.source === 'string' ? item.source : Buffer.from(item.source),
					contentType
				});
			}
		}
		return assets;
	} finally {
		rmSync(clientCacheDir, { recursive: true, force: true });
	}
}

/**
 * @param {{
 *   slug?: string;
 *   occurrences: Array<Record<string, any>>;
 * }} options
 */
function buildRideAssistantPageData({ slug = 'dawn-to-dusk', occurrences }) {
	const firstOcc = occurrences[0] || {};
	return {
		ride: {
			activity: {
				id: 'act-1',
				slug,
				title: 'Dawn to Dusk Social Roll',
				summary: 'Easy desert cruise at sunrise.',
				description: 'Bring lights and water for https://3fp.org/safety.',
				timezone: 'America/Phoenix',
				starts_at: firstOcc.starts_at,
				ends_at: firstOcc.ends_at,
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 33.4323,
				start_longitude: -111.9428,
				host_user_id: /** @type {string | null} */ (null),
				host_group_id: /** @type {string | null} */ (null),
				source_event_id: /** @type {string | null} */ (null),
				group: /** @type {Record<string, any> | null} */ (null)
			},
			rideDetails: {
				estimated_distance_miles: null,
				estimated_duration_minutes: null,
				elevation_gain_feet: null,
				is_no_drop: true,
				pace_notes: null,
				surface_types: [],
				bike_suitability: [],
				accessibility_notes: null,
				participant_visibility: 'public',
				external_event_url: /** @type {string | null} */ (null),
				external_organizer_name: /** @type {string | null} */ (null),
				image_urls: []
			},
			difficultyLevels: [{ name: 'Casual' }],
			ridingDisciplines: [{ name: 'Road' }],
			recurrenceRule: null,
			occurrences
		},
		currentUser: null,
		canManage: false
	};
}

test('selecting a later occurrence on /ride/[slug] forwards selectedOccurrenceId from GlobalAssistant and grounds the assistant reply in that occurrence', async (t) => {
	let browser = await launchChromiumForRideTest();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const bundleAssets = await buildRideAssistantClientBundle();
	assert.ok(bundleAssets.has('/ride-harness.js'), 'Expected bundled ride-harness.js chunk');
	const cssLinks = [...bundleAssets.keys()]
		.filter((assetPath) => assetPath.endsWith('.css'))
		.map((assetPath) => `<link rel="stylesheet" href="${assetPath}" />`)
		.join('');

	const firstStart = '2027-01-09T01:30:00.000Z';
	const firstEnd = '2027-01-09T03:00:00.000Z';
	const laterStart = '2027-01-16T01:30:00.000Z';
	const laterEnd = '2027-01-16T03:00:00.000Z';

	const pageData = buildRideAssistantPageData({
		slug: 'dawn-to-dusk',
		occurrences: [
			{
				id: 'occ-1',
				status: 'scheduled',
				starts_at: firstStart,
				ends_at: firstEnd,
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 33.4323,
				start_longitude: -111.9428,
				rsvps: []
			},
			{
				id: 'occ-2',
				status: 'scheduled',
				starts_at: laterStart,
				ends_at: laterEnd,
				timezone: 'America/Phoenix',
				title_override: 'Holiday Lights Canal Cruise',
				start_location_name: 'Papago Park Ramada',
				start_location_address: '625 N Galvin Pkwy, Phoenix, AZ',
				start_latitude: 33.4596,
				start_longitude: -111.9487,
				rsvps: []
			}
		]
	});

	/** @type {Array<Record<string, any>>} */
	const assistantRequests = [];
	const rideDbFixture = {
		/** @param {string} table */
		from(table) {
			const rows =
				table === 'activity_events'
					? [
							{
								...pageData.ride.activity,
								activity_type: 'ride',
								status: 'published',
								upcoming_occurrences: pageData.ride.occurrences
							}
						]
					: table === 'ride_details'
						? [{ activity_event_id: 'act-1', is_no_drop: true }]
						: [];
			const builder = {
				select() {
					return builder;
				},
				eq() {
					return builder;
				},
				maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
				/**
				 * @param {any} onFulfilled
				 * @param {any} onRejected
				 */
				then: (onFulfilled, onRejected) =>
					Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected)
			};
			return builder;
		}
	};

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (req.method === 'POST' && url.pathname === '/api/ai/assistant') {
				let raw = '';
				for await (const chunk of req) raw += chunk;
				const parsed = JSON.parse(raw || '{}');
				assistantRequests.push(parsed);
				const turn = await runAssistantTurn({
					supabase: rideDbFixture,
					pathname: parsed.pathname || null,
					selectedOccurrenceId: parsed.selectedOccurrenceId || null,
					messages: parsed.messages || [],
					aiModelOverride: null,
					now: new Date('2027-01-01T00:00:00.000Z')
				});
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						mode: 'discover',
						reply: turn.reply,
						followUpQuestion: turn.followUpQuestion || null,
						recommendations: turn.recommendations,
						navigationTarget: turn.navigationTarget,
						context: turn.context
					})
				);
				return;
			}
			const bundled = bundleAssets.get(url.pathname);
			if (bundled) {
				res.writeHead(200, { 'content-type': bundled.contentType });
				res.end(bundled.body);
				return;
			}
			if (url.pathname === '/ride/dawn-to-dusk') {
				const serialized = JSON.stringify(pageData).replace(/</g, '\\u003c');
				const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><link rel="icon" href="data:," />${cssLinks}</head><body><div id="app"></div><script>window.__RIDE_FIXTURE_DATA = ${serialized};</script><script type="module" src="/ride-harness.js"></script></body></html>`;
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}
			res.writeHead(204);
			res.end();
		} catch (err) {
			res.writeHead(500);
			res.end(String(err));
		}
	});

	await new Promise((/** @type {(value?: void) => void} */ resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen())
	);
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());

	/** @type {import('playwright').BrowserContext | null} */
	let context = null;
	try {
		context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		/** @type {import('playwright').Page | null} */
		let page = null;
		/** @type {unknown} */
		let lastGotoError = null;
		for (let attempt = 0; attempt < 3; attempt += 1) {
			/** @type {import('playwright').Page | null} */
			let candidate = null;
			try {
				if (!context) {
					context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
					await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
				}
				candidate = await context.newPage();
				candidate.setDefaultTimeout(20000);
				await candidate.goto(`http://127.0.0.1:${address.port}/ride/dawn-to-dusk`, {
					waitUntil: 'domcontentloaded'
				});
				await candidate.waitForFunction(
					() => Boolean(/** @type {any} */ (window).__RIDE_HOST_MOUNTED),
					undefined,
					{ timeout: 20000 }
				);
				page = candidate;
				break;
			} catch (err) {
				lastGotoError = err;
				const msg = String(/** @type {any} */ (err)?.message || err);
				if (candidate) await candidate.close().catch(() => {});
				if (
					attempt < 2 &&
					(msg.includes('Page crashed') ||
						msg.includes('Target closed') ||
						msg.includes('Browser has been closed'))
				) {
					if (context) await context.close().catch(() => {});
					context = null;
					await browser.close().catch(() => {});
					const relaunched = await launchChromiumForRideTest();
					if (relaunched) browser = relaunched;
				}
			}
		}
		if (!page) {
			throw lastGotoError || new Error('Failed to mount ride detail fixture page');
		}
		const bootError = await page.evaluate(() => /** @type {any} */ (window).__RIDE_BOOT_ERROR);
		assert.equal(bootError, undefined, `Unexpected client mount error: ${bootError}`);

		// Click the second upcoming occurrence button ("Papago Park Ramada")
		const laterButton = page
			.locator('section[aria-labelledby="occurrences-heading"] button[aria-pressed]')
			.nth(1);
		await laterButton.click();
		await page.waitForFunction(() => {
			const buttons = document.querySelectorAll(
				'section[aria-labelledby="occurrences-heading"] button[aria-pressed]'
			);
			return buttons[1]?.getAttribute('aria-pressed') === 'true';
		});

		// Open GlobalAssistant and ask about the ride's date and meetup
		await page.locator('.assistant-lane-root button').click();
		const dialog = page.getByRole('dialog', { name: '3FP assistant' });
		await dialog.locator('textarea').fill('When and where does this ride meet?');
		await dialog.getByRole('button', { name: /send message/i }).click();

		await page.waitForFunction(
			() => document.body.innerText.includes('Selected ride starts Jan 15, 2027'),
			undefined,
			{ timeout: 10000 }
		);

		assert.equal(assistantRequests.length, 1);
		assert.equal(assistantRequests[0].pathname, '/ride/dawn-to-dusk');
		assert.equal(assistantRequests[0].selectedOccurrenceId, 'occ-2');

		const dialogText = await dialog.innerText();
		assert.match(dialogText, /Selected ride starts Jan 15, 2027/);
		assert.match(dialogText, /Papago Park Ramada, 625 N Galvin Pkwy, Phoenix, AZ/);
		assert.doesNotMatch(dialogText, /Tempe Beach Park/);
	} finally {
		if (context) await context.close().catch(() => {});
		await browser.close().catch(() => {});
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(resolveClose));
	}
});

test('open-ride participation rules cover claimed, Meetup-linked, legacy, and unclaimed imported rides, and Round 2 timeouts after select_route("ride") preserve pageContext.summary and CTA without persisting page location', async () => {
	const now = new Date('2026-12-01T00:00:00.000Z');
	const supabase = createTableSupabase({
		groups: [
			{
				id: 'grp-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ',
				is_published: true
			}
		],
		activity_events: [
			{
				id: 'ride-claimed',
				slug: 'summer-night-claimed',
				title: 'Summer Night Ride',
				summary: 'Relaxed neighborhood social loop.',
				description: 'Lights required after sunset.',
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				next_occurrence_start: '2026-12-10T02:00:00.000Z',
				upcoming_occurrences: [
					{ id: 'occ-claimed', starts_at: '2026-12-10T02:00:00.000Z', status: 'scheduled' }
				],
				host_user_id: 'user-host-1',
				host_group_id: 'grp-tbag',
				source_event_id: null,
				activity_type: 'ride',
				status: 'published'
			},
			{
				id: 'ride-meetup',
				slug: 'summer-night-meetup',
				title: 'Monday Night Ride - 6:00 PM from Panera',
				summary: 'No-drop Lake Bluff road ride.',
				description: 'Register on Meetup before rolling.',
				timezone: 'America/Chicago',
				start_location_name: 'Meetup event',
				start_location_address: 'Panera Bread, 101 W Rockland Rd, Lake Bluff, IL 60044, USA',
				next_occurrence_start: '2026-12-08T00:00:00.000Z',
				host_user_id: null,
				host_group_id: null,
				source_event_id: 'meetup:12345',
				activity_type: 'ride',
				status: 'published'
			},
			{
				id: 'ride-reference',
				slug: 'ride-reference',
				title: 'Reference ride',
				host_user_id: 'user-host-1',
				activity_type: 'ride',
				status: 'published'
			},
			{
				id: 'ride-unclaimed-local',
				slug: 'ride-unclaimed-local',
				title: 'Unclaimed local ride',
				activity_type: 'ride',
				status: 'published'
			},
			{
				id: 'ride-legacy-bikereg',
				slug: 'legacy-desert-century',
				title: 'Desert Century',
				summary: 'Classic desert road event.',
				description: 'Event link: https://www.bikereg.com/desert-century',
				timezone: 'America/Phoenix',
				start_location_name: 'Desert Century',
				start_location_address: 'Fountain Park, Fountain Hills, AZ',
				next_occurrence_start: '2026-12-12T14:00:00.000Z',
				host_user_id: null,
				host_group_id: null,
				source_event_id: 'https://www.bikereg.com/desert-century',
				activity_type: 'ride',
				status: 'published'
			},
			{
				id: 'ride-unclaimed-import',
				slug: 'unclaimed-weekly-roll',
				title: 'Unclaimed Weekly Roll',
				summary: 'Imported club ride.',
				description: 'Weekly morning spin.',
				is_recurring: true,
				timezone: 'America/Phoenix',
				start_location_name: 'Kiwanis Park',
				start_location_address: '6111 S All America Way, Tempe, AZ',
				next_occurrence_start: '2026-12-09T15:00:00.000Z',
				host_user_id: null,
				host_group_id: null,
				source_event_id: 'weeklyrides:777',
				activity_type: 'ride',
				status: 'published'
			}
		],
		ride_details: [
			{
				activity_event_id: 'ride-claimed',
				is_no_drop: true,
				estimated_distance_miles: 14
			},
			{
				activity_event_id: 'ride-meetup',
				is_no_drop: true,
				external_event_url: 'https://www.meetup.com/lake-bluff-cycling/events/12345/',
				external_organizer_name: 'Lake Bluff Cycling Club'
			},
			{
				activity_event_id: 'ride-reference',
				external_event_url: 'https://www.meetup.com/lake-bluff-cycling/'
			},
			{
				activity_event_id: 'ride-unclaimed-import',
				is_no_drop: false,
				external_event_url: null,
				external_organizer_name: null
			}
		]
	});

	// Reserved /ride/widget must not resolve as a ride slug
	const widgetCtx = await resolveAssistantPageContext({
		pathname: '/ride/widget',
		supabase,
		now
	});
	assert.equal(widgetCtx, null);

	// 1. Claimed local RSVP ride
	const claimedRsvpTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/summer-night-claimed',
		messages: [{ role: 'user', content: 'How do I RSVP or register for this ride?' }],
		aiModelOverride: null,
		now
	});
	assert.match(claimedRsvpTurn.reply, /RSVP on this 3FP page \(\/ride\/summer-night-claimed\)/);
	assert.equal(claimedRsvpTurn.navigationTarget?.url, '/ride/summer-night-claimed');

	// 2. Meetup-linked ride (also sanitizes "Meetup event" venue name)
	const meetupCtx = await resolveAssistantPageContext({
		pathname: '/ride/summer-night-meetup',
		supabase,
		now
	});
	assert.equal(meetupCtx?.participationMode, 'external_register');
	assert.doesNotMatch(meetupCtx?.text || '', /Meetup event/);
	assert.match(meetupCtx?.text || '', /Panera Bread/);
	assert.match(meetupCtx?.text || '', /Organizer: Lake Bluff Cycling Club/);
	assert.equal(
		meetupCtx?.actionTarget?.url,
		'https://www.meetup.com/lake-bluff-cycling/events/12345/'
	);
	assert.equal(meetupCtx?.actionTarget?.label, 'Register on Meetup');

	const meetupRsvpTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/summer-night-meetup',
		messages: [{ role: 'user', content: 'How do I RSVP?' }],
		aiModelOverride: null,
		now
	});
	assert.match(meetupRsvpTurn.reply, /Register on Meetup/);
	assert.match(meetupRsvpTurn.reply, /on-page 3FP RSVP is not used/);
	assert.equal(
		meetupRsvpTurn.navigationTarget?.url,
		'https://www.meetup.com/lake-bluff-cycling/events/12345/'
	);
	assert.equal(meetupRsvpTurn.navigationTarget?.label, 'Register on Meetup');

	const referenceCtx = await resolveAssistantPageContext({
		pathname: '/ride/ride-reference',
		supabase,
		now
	});
	assert.equal(referenceCtx?.participationMode, 'external_info');
	assert.equal(referenceCtx?.actionTarget?.label, 'View Meetup group');
	const unclaimedLocalCtx = await resolveAssistantPageContext({
		pathname: '/ride/ride-unclaimed-local',
		supabase,
		now
	});
	assert.equal(unclaimedLocalCtx?.participationMode, 'unclaimed');
	assert.equal(unclaimedLocalCtx?.actionTarget?.label, 'Claim Ride');

	// 3. Legacy external link fallback via resolveExternalRideMetadata
	const legacyCtx = await resolveAssistantPageContext({
		pathname: '/ride/legacy-desert-century',
		supabase,
		now
	});
	assert.equal(legacyCtx?.participationMode, 'external_register');
	assert.equal(legacyCtx?.actionTarget?.url, 'https://www.bikereg.com/desert-century');
	assert.equal(legacyCtx?.actionTarget?.label, 'Register on BikeReg');
	assert.match(legacyCtx?.subtitle || '', /Fountain Park/);

	// 4. Unclaimed imported ride
	const unclaimedImportTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/unclaimed-weekly-roll',
		messages: [{ role: 'user', content: 'How do I RSVP for this ride?' }],
		aiModelOverride: null,
		now
	});
	assert.match(unclaimedImportTurn.reply, /Unclaimed imported listing/);
	assert.match(unclaimedImportTurn.reply, /Claim Ride Series/);
	assert.equal(unclaimedImportTurn.navigationTarget?.url, '/ride/unclaimed-weekly-roll');
	assert.equal(unclaimedImportTurn.navigationTarget?.label, 'Claim Ride Series');

	// 5. Simulated Round 2 timeout after Round 1 calls select_route('ride') on both claimed and Meetup rides
	const slowRound2Model = {
		model: { provider: 'openai', model: 'gpt-6-luna' },
		client: {
			async generateContent({ config }) {
				if (config.tools) {
					return {
						text: '',
						toolCalls: [
							{
								id: 'call_route_ride',
								callId: 'call_route_ride',
								name: 'select_route',
								args: { route_key: 'ride', reason: 'Ride inquiry' }
							}
						]
					};
				}
				await new Promise((resolveDelay) => setTimeout(resolveDelay, 160));
				return {
					text: JSON.stringify({
						reply: 'Too late response',
						follow_up_question: null,
						learned_context: { location: 'Lake Bluff, IL', interests: [], recommendation_focus: [] }
					}),
					toolCalls: []
				};
			}
		}
	};

	const meetupTimeoutTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/summer-night-meetup',
		messages: [{ role: 'user', content: 'How do I RSVP or register for this ride?' }],
		user: { id: 'user-auth-1' },
		aiModelOverride: slowRound2Model,
		turnTimeoutMs: 45,
		now
	});
	assert.equal(meetupTimeoutTurn.reply, meetupCtx?.summary);
	assert.equal(
		meetupTimeoutTurn.navigationTarget?.url,
		'https://www.meetup.com/lake-bluff-cycling/events/12345/'
	);
	assert.equal(meetupTimeoutTurn.navigationTarget?.label, 'Register on Meetup');
	assert.equal(meetupTimeoutTurn.learnedContext?.location ?? null, null);

	const claimedCtx = await resolveAssistantPageContext({
		pathname: '/ride/summer-night-claimed',
		supabase,
		now
	});
	const claimedTimeoutTurn = await runAssistantTurn({
		supabase,
		pathname: '/ride/summer-night-claimed',
		messages: [{ role: 'user', content: 'When and where does this ride meet?' }],
		user: { id: 'user-auth-1' },
		aiModelOverride: slowRound2Model,
		turnTimeoutMs: 45,
		now
	});
	assert.equal(claimedTimeoutTurn.reply, claimedCtx?.summary);
	assert.equal(claimedTimeoutTurn.navigationTarget?.url, '/ride/summer-night-claimed');
	assert.equal(claimedTimeoutTurn.learnedContext?.location ?? null, null);
});

test('GlobalAssistant on /ride/[slug] renders unified AI badge, open-ride header strip, three open-ride starter prompts, external https target=_blank CTA, and same-page RSVP focus', async (t) => {
	let browser = await launchChromiumForRideTest();
	if (!browser) {
		t.skip('No Chromium executable available');
		return;
	}

	const bundleAssets = await buildRideAssistantClientBundle();
	const cssLinks = [...bundleAssets.keys()]
		.filter((assetPath) => assetPath.endsWith('.css'))
		.map((assetPath) => `<link rel="stylesheet" href="${assetPath}" />`)
		.join('');

	const startIso = '2027-01-09T01:30:00.000Z';
	const endIso = '2027-01-09T03:00:00.000Z';

	const claimedPageData = buildRideAssistantPageData({
		slug: 'summer-night-ride',
		occurrences: [
			{
				id: 'occ-1',
				status: 'scheduled',
				starts_at: startIso,
				ends_at: endIso,
				timezone: 'America/Phoenix',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
				start_latitude: 33.4323,
				start_longitude: -111.9428,
				rsvps: []
			}
		]
	});
	claimedPageData.ride.activity.title = 'Summer Night Ride';
	claimedPageData.ride.activity.host_user_id = 'host-1';

	const meetupPageData = structuredClone(claimedPageData);
	meetupPageData.ride.activity.slug = 'meetup-night-ride';
	meetupPageData.ride.activity.title = 'Lake Bluff Monday Night Ride';
	meetupPageData.ride.activity.host_user_id = null;
	meetupPageData.ride.activity.source_event_id = 'meetup:999';
	meetupPageData.ride.rideDetails.external_event_url =
		'https://www.meetup.com/lake-bluff-cycling/events/999/';
	meetupPageData.ride.rideDetails.external_organizer_name = 'Lake Bluff Cycling Club';

	const dbFixture = createTableSupabase({
		activity_events: [
			{
				...claimedPageData.ride.activity,
				id: 'act-claimed',
				activity_type: 'ride',
				status: 'published',
				upcoming_occurrences: claimedPageData.ride.occurrences
			},
			{
				...meetupPageData.ride.activity,
				id: 'act-meetup',
				activity_type: 'ride',
				status: 'published',
				upcoming_occurrences: meetupPageData.ride.occurrences
			}
		],
		ride_details: [
			{ activity_event_id: 'act-claimed', is_no_drop: true },
			{
				activity_event_id: 'act-meetup',
				is_no_drop: true,
				external_event_url: 'https://www.meetup.com/lake-bluff-cycling/events/999/',
				external_organizer_name: 'Lake Bluff Cycling Club'
			}
		]
	});

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (req.method === 'POST' && url.pathname === '/api/ai/assistant') {
				let raw = '';
				for await (const chunk of req) raw += chunk;
				const parsed = JSON.parse(raw || '{}');
				const turn = await runAssistantTurn({
					supabase: dbFixture,
					pathname: parsed.pathname || null,
					selectedOccurrenceId: parsed.selectedOccurrenceId || null,
					messages: parsed.messages || [],
					aiModelOverride: null,
					now: new Date('2027-01-01T00:00:00.000Z')
				});
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						mode: 'discover',
						reply: turn.reply,
						followUpQuestion: turn.followUpQuestion || null,
						recommendations: turn.recommendations,
						navigationTarget: turn.navigationTarget,
						context: turn.context
					})
				);
				return;
			}
			const bundled = bundleAssets.get(url.pathname);
			if (bundled) {
				res.writeHead(200, { 'content-type': bundled.contentType });
				res.end(bundled.body);
				return;
			}
			if (
				url.pathname === '/ride/summer-night-ride' ||
				url.pathname === '/ride/meetup-night-ride'
			) {
				const fixture =
					url.pathname === '/ride/meetup-night-ride' ? meetupPageData : claimedPageData;
				const serialized = JSON.stringify(fixture).replace(/</g, '\\u003c');
				const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><link rel="icon" href="data:," />${cssLinks}</head><body><div id="app"></div><script>window.__RIDE_FIXTURE_DATA = ${serialized};</script><script type="module" src="/ride-harness.js"></script></body></html>`;
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}
			res.writeHead(204);
			res.end();
		} catch (err) {
			res.writeHead(500);
			res.end(String(err));
		}
	});

	await new Promise((/** @type {(value?: void) => void} */ resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen())
	);
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());

	/** @type {import('playwright').BrowserContext | null} */
	let context = null;
	try {
		context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		page.setDefaultTimeout(20000);

		// A. Claimed ride: unified AI badge, square corners, header strip, 3 starter prompts, and same-page focus
		await page.goto(`http://127.0.0.1:${address.port}/ride/summer-night-ride`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__RIDE_HOST_MOUNTED));

		const triggerBtn = page.locator('.assistant-lane-root > button');
		await page.waitForFunction(() => {
			const btn = document.querySelector('.assistant-lane-root > button');
			const text = btn?.textContent?.replace(/\s+/g, ' ').trim() || '';
			return text.startsWith('AI') && text.includes('(Ride guide)');
		});
		const triggerRadius = await triggerBtn.evaluate((el) => getComputedStyle(el).borderRadius);
		assert.equal(triggerRadius, '0px');

		await triggerBtn.click();
		const dialog = page.getByRole('dialog', { name: '3FP assistant' });
		const strip = dialog.getByTestId('assistant-open-ride-strip');
		await strip.waitFor({ state: 'visible' });
		const stripText = await strip.innerText();
		assert.match(stripText, /Summer Night Ride/i);
		assert.match(stripText, /On-page 3FP RSVP/i);

		const stripRadius = await strip.evaluate((el) => getComputedStyle(el).borderRadius);
		assert.equal(stripRadius, '0px');

		const dialogInitialText = await dialog.innerText();
		assert.match(dialogInitialText, /When and where does this ride meet\?/);
		assert.match(dialogInitialText, /How do I RSVP or register for this ride\?/);
		assert.match(dialogInitialText, /What pace, distance, or bike setup should I expect\?/);

		await dialog.getByRole('button', { name: 'How do I RSVP or register for this ride?' }).click();
		assert.equal(
			await dialog.locator('[aria-label="Starter prompts"]').count(),
			0,
			'Starter prompts strip should hide once a user message is sent'
		);
		const actionBtn = dialog.getByTestId('assistant-action-button');
		await actionBtn.waitFor({ state: 'visible' });
		assert.equal(await actionBtn.getAttribute('href'), '/ride/summer-night-ride');
		assert.equal(await actionBtn.getAttribute('target'), null);

		await actionBtn.click();
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(new URL(page.url()).pathname, '/ride/summer-night-ride');
		const focusedId = await page.evaluate(() => document.activeElement?.id || '');
		assert.equal(focusedId, 'ride-rsvp-actions');

		// B. Meetup-linked ride: external https CTA opens in a new tab with rel="noopener noreferrer"
		await page.goto(`http://127.0.0.1:${address.port}/ride/meetup-night-ride`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__RIDE_HOST_MOUNTED));
		await page.evaluate(() => window.localStorage.clear());
		await page.reload({ waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__RIDE_HOST_MOUNTED));

		await page.locator('.assistant-lane-root > button').click();
		const meetupDialog = page.getByRole('dialog', { name: '3FP assistant' });
		const meetupStrip = meetupDialog.getByTestId('assistant-open-ride-strip');
		await meetupStrip.waitFor({ state: 'visible' });
		assert.match(await meetupStrip.innerText(), /Register on Meetup/i);

		await meetupDialog
			.getByRole('button', { name: 'How do I RSVP or register for this ride?' })
			.click();
		const meetupCta = meetupDialog.getByTestId('assistant-action-button');
		await meetupCta.waitFor({ state: 'visible' });
		assert.equal(
			await meetupCta.getAttribute('href'),
			'https://www.meetup.com/lake-bluff-cycling/events/999/'
		);
		assert.equal(await meetupCta.getAttribute('target'), '_blank');
		assert.equal(await meetupCta.getAttribute('rel'), 'noopener noreferrer');
	} finally {
		if (context) await context.close().catch(() => {});
		await browser.close().catch(() => {});
		server.closeAllConnections?.();
		await new Promise((resolveClose) => server.close(resolveClose));
	}
});
