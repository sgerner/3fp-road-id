import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
	main as runPublishThreeFeetPleaseCli,
	parsePublishThreeFeetPleaseArgs,
	publishThreeFeetPleaseSite,
	readEnvValue
} from '../../../scripts/publish-3fp-site.mjs';
import { normalizeGroupSiteConfig } from '../microsites/config.js';
import {
	buildThreeFeetPleaseSite,
	THREE_FEET_PLEASE_COLORS
} from '../microsites/threeFeetPlease.js';
import { load as loadMicrositePage } from '../../routes/[siteSlug]/[pageSlug]/+page.server.js';
import { US_STATE_OPTIONS } from '../geo/usStates.js';
import {
	applyLawDirectoryUrlState,
	filterAndRankThreeFeetLaws,
	normalizeLawDirectoryFilter,
	parseLawDirectoryUrlState,
	resolveLawJurisdiction,
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED
} from '../microsites/laws.js';

test('3 Feet Please website preserves the core legacy routes and clear next steps', () => {
	/** @type {any} */
	const config = buildThreeFeetPleaseSite({
		group: { slug: '3-feet-please', name: '3 Feet Please' }
	});
	assert.deepEqual(
		config.site_pages.map((page) => page.slug),
		['', 'laws', 'safety-tips', 'advocacy', 'get-involved', 'about']
	);
	assert.deepEqual(
		config.site_pages[0].navigation.items.find((item) => item.id === 'special:updates'),
		{ id: 'special:updates', label: 'News', placement: 'more' }
	);
	assert.ok(config.site_pages.every((page) => page.blocks[0].type === 'hero'));
	assert.ok(config.page_blocks.some((block) => block.button_url === '/safety-tips'));
	assert.ok(config.page_blocks.some((block) => block.button_url === '/advocacy'));
	assert.equal(
		config.page_blocks.some((block) => block.button_url === 'https://3fp.org'),
		false
	);
	assert.match(config.seo_description, /3fp\.org/);
	assert.deepEqual(config.theme_colors, THREE_FEET_PLEASE_COLORS);
	assert.equal(config.background_style, 'cinematic');
	assert.ok(
		config.site_pages
			.find((page) => page.slug === 'safety-tips')
			.blocks.some((block) => block.eyebrow === 'For drivers · S.M.A.R.T.')
	);
	assert.ok(
		config.site_pages
			.find((page) => page.slug === 'about')
			.blocks.some((block) => block.button_url === 'https://3fp.org')
	);
	assert.ok(
		config.site_pages
			.find((page) => page.slug === 'laws')
			.blocks.some((block) => block.type === 'law_directory')
	);
	assert.ok(
		config.site_pages.some((page) => page.blocks.some((block) => block.type === 'email_signup'))
	);
	assert.equal(config.published, true);
});

test('normalizeGroupSiteConfig upgrades legacy 3-feet-please news page and duplicate home CTA', () => {
	const upgraded = normalizeGroupSiteConfig(
		{
			site_title: '3 Feet Please',
			site_pages: [
				{
					id: 'home',
					title: 'Home',
					is_home: true,
					blocks: [
						{ type: 'hero', title: 'Making roads safer for cyclists' },
						{
							type: 'call_to_action',
							title: 'Find your people, rides, and support.',
							button_label: 'Explore 3fp.org',
							button_url: 'https://3fp.org'
						},
						{ type: 'email_signup', title: 'Stay in gear' }
					]
				},
				{
					id: 'page-news',
					title: 'News and Updates',
					nav_label: 'News',
					slug: 'news',
					blocks: [{ type: 'hero' }, { type: 'updates' }]
				}
			]
		},
		{ group: { slug: '3-feet-please', name: '3 Feet Please' } }
	);

	assert.equal(
		upgraded.site_pages.some((page) => page.slug === 'news'),
		false
	);
	assert.equal(
		upgraded.site_pages[0].blocks.some((block) => block.button_url === 'https://3fp.org'),
		false
	);
	assert.ok(upgraded.site_pages[0]?.navigation);
	assert.deepEqual(
		upgraded.site_pages[0].navigation.items.find((item) => item.id === 'special:updates'),
		{ id: 'special:updates', label: 'News', placement: 'more' }
	);
});

test('microsite [pageSlug] server load redirects /news to /updates with HTTP 308', async () => {
	await assert.rejects(
		() =>
			loadMicrositePage(
				/** @type {any} */ ({
					parent: async () => ({
						site: {
							basePath: '/3feetplease',
							siteConfig: { site_pages: [] }
						}
					}),
					params: { siteSlug: '3feetplease', pageSlug: 'news' },
					url: new URL('https://3fp.org/3feetplease/news?open=spring-campaign')
				})
			),
		(thrown) => {
			assert.equal(/** @type {any} */ (thrown)?.status, 308);
			assert.equal(
				/** @type {any} */ (thrown)?.location,
				'/3feetplease/updates?open=spring-campaign'
			);
			return true;
		}
	);

	await assert.rejects(
		() =>
			loadMicrositePage(
				/** @type {any} */ ({
					parent: async () => ({
						site: {
							basePath: '',
							siteConfig: { site_pages: [] }
						}
					}),
					params: { siteSlug: '3feetplease', pageSlug: 'news' },
					url: new URL('https://3feetplease.org/news')
				})
			),
		(thrown) => {
			assert.equal(/** @type {any} */ (thrown)?.status, 308);
			assert.equal(/** @type {any} */ (thrown)?.location, '/updates');
			return true;
		}
	);
});

test('publishThreeFeetPleaseSite upserts canonical 3-feet-please site_pages without news page', async () => {
	/** @type {any} */
	let upsertedPayload = null;
	const fakeSupabase = {
		from(table) {
			if (table === 'groups') {
				return {
					select() {
						return {
							eq() {
								return {
									async single() {
										return {
											data: { id: 'group-3fp', slug: '3-feet-please', name: '3 Feet Please' },
											error: null
										};
									}
								};
							}
						};
					}
				};
			}
			if (table === 'group_site_configs') {
				return {
					select() {
						return {
							eq() {
								return {
									async maybeSingle() {
										return { data: { sections: { join: true } }, error: null };
									}
								};
							}
						};
					},
					upsert(row) {
						upsertedPayload = row;
						return {
							select() {
								return {
									async single() {
										return {
											data: {
												group_id: row.group_id,
												published: row.published,
												updated_at: row.updated_at,
												site_pages: row.site_pages
											},
											error: null
										};
									}
								};
							}
						};
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};

	const summary = await publishThreeFeetPleaseSite({ supabase: fakeSupabase });
	assert.equal(summary.group, '3-feet-please');
	assert.equal(summary.published, true);
	assert.deepEqual(summary.pages, [
		'home',
		'laws',
		'safety-tips',
		'advocacy',
		'get-involved',
		'about'
	]);
	assert.ok(upsertedPayload);
	assert.equal(
		upsertedPayload.page_blocks.some((block) => block.button_url === 'https://3fp.org'),
		false
	);
});

test('readEnvValue and parsePublishThreeFeetPleaseArgs handle export lines, quotes, comments, overrides, and --env-file -', () => {
	const mergedEnv = [
		'# build.env',
		'PUBLIC_SUPABASE_URL="https://stale.supabase.co"',
		'SUPABASE_SERVICE_ROLE_KEY="stale-key"',
		'',
		'# production.env',
		'export PUBLIC_SUPABASE_URL = "https://supabase.3fp.org" # public endpoint',
		"  export SUPABASE_URL: 'http://kong:8000' # internal docker network",
		'export SUPABASE_SERVICE_ROLE_KEY="role#key#prod" # inline comment after quote',
		'CLEARED_SECRET="initial"',
		'export CLEARED_SECRET="" # explicitly cleared'
	].join('\n');

	assert.equal(readEnvValue(mergedEnv, 'PUBLIC_SUPABASE_URL'), 'https://supabase.3fp.org');
	assert.equal(readEnvValue(mergedEnv, 'SUPABASE_URL'), 'http://kong:8000');
	assert.equal(readEnvValue(mergedEnv, 'SUPABASE_SERVICE_ROLE_KEY'), 'role#key#prod');
	assert.equal(readEnvValue(mergedEnv, 'CLEARED_SECRET'), '');

	assert.deepEqual(
		parsePublishThreeFeetPleaseArgs([
			'--env-file',
			'-',
			'--env-file=/etc/3fp/production.env',
			'--allow-missing-group'
		]),
		{
			envFiles: ['-', '/etc/3fp/production.env'],
			allowMissingGroup: true
		}
	);
});

test('publish-3fp-site main() reads --env-file - from stdin, strips quotes/export/comments, and rewrites SUPABASE_URL', async () => {
	/** @type {Array<{ url: string; method: string; apikey: string | null; auth: string | null; body: any }>} */
	const requests = [];
	/** @type {typeof fetch} */
	const mockFetch = async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		const rawBody = req.method === 'POST' || req.method === 'PATCH' ? await req.text() : '';
		const parsedBody = rawBody ? JSON.parse(rawBody) : null;
		requests.push({
			url: req.url,
			method: req.method,
			apikey: req.headers.get('apikey'),
			auth: req.headers.get('authorization'),
			body: parsedBody
		});

		const parsedUrl = new URL(req.url);
		const wantsSingleObject = (req.headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);

		if (parsedUrl.pathname === '/rest/v1/groups' && req.method === 'GET') {
			const groupRow = { id: 'group-3fp', slug: '3-feet-please', name: '3 Feet Please' };
			return new Response(JSON.stringify(wantsSingleObject ? groupRow : [groupRow]), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}

		if (parsedUrl.pathname === '/rest/v1/group_site_configs' && req.method === 'GET') {
			return new Response(JSON.stringify([{ group_id: 'group-3fp', sections: { join: true } }]), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}

		if (parsedUrl.pathname === '/rest/v1/group_site_configs' && req.method === 'POST') {
			const row = Array.isArray(parsedBody) ? parsedBody[0] : parsedBody;
			const saved = {
				group_id: row.group_id,
				published: row.published,
				updated_at: row.updated_at,
				site_pages: row.site_pages
			};
			return new Response(JSON.stringify(wantsSingleObject ? saved : [saved]), {
				status: 201,
				headers: { 'content-type': 'application/json' }
			});
		}

		return new Response('Not found', { status: 404 });
	};

	const stdinContent = [
		'PUBLIC_SUPABASE_URL="https://old-origin.supabase.co"',
		'',
		'export PUBLIC_SUPABASE_URL="https://supabase.3fp.org" # public origin',
		"export SUPABASE_URL='http://kong:8000' # internal kong",
		'export SUPABASE_SERVICE_ROLE_KEY="svc-key#123" # secret'
	].join('\n');

	const summary = await runPublishThreeFeetPleaseCli(
		['--env-file', '-'],
		{
			PUBLIC_SUPABASE_URL: '""',
			SUPABASE_SERVICE_ROLE_KEY: "'' # empty quoted env"
		},
		{
			stdin: Readable.from([stdinContent]),
			fetch: mockFetch
		}
	);

	assert.equal(summary.group, '3-feet-please');
	assert.equal(summary.published, true);
	assert.deepEqual(summary.pages, [
		'home',
		'laws',
		'safety-tips',
		'advocacy',
		'get-involved',
		'about'
	]);
	assert.equal(requests.length, 3);
	for (const recorded of requests) {
		assert.equal(new URL(recorded.url).origin, 'http://kong:8000');
		assert.equal(recorded.apikey, 'svc-key#123');
		assert.equal(recorded.auth, 'Bearer svc-key#123');
	}
	assert.equal(requests[2].body.background_style, 'cinematic');

	// Verify process.env quote/comment stripping and --allow-missing-group via rewritten SUPABASE_URL
	/** @type {string[]} */
	const envRunUrls = [];
	const missingSummary = await runPublishThreeFeetPleaseCli(
		['--env-file', '-', '--allow-missing-group'],
		{
			PUBLIC_SUPABASE_URL: '"https://supabase.3fp.org" # quoted in process.env',
			SUPABASE_URL: "'http://kong-env:8000' # internal",
			SUPABASE_SERVICE_ROLE_KEY: "'env-role-secret' # comment"
		},
		{
			stdin: Readable.from(['']),
			fetch: async (input, init) => {
				const req = input instanceof Request ? input : new Request(String(input), init);
				envRunUrls.push(req.url);
				assert.equal(req.headers.get('apikey'), 'env-role-secret');
				return new Response(JSON.stringify([]), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		}
	);

	assert.deepEqual(missingSummary, {
		group: '3-feet-please',
		skipped: true,
		reason: 'group_not_found',
		pages: []
	});
	assert.equal(envRunUrls.length, 1);
	assert.equal(new URL(envRunUrls[0]).origin, 'http://kong-env:8000');
});

test('3 Feet Please law directory contains the complete workbook snapshot', () => {
	assert.equal(THREE_FEET_LAWS_LAST_REVIEWED, '2022');
	assert.equal(THREE_FEET_LAWS.length, 51);
	assert.equal(new Set(THREE_FEET_LAWS.map((law) => law.state)).size, 51);
	assert.ok(
		THREE_FEET_LAWS.some((law) => law.state === 'Arizona' && law.statute.includes('28-735'))
	);
	assert.ok(
		THREE_FEET_LAWS.some((law) => law.state === 'Pennsylvania' && law.distance.includes('4 feet'))
	);
	assert.equal(THREE_FEET_LAWS.filter((law) => law.status === 'no-specific-law').length, 9);
	assert.ok(THREE_FEET_LAWS.every((law) => law.sourceUrl.startsWith('https://')));
});

test('THREE_FEET_LAWS updates Utah, D.C., and all 6 broken statutory links', () => {
	const utah = resolveLawJurisdiction('UT');
	assert.ok(utah);
	assert.equal(utah.state, 'Utah');
	assert.equal(utah.statute, 'Utah Code § 41-6a-706.5');
	assert.equal(utah.sourceUrl, 'https://le.utah.gov/xcode/Title41/Chapter6A/41-6a-S706.5.html');
	assert.match(
		utah.summary,
		/prohibits knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway/i
	);
	assert.doesNotMatch(utah.summary, /requires a vehicle to pass a bicycle within three feet/i);

	const dc = resolveLawJurisdiction('DC');
	assert.ok(dc);
	assert.equal(dc.state, 'District of Columbia');
	assert.equal(dc.statute, '18 DCMR § 2202.10');
	assert.equal(
		dc.sourceUrl,
		'https://dcregs.dc.gov/Common/DCMR/SectionList.aspx?SectionNumber=18-2202'
	);

	const expectedUrls = new Map([
		['AK', 'https://www.akleg.gov/basis/aac.asp#13.02.065'],
		['IA', 'https://www.legis.iowa.gov/docs/code/321.299.pdf'],
		['ME', 'https://legislature.maine.gov/statutes/29-A/title29-Asec2070.html'],
		['MA', 'https://malegislature.gov/Laws/GeneralLaws/PartI/TitleXIV/Chapter90/Section14'],
		['OH', 'https://codes.ohio.gov/ohio-revised-code/section-4511.27'],
		['SC', 'https://www.scstatehouse.gov/code/t56c005.php']
	]);

	for (const [code, expectedUrl] of expectedUrls) {
		const entry = resolveLawJurisdiction(code);
		assert.ok(entry, `resolves ${code}`);
		assert.equal(entry.sourceUrl, expectedUrl, `uses authoritative statutory URL for ${code}`);
	}

	assert.equal(
		THREE_FEET_LAWS.some(
			(law) =>
				law.sourceUrl.includes('BFS_Report_Card_2022') ||
				law.sourceUrl.includes('MaineBicyclingLaws.pdf') ||
				law.sourceUrl.includes('50-2201.04')
		),
		false
	);
});

test('Colorado C.R.S. § 42-4-1003(1)(b) and 51-jurisdiction primary-source/link audit', () => {
	/**
	 * Evaluates whether a Colorado entry cites the primary three-foot overtaking
	 * statute C.R.S. § 42-4-1003(1)(b) rather than right-side overtaking § 42-4-1004.
	 *
	 * @param {Record<string, any>} entry
	 */
	function evaluateColoradoEntry(entry) {
		const summary = String(entry.summary ?? '');
		return {
			citesPrimaryThreeFootStatute:
				entry.status === 'specific' &&
				entry.distance === '3 feet' &&
				/42-4-1003\(1\)\(b\)/.test(entry.statute) &&
				/42-4-1003\(1\)\(b\)/.test(entry.sourceLabel) &&
				entry.sourceUrl ===
					'https://content.leg.colorado.gov/sites/default/files/images/olls/crs2024-title-42.pdf#page=525',
			describesThreeFootSeparation:
				/42-4-1003\(1\)\(b\)/.test(summary) &&
				/at least a three-foot separation/i.test(summary) &&
				/mirrors or other projections/i.test(summary) &&
				!/\bsafe clearance\b/i.test(entry.distance) &&
				!/\bsafe clearance\b/i.test(summary),
			preservesRightPassConditions:
				/42-4-1004\(1\.5\)/.test(summary) &&
				/\bone-way roadway\b/i.test(summary) &&
				/\b(?:two or more|at least two) marked (?:traffic )?lanes\b/i.test(summary) &&
				/\brides on the left(?:-hand side)?\b/i.test(summary) &&
				!/\bpassing on the right where permitted\b/i.test(summary),
			preservesLeftOfCenterConditions:
				/42-4-1005\(4\)\(d\)/.test(summary) &&
				/\bin the same lane\b/i.test(summary) &&
				/\bsafely\b/i.test(summary) &&
				/\bwithout interfering with\b[^.;]*\boncoming\b/i.test(summary) &&
				!/\ballow crossing into the left lane or a no-passing zone to overtake a bicyclist when safe\b/i.test(
					summary
				)
		};
	}

	const colorado = resolveLawJurisdiction('CO');
	assert.ok(colorado);
	assert.deepEqual(evaluateColoradoEntry(colorado), {
		citesPrimaryThreeFootStatute: true,
		describesThreeFootSeparation: true,
		preservesRightPassConditions: true,
		preservesLeftOfCenterConditions: true
	});

	// Reject the pre-fix Colorado entry that said "Safe clearance" and cited § 42-4-1004
	assert.deepEqual(
		evaluateColoradoEntry({
			status: 'variable-standard',
			distance: 'Safe clearance',
			statute: 'Colorado Title 42-4-1004',
			sourceLabel: 'Colorado Revised Statutes 42-4-1004',
			sourceUrl:
				'https://law.justia.com/codes/colorado/2021/title-42/article-4/part-10/section-42-4-1004/',
			summary:
				'Colorado addresses passing cyclists through multiple traffic statutes covering oncoming vehicles and passing on the left or right.'
		}),
		{
			citesPrimaryThreeFootStatute: false,
			describesThreeFootSeparation: false,
			preservesRightPassConditions: false,
			preservesLeftOfCenterConditions: false
		}
	);

	// Reject overstated companion-provision summary that implied a general right-side passing rule or omitted same-lane / oncoming-traffic conditions
	assert.deepEqual(
		evaluateColoradoEntry({
			...colorado,
			summary:
				'Colorado requires an overtaking motor vehicle driver to allow at least a three-foot separation between the right side of the driver’s vehicle, including all mirrors or other projections, and the left side of a same-direction bicyclist at all times (§ 42-4-1003(1)(b)). Companion provisions apply the same three-foot separation when passing with oncoming traffic (§ 42-4-1002) or passing on the right where permitted (§ 42-4-1004), and allow crossing into the left lane or a no-passing zone to overtake a bicyclist when safe (§ 42-4-1005).'
		}),
		{
			citesPrimaryThreeFootStatute: true,
			describesThreeFootSeparation: true,
			preservesRightPassConditions: false,
			preservesLeftOfCenterConditions: false
		}
	);

	// Every jurisdiction must link directly to an official primary source over HTTPS (zero third-party aggregators or generic code indexes)
	const officialNonGovStateHosts = new Set(['nmonesource.com', 'publications.tnsosfiles.com']);
	for (const law of THREE_FEET_LAWS) {
		const parsed = new URL(law.sourceUrl);
		assert.equal(parsed.protocol, 'https:', `${law.stateCode} uses https`);
		assert.equal(
			/findlaw\.com|justia\.com|cornell\.edu|leg\.state\.fl\.us\/statutes\/|Codified_Laws\/2055018|\/nav_date\.do\b/.test(
				law.sourceUrl
			),
			false,
			`${law.stateCode} avoids third-party aggregators, generic code indexes, and broken legacy statutory URLs (${law.sourceUrl})`
		);
		assert.equal(
			parsed.hostname.endsWith('.gov') ||
				parsed.hostname.endsWith('.us') ||
				officialNonGovStateHosts.has(parsed.hostname),
			true,
			`${law.stateCode} uses official state primary-source host (${parsed.hostname})`
		);
	}

	/**
	 * Evaluates whether a New Mexico entry reviews the general overtaking rule
	 * (§ 66-7-310(A)) together with § 66-3-702 (extending roadway traffic rights
	 * and duties to people riding bicycles) and § 66-1-4.19(B) ("vehicle" definition).
	 *
	 * @param {Record<string, any>} entry
	 */
	function evaluateNewMexicoEntry(entry) {
		const summary = String(entry.summary ?? '');
		return {
			citesPrimaryStatutesAndDirectLink:
				entry.status === 'no-specific-law' &&
				entry.distance === 'Safe distance' &&
				/66-7-310/.test(entry.statute) &&
				/66-3-702/.test(entry.statute) &&
				/66-7-310/.test(entry.sourceLabel) &&
				entry.sourceUrl === 'https://nmonesource.com/nmos/nmsa/en/item/4422/index.do#!b/66-7-310',
			explainsVehicleDefinitionAndBicycleRightsBridge:
				/66-1-4\.19\(B\)/.test(summary) &&
				/moved exclusively by human power/i.test(summary) &&
				/66-3-702/.test(summary) &&
				/riding a bicycle upon a roadway/i.test(summary) &&
				/all of the rights/i.test(summary) &&
				/all of the duties applicable to the driver of a vehicle/i.test(summary) &&
				/66-3-701 through 66-3-707/.test(summary) &&
				/66-7-345/.test(summary),
			preservesGeneralOvertakingRule:
				/66-7-310\(A\)/.test(summary) &&
				/pass to the left[^.;]*at a safe distance/i.test(summary) &&
				/until safely clear/i.test(summary) &&
				!/\bthree feet\b|\b3 feet\b|\bfour feet\b/i.test(summary)
		};
	}

	const newMexico = resolveLawJurisdiction('NM');
	assert.ok(newMexico);
	assert.deepEqual(evaluateNewMexicoEntry(newMexico), {
		citesPrimaryStatutesAndDirectLink: true,
		explainsVehicleDefinitionAndBicycleRightsBridge: true,
		preservesGeneralOvertakingRule: true
	});

	// Reject New Mexico summary that cites § 66-7-310 alone without § 66-3-702 and § 66-1-4.19(B)
	assert.deepEqual(
		evaluateNewMexicoEntry({
			...newMexico,
			statute: 'New Mexico Statutes § 66-7-310',
			summary:
				'New Mexico does not set a specific statewide footage minimum for overtaking cyclists; under N.M. Stat. Ann. § 66-7-310, the driver of a vehicle overtaking another vehicle proceeding in the same direction must pass to the left at a safe distance and not return to the right side of the roadway until safely clear.'
		}),
		{
			citesPrimaryStatutesAndDirectLink: false,
			explainsVehicleDefinitionAndBicycleRightsBridge: false,
			preservesGeneralOvertakingRule: false
		}
	);

	// Verify key statutory fixes uncovered in the 51-jurisdiction primary-source audit
	const vermont = resolveLawJurisdiction('VT');
	assert.ok(vermont);
	assert.equal(vermont.passed, 2024);
	assert.equal(vermont.status, 'higher-standard');
	assert.equal(vermont.distance, '4 feet');
	assert.equal(vermont.statute, '23 V.S.A. § 1033(b)');
	assert.equal(vermont.sourceUrl, 'https://legislature.vermont.gov/statutes/section/23/013/01033');
	assert.match(vermont.summary, /at least four feet/i);
	assert.doesNotMatch(vermont.summary, /recommendation rather than an enforceable minimum/i);

	const northDakota = resolveLawJurisdiction('ND');
	assert.ok(northDakota);
	assert.equal(northDakota.passed, 2009);
	assert.equal(northDakota.statute, 'North Dakota Century Code § 39-10-11.1');
	assert.equal(
		northDakota.sourceUrl,
		'https://ndlegis.gov/cencode/t39c10.pdf#nameddest=39-10-11p1'
	);

	const newJersey = resolveLawJurisdiction('NJ');
	assert.ok(newJersey);
	assert.equal(newJersey.sourceUrl, 'https://pub.njleg.state.nj.us/Bills/2020/PL21/194_.HTM');
	assert.match(newJersey.distance, /4 feet/);
	assert.match(
		newJersey.summary,
		/only if changing lanes and leaving four feet are impossible, prohibited, or unsafe, reduce speed to 25 mph/i
	);

	const georgia = resolveLawJurisdiction('GA');
	assert.ok(georgia);
	assert.equal(georgia.sourceUrl, 'https://www.legis.ga.gov/legislation/59425');
	assert.match(georgia.summary, /change into a lane not adjacent/i);
	assert.match(georgia.summary, /10 mph below the posted speed limit/i);

	const minnesota = resolveLawJurisdiction('MN');
	assert.ok(minnesota);
	assert.equal(minnesota.sourceUrl, 'https://www.revisor.mn.gov/statutes/cite/169.18');
	assert.doesNotMatch(minnesota.summary, /peace officers/i);

	const northCarolina = resolveLawJurisdiction('NC');
	assert.ok(northCarolina);
	assert.match(northCarolina.statute, /20-150\(e\)/);
	assert.match(northCarolina.summary, /four feet of clearance or completely enters the left lane/i);

	const oregon = resolveLawJurisdiction('OR');
	assert.ok(oregon);
	assert.match(oregon.summary, /greater than 35 mph/i);
	assert.match(oregon.summary, /35 mph or less/i);

	const rhodeIsland = resolveLawJurisdiction('RI');
	assert.ok(rhodeIsland);
	assert.equal(rhodeIsland.passed, 2010);
	assert.match(rhodeIsland.summary, /greater than 15 mph/i);
	assert.match(rhodeIsland.summary, /15 mph or less/i);

	const missouri = resolveLawJurisdiction('MO');
	assert.ok(missouri);
	assert.equal(missouri.statute, 'Missouri Revised Statutes § 304.678');

	const southCarolina = resolveLawJurisdiction('SC');
	assert.ok(southCarolina);
	assert.equal(southCarolina.statute, 'South Carolina Code § 56-5-3435');

	const pennsylvania = resolveLawJurisdiction('PA');
	assert.ok(pennsylvania);
	assert.equal(
		pennsylvania.sourceUrl,
		'https://www.palegis.us/statutes/consolidated/view-statute?txtType=HTM&ttl=75&div=0&chpt=33&sctn=3&subsctn=0'
	);

	const arkansas = resolveLawJurisdiction('AR');
	assert.ok(arkansas);
	assert.equal(arkansas.sourceLabel, 'Arkansas Code § 27-51-311 (Act 681 of 2007)');
	assert.equal(
		arkansas.sourceUrl,
		'https://www.arkleg.state.ar.us/Home/FTPDocument?path=%2FACTS%2F2007%2FPublic%2FACT681.pdf'
	);
	assert.doesNotMatch(arkansas.sourceUrl, /ACT310/i);
	assert.match(arkansas.summary, /not return to the right side of the roadway until safely clear/i);

	const massachusetts = resolveLawJurisdiction('MA');
	assert.ok(massachusetts);
	assert.equal(
		massachusetts.statute,
		'Massachusetts General Laws, Chapter 90, § 14; Chapter 89, § 2'
	);
	assert.match(massachusetts.summary, /adhering to the roadway speed limit/i);

	/**
	 * Evaluates whether a Florida § 316.083 entry places the same-lane 3-foot rule and
	 * wait-behind alternative in subsection (2), the bicycle-lane 3-foot rule in subsection (3)
	 * without extending the wait-behind clause, and the separated-bicycle-lane exception in subsection (4).
	 *
	 * @param {Record<string, any>} entry
	 */
	function evaluateFloridaEntry(entry) {
		const summary = String(entry.summary ?? '');
		const sentences = summary.split(/(?<=\.)\s+/);
		const sameLaneClause = sentences.find((s) => /same travel lane/i.test(s)) || '';
		const bikeLaneClause =
			sentences.find((s) => /occupying a bicycle lane/i.test(s) && !/same travel lane/i.test(s)) ||
			'';
		return {
			usesCurrentLegislatureSource:
				entry.sourceUrl ===
				'https://www.leg.state.fl.us/Statutes/index.cfm?App_mode=Display_Statute&URL=0300-0399/0316/Sections/0316.083.html',
			placesSameLaneAndWaitBehindInSubsection2:
				/occupying the same travel lane/i.test(sameLaneClause) &&
				/not less than (?:three|3) feet/i.test(sameLaneClause) &&
				/remain at a safe distance behind/i.test(sameLaneClause) &&
				/316\.083\(2\)/.test(sameLaneClause) &&
				!/316\.083\(1\)/.test(summary),
			placesBicycleLaneInSubsection3WithoutWaitBehind:
				/occupying a bicycle lane/i.test(bikeLaneClause) &&
				/not less than (?:three|3) feet/i.test(bikeLaneClause) &&
				!/remain at a safe distance behind/i.test(bikeLaneClause) &&
				/316\.083\(3\)/.test(bikeLaneClause),
			placesSeparatedBikeLaneExceptionInSubsection4:
				/separated bicycle lane/i.test(summary) &&
				/do not apply/i.test(summary) &&
				/316\.083\(4\)/.test(summary)
		};
	}

	const florida = resolveLawJurisdiction('FL');
	assert.ok(florida);
	assert.deepEqual(evaluateFloridaEntry(florida), {
		usesCurrentLegislatureSource: true,
		placesSameLaneAndWaitBehindInSubsection2: true,
		placesBicycleLaneInSubsection3WithoutWaitBehind: true,
		placesSeparatedBikeLaneExceptionInSubsection4: true
	});

	// Reject stale Florida summary that cited subsections (1) and (4) and extended wait-behind to both lanes
	assert.deepEqual(
		evaluateFloridaEntry({
			...florida,
			sourceUrl: 'https://www.flsenate.gov/Laws/Statutes/2025/316.083',
			summary:
				'Florida requires the driver of a vehicle overtaking a bicycle, other nonmotorized vehicle, or electric bicycle occupying the same travel lane or a non-separated bicycle lane to pass at a safe distance of not less than three feet, or remain at a safe distance behind until at least three feet of clearance can be provided (§ 316.083(1), (4)).'
		}),
		{
			usesCurrentLegislatureSource: false,
			placesSameLaneAndWaitBehindInSubsection2: false,
			placesBicycleLaneInSubsection3WithoutWaitBehind: false,
			placesSeparatedBikeLaneExceptionInSubsection4: false
		}
	);

	const indiana = resolveLawJurisdiction('IN');
	assert.ok(indiana);
	assert.equal(indiana.sourceUrl, 'https://iga.in.gov/laws/2026/ic/titles/9#9-21-8-5');

	const idaho = resolveLawJurisdiction('ID');
	assert.ok(idaho);
	assert.match(idaho.statute, /49-632/);
	assert.match(idaho.statute, /49-714/);
	assert.match(idaho.summary, /49-714\(1\)/);

	const iowa = resolveLawJurisdiction('IA');
	assert.ok(iowa);
	assert.match(iowa.statute, /321\.299/);
	assert.match(iowa.statute, /321\.281/);
	assert.match(iowa.statute, /321\.234/);
	assert.match(iowa.summary, /steer(?:ing)? a motor vehicle unreasonably close/i);
});

test('Utah Code § 41-6a-706.5 summary distinguishes qualifying mental states and protected vulnerable-user categories', () => {
	/**
	 * Evaluates whether a candidate Utah § 41-6a-706.5 summary preserves the
	 * statutory mens rea and vulnerable-user definition without broadening scope.
	 *
	 * @param {string} summaryText
	 */
	function evaluateUtahStatutorySummary(summaryText) {
		const text = String(summaryText ?? '');
		const threeFootOperationMentions = [
			...text.matchAll(/operat(?:e|es|ing) a motor vehicle within three feet/gi)
		];
		const allMentionsQualifiedByMensRea =
			threeFootOperationMentions.length > 0 &&
			threeFootOperationMentions.every((match) => {
				const prefix = text.slice(Math.max(0, (match.index ?? 0) - 45), match.index ?? 0);
				return /knowingly,\s*intentionally,\s*or\s*recklessly\s+$/i.test(prefix);
			});

		const hasBroadenedMentalStateOrDuty =
			/\b(?:forbids operating a motor vehicle within three feet|requiring drivers to leave at least three feet|requires (?:drivers|a vehicle) to (?:leave|pass)|strict[- ]liability|regardless of intent|negligent(?:ly)?|careless(?:ly)?)\b/i.test(
				text
			);

		const requiredProtectedCategories = [
			/\bpedestrian\b/i,
			/\bwork upon a highway\b/i,
			/\butilities facilities along a highway\b/i,
			/\bemergency services within the right-of-way of a highway\b/i,
			/\bperson riding an animal\b/i,
			/\bfarm tractor or implement of husbandry without an enclosed shell\b/i,
			/\bskateboard\b/i,
			/\broller skates\b/i,
			/\bin-line skates\b/i,
			/\bbicycle\b/i,
			/\belectric assisted bicycle\b/i,
			/\belectric personal assistive mobility device\b/i,
			/\bhigh power electric device\b/i,
			/\bmoped\b/i,
			/\bmotor assisted scooter\b/i,
			/\bmotorcycle\b/i,
			/\bmanual wheelchair\b/i,
			/\bgolf cart\b/i
		];
		const hasAllProtectedCategories = requiredProtectedCategories.every((pattern) =>
			pattern.test(text)
		);

		const wheelchairMentions = [...text.matchAll(/\b([a-z-]+)\s+wheelchair\b/gi)];
		const onlyManualWheelchair =
			wheelchairMentions.length > 0 &&
			wheelchairMentions.every((m) => m[1].toLowerCase() === 'manual');

		const tractorMentions = [
			...text.matchAll(/\bfarm tractor or implement of husbandry([^,.;)]*)/gi)
		];
		const onlyUnenclosedTractor =
			tractorMentions.length > 0 &&
			tractorMentions.every((m) => /without an enclosed shell/i.test(m[1]));

		const hasUnstatutoryCategoryBroadening =
			/\b(?:moving bicycle|all road users|any road user|all vehicles|any vehicle|passenger car|enclosed cab|motorized wheelchair|power wheelchair)\b/i.test(
				text
			);

		return {
			qualifyingMentalState: allMentionsQualifiedByMensRea && !hasBroadenedMentalStateOrDuty,
			protectedUserScope:
				/\bvulnerable user of a highway\b/i.test(text) &&
				hasAllProtectedCategories &&
				onlyManualWheelchair &&
				onlyUnenclosedTractor &&
				!hasUnstatutoryCategoryBroadening
		};
	}

	const utah = resolveLawJurisdiction('UT');
	assert.ok(utah);
	assert.deepEqual(evaluateUtahStatutorySummary(utah.summary), {
		qualifyingMentalState: true,
		protectedUserScope: true
	});

	// Regression checks: previously broadened or misqualified summaries must be rejected
	assert.equal(
		evaluateUtahStatutorySummary(
			'Utah Code § 41-6a-706.5 forbids operating a motor vehicle within three feet of a moving bicycle, requiring drivers to leave at least three feet of clearance when passing.'
		).qualifyingMentalState,
		false,
		'rejects unqualified strict-liability prohibition and broadened passing duty'
	);
	assert.equal(
		evaluateUtahStatutorySummary(
			utah.summary.replace(
				'knowingly, intentionally, or recklessly',
				'knowingly, intentionally, recklessly, or negligently'
			)
		).qualifyingMentalState,
		false,
		'rejects non-statutory negligence mental-state broadening'
	);
	assert.equal(
		evaluateUtahStatutorySummary(utah.summary.replace('manual wheelchair', 'motorized wheelchair'))
			.protectedUserScope,
		false,
		'distinguishes manual wheelchair from motorized wheelchair'
	);
	assert.equal(
		evaluateUtahStatutorySummary(utah.summary.replace(' without an enclosed shell', ''))
			.protectedUserScope,
		false,
		'distinguishes unenclosed farm tractor/implement of husbandry from enclosed-shell equipment'
	);
	assert.equal(
		evaluateUtahStatutorySummary(`${utah.summary} Applies to all road users.`).protectedUserScope,
		false,
		'rejects broadening beyond statutory vulnerable-user categories'
	);

	assert.equal(
		evaluateUtahStatutorySummary(utah.summary.replace('manual wheelchair', 'power wheelchair'))
			.protectedUserScope,
		false,
		'distinguishes manual wheelchair from power wheelchair'
	);

	// Directory search distinguishes qualifying mental states and protected categories for UT
	for (const qualifyingQuery of [
		'Utah knowingly, intentionally, or recklessly',
		'Utah vulnerable user of a highway',
		'Utah manual wheelchair',
		'Utah electric assisted bicycle',
		'Utah without an enclosed shell',
		'Utah riding an animal',
		'Utah golf cart'
	]) {
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: qualifyingQuery });
		assert.equal(
			matches.some((law) => law.stateCode === 'UT'),
			true,
			`matches UT for statutory qualifier "${qualifyingQuery}"`
		);
	}

	for (const nonQualifyingQuery of [
		'Utah negligently',
		'Utah carelessly',
		'Utah strict liability',
		'Utah motorized wheelchair',
		'Utah enclosed cab',
		'Utah passenger car',
		'Utah all road users'
	]) {
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: nonQualifyingQuery });
		assert.equal(
			matches.some((law) => law.stateCode === 'UT'),
			false,
			`excludes UT for non-statutory qualifier "${nonQualifyingQuery}"`
		);
	}
});

test('filterAndRankThreeFeetLaws matches all 51 postal codes cleanly and ranks state names first', () => {
	const fiftyOneJurisdictions = US_STATE_OPTIONS.filter((item) => item.code !== 'PR');
	assert.equal(fiftyOneJurisdictions.length, 51);

	for (const { code, name } of fiftyOneJurisdictions) {
		const upperMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: code });
		assert.equal(upperMatches.length, 1, `postal code ${code} isolates ${name}`);
		assert.equal(upperMatches[0].state, name);
		assert.equal(upperMatches[0].stateCode, code);

		const lowerMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
			query: code.toLowerCase()
		});
		assert.equal(lowerMatches.length, 1, `lowercase ${code.toLowerCase()} isolates ${name}`);
		assert.equal(lowerMatches[0].state, name);
	}

	const dcPunctuated = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'D.C.' });
	assert.equal(dcPunctuated.length, 1);
	assert.equal(dcPunctuated[0].stateCode, 'DC');

	const virginiaMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'Virginia' });
	assert.equal(virginiaMatches[0].state, 'Virginia');
	assert.ok(virginiaMatches.some((law) => law.state === 'West Virginia'));

	const kansasMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'Kansas' });
	assert.equal(kansasMatches[0].state, 'Kansas');
	assert.ok(kansasMatches.some((law) => law.state === 'Arkansas'));

	const parsedStateParam = parseLawDirectoryUrlState('?state=UT');
	assert.equal(parsedStateParam.query, 'UT');
	assert.equal(parsedStateParam.expandedSlug, 'utah');
	assert.equal(parsedStateParam.scrollTargetSlug, 'utah');

	const parsedHash = parseLawDirectoryUrlState('', '#utah');
	assert.equal(parsedHash.query, '');
	assert.equal(parsedHash.expandedSlug, 'utah');
	assert.equal(parsedHash.scrollTargetSlug, 'utah');

	const syncedSingle = applyLawDirectoryUrlState('https://3fp.org/learn/safe-passing-laws', {
		query: 'ut',
		filter: 'all'
	});
	assert.equal(syncedSingle.toString(), 'https://3fp.org/learn/safe-passing-laws?state=UT#utah');

	const syncedKeyword = applyLawDirectoryUrlState('https://3fp.org/learn/safe-passing-laws', {
		query: '4 feet',
		filter: 'rule'
	});
	assert.equal(
		syncedKeyword.toString(),
		'https://3fp.org/learn/safe-passing-laws?filter=rule&q=4+feet'
	);

	// State-law and code-law queries resolve all 51 US jurisdictions cleanly
	for (const { code, name } of fiftyOneJurisdictions) {
		const stateLawMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: `${name} law` });
		assert.ok(stateLawMatches.length >= 1, `matches "${name} law"`);
		assert.equal(stateLawMatches[0].stateCode, code, `ranks ${code} first for "${name} law"`);

		const codeLawMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: `${code} law` });
		assert.equal(codeLawMatches.length, 1, `isolates ${code} for "${code} law"`);
		assert.equal(codeLawMatches[0].stateCode, code);
	}
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'Utah law' }).map((law) => law.stateCode),
		['UT']
	);
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'D.C. law' }).map((law) => law.stateCode),
		['DC']
	);

	// Structured passing buffers avoid enactment-year/statute false positives and speed increments
	for (const fourFootQuery of ['4 feet', '4 foot', '4-foot', '4ft', 'four feet', 'four-foot']) {
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: fourFootQuery });
		assert.deepEqual(
			matches.map((law) => law.stateCode),
			['MA', 'NJ', 'PA', 'VT', 'NC'],
			`structured 4-foot clearance matches for "${fourFootQuery}"`
		);
	}
	for (const thresholdQuery of ['4ft+', '4+ feet', '4-foot+']) {
		const matches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: thresholdQuery });
		assert.deepEqual(
			matches.map((law) => law.stateCode),
			['MA', 'NJ', 'PA', 'SD', 'VT'],
			`4ft+ threshold matches for "${thresholdQuery}"`
		);
	}
	assert.equal(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: '3-foot' }).length,
		35,
		'3-foot matches all 35 jurisdictions with a 3-foot statutory tier'
	);
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: '1 foot' }),
		[],
		'ignores +1 foot per 10 mph speed increment in New Hampshire'
	);
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: '2 feet' }).map((law) => law.stateCode),
		['NC'],
		'matches North Carolina 2-foot rule without Alabama shoulder distance false positive'
	);

	// e-bike / ebike normalization
	for (const ebikeQuery of ['e-bike', 'ebike', 'e-bikes']) {
		assert.deepEqual(
			filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: ebikeQuery }).map(
				(law) => law.stateCode
			),
			['CT', 'FL', 'IN', 'NV', 'NJ', 'OH', 'UT', 'VA', 'WY']
		);
	}

	// City, ST / City, State lookup and omission of unverified 5-digit ZIP lookup
	assert.equal(resolveLawJurisdiction('Tempe, AZ')?.stateCode, 'AZ');
	assert.equal(resolveLawJurisdiction('Tempe, Arizona')?.stateCode, 'AZ');
	assert.equal(resolveLawJurisdiction('Washington, D.C.')?.stateCode, 'DC');
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'Tempe, AZ' }).map((law) => law.stateCode),
		['AZ']
	);
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: '21760' }).map((law) => law.stateCode),
		['CA'],
		'matches California Vehicle Code § 21760 without guessing a state from a 3-digit ZIP prefix'
	);
	for (const zipQuery of ['06390', '42223', '85281', '00601', '96799']) {
		assert.equal(resolveLawJurisdiction(zipQuery), null, `omits ZIP lookup for ${zipQuery}`);
		assert.deepEqual(
			filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: zipQuery }),
			[],
			`does not guess a jurisdiction for 5-digit ZIP ${zipQuery}`
		);
	}

	// Higher-standard / 4ft+ directory filter normalization
	assert.equal(normalizeLawDirectoryFilter('higher-standard'), 'higher-standard');
	assert.equal(normalizeLawDirectoryFilter('4ft+'), 'higher-standard');
	assert.deepEqual(
		filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { filter: '4ft+' }).map((law) => law.stateCode),
		['MA', 'NJ', 'PA', 'SD', 'VT']
	);
});
