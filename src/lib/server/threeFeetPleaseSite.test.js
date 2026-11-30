import assert from 'node:assert/strict';
import test from 'node:test';
import {
	buildThreeFeetPleaseSite,
	THREE_FEET_PLEASE_COLORS
} from '../microsites/threeFeetPlease.js';
import { US_STATE_OPTIONS } from '../geo/usStates.js';
import {
	applyLawDirectoryUrlState,
	filterAndRankThreeFeetLaws,
	parseLawDirectoryUrlState,
	resolveLawJurisdiction,
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED
} from '../microsites/laws.js';

test('3 Feet Please website preserves the core legacy routes and clear next steps', () => {
	/** @type {any} */
	const config = buildThreeFeetPleaseSite({ group: { name: '3 Feet Please' } });
	assert.deepEqual(
		config.site_pages.map((page) => page.slug),
		['', 'laws', 'safety-tips', 'advocacy', 'get-involved', 'about', 'news']
	);
	assert.ok(config.site_pages.every((page) => page.blocks[0].type === 'hero'));
	assert.ok(config.page_blocks.some((block) => block.button_url === '/safety-tips'));
	assert.ok(config.page_blocks.some((block) => block.button_url === '/advocacy'));
	assert.ok(config.page_blocks.some((block) => block.button_url === 'https://3fp.org'));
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
		['AK', 'https://www.law.cornell.edu/regulations/alaska/13-AAC-02.065'],
		['IA', 'https://www.legis.iowa.gov/docs/code/321.299.pdf'],
		['ME', 'https://legislature.maine.gov/statutes/29-A/title29-Asec2070.html'],
		['MA', 'https://malegislature.gov/Laws/GeneralLaws/PartI/TitleXIV/Chapter90/Section14'],
		['OH', 'https://codes.ohio.gov/ohio-revised-code/section-4511.27'],
		['SC', 'https://www.scstatehouse.gov/code/t56c005']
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
});
