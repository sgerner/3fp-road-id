import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { getUsStateName } from '#lib/geo/usStates.js';
import { filterCityContacts, normalizeCityQuery } from './citySearch.js';

/** @type {Array<{ city: string; state: string; url: string }>} */
const cities = JSON.parse(fs.readFileSync(new URL('./cities.json', import.meta.url), 'utf8'));

/**
 * @param {Array<{ city: string; state: string }>} entries
 * @returns {string[]}
 */
function labels(entries) {
	return entries.map((entry) => `${entry.city}, ${entry.state}`);
}

describe('normalizeCityQuery', () => {
	it('strips diacritics, punctuation, and hyphens while normalizing saint and ft abbreviations', () => {
		assert.equal(normalizeCityQuery('  San José, CA  '), 'san jose ca');
		assert.equal(normalizeCityQuery('Winston-Salem'), 'winston salem');
		assert.equal(normalizeCityQuery('Winston–Salem'), 'winston salem');
		assert.equal(normalizeCityQuery('Ft. Worth'), 'fort worth');
		assert.equal(normalizeCityQuery('Ft Worth'), 'fort worth');
		assert.equal(normalizeCityQuery('Fort Worth'), 'fort worth');
		assert.equal(normalizeCityQuery('St. Louis'), 'st louis');
		assert.equal(normalizeCityQuery('Saint Louis'), 'st louis');
		assert.equal(normalizeCityQuery('Saint Paul'), 'st paul');
		assert.equal(normalizeCityQuery('Washington, D.C.'), 'washington dc');
		assert.equal(normalizeCityQuery(''), '');
		assert.equal(normalizeCityQuery(null), '');
	});
});

describe('filterCityContacts', () => {
	it('returns all cities on empty or whitespace input', () => {
		assert.equal(filterCityContacts(cities, '').length, cities.length);
		assert.equal(filterCityContacts(cities, '   ').length, cities.length);
	});

	it('returns an empty array for unmatched gibberish queries', () => {
		assert.deepEqual(filterCityContacts(cities, 'zzzzzz'), []);
		assert.deepEqual(filterCityContacts(cities, 'Atlantis'), []);
		assert.deepEqual(filterCityContacts(cities, 'Portland, Texas'), []);
	});

	it('matches previously failing hyphenated and Fort abbreviation queries', () => {
		const cases = [
			['Winston Salem', 'Winston-Salem, NC'],
			['Winston-Salem', 'Winston-Salem, NC'],
			['Ft Worth', 'Fort Worth, TX'],
			['Ft. Worth', 'Fort Worth, TX'],
			['Ft Collins', 'Fort Collins, CO'],
			['Ft. Collins', 'Fort Collins, CO'],
			['Ft Wayne', 'Fort Wayne, IN'],
			['Ft. Wayne', 'Fort Wayne, IN']
		];

		for (const [query, expected] of cases) {
			const result = labels(filterCityContacts(cities, query));
			assert.equal(result[0], expected, `Expected "${query}" to match "${expected}" first`);
		}

		const ftAll = labels(filterCityContacts(cities, 'Ft'));
		assert.deepEqual(ftAll, ['Fort Collins, CO', 'Fort Wayne, IN', 'Fort Worth, TX']);
	});

	it('resolves common city aliases and ranks them ahead of incidental substring matches', () => {
		assert.deepEqual(labels(filterCityContacts(cities, 'New York City')), ['New York, NY']);
		assert.deepEqual(labels(filterCityContacts(cities, 'New York City, NY')), ['New York, NY']);
		assert.deepEqual(labels(filterCityContacts(cities, 'NYC')), ['New York, NY']);
		assert.deepEqual(labels(filterCityContacts(cities, 'DC')), ['Washington, DC']);
		assert.deepEqual(labels(filterCityContacts(cities, 'Washington DC')), ['Washington, DC']);
		assert.deepEqual(labels(filterCityContacts(cities, 'Washington, D.C.')), ['Washington, DC']);

		const sfResults = labels(filterCityContacts(cities, 'SF'));
		assert.equal(sfResults[0], 'San Francisco, CA');

		const laResults = labels(filterCityContacts(cities, 'LA'));
		assert.ok(laResults.slice(0, 5).includes('Los Angeles, CA'));
		assert.ok(laResults.includes('Baton Rouge, LA'));
		assert.ok(laResults.includes('New Orleans, LA'));
		assert.equal(laResults.length, 3);
	});

	it('matches standalone partial state prefixes of 3 or more characters for all 51 represented states/DC', () => {
		/** @type {Array<[string, string[]]>} */
		const partialCases = [
			['Oreg', ['Eugene, OR', 'Portland, OR']],
			['Calif', ['Los Angeles, CA', 'San Francisco, CA', 'San Diego, CA']],
			['New Mex', ['Albuquerque, NM']],
			[
				'Colo',
				['Colorado Springs, CO', 'Aurora, CO', 'Boulder, CO', 'Denver, CO', 'Fort Collins, CO']
			],
			['Tex', ['Austin, TX', 'Dallas, TX', 'Fort Worth, TX', 'Houston, TX']],
			['Wash', ['Washington, DC', 'Seattle, WA', 'Spokane, WA']],
			['Mass', ['Boston, MA']],
			['Penn', ['Philadelphia, PA', 'Pittsburgh, PA']],
			['North Car', ['Charlotte, NC', 'Durham, NC', 'Raleigh, NC', 'Winston-Salem, NC']],
			['Dist', ['Washington, DC']]
		];

		for (const [query, expectedSubset] of partialCases) {
			const result = labels(filterCityContacts(cities, query));
			for (const expected of expectedSubset) {
				assert.ok(result.includes(expected), `Expected "${query}" to include "${expected}"`);
			}
		}

		const representedStates = [...new Set(cities.map((entry) => entry.state))];
		assert.equal(representedStates.length, 51);

		for (const stateCode of representedStates) {
			const fullName = getUsStateName(stateCode);
			assert.ok(fullName, `Expected US state name for ${stateCode}`);
			const prefix = fullName.slice(0, 3);
			const result = filterCityContacts(cities, prefix);
			assert.ok(
				result.some((entry) => entry.state === stateCode),
				`Expected 3-char prefix "${prefix}" for ${fullName} (${stateCode}) to match at least one city in ${stateCode}`
			);
		}
	});

	it('matches city plus partial state prefixes of 3 or more characters', () => {
		/** @type {Array<[string, string[]]>} */
		const cases = [
			['Portland, Oreg', ['Portland, OR']],
			['Portland, Oreg.', ['Portland, OR']],
			['Portland, Mai', ['Portland, ME']],
			['Albuquerque, New Mex', ['Albuquerque, NM']],
			['Charleston, South Car', ['Charleston, SC']],
			['Charleston, West Vir', ['Charleston, WV']],
			['Fort Worth, Tex', ['Fort Worth, TX']],
			['Ft. Collins, Colo', ['Fort Collins, CO']],
			['Winston Salem, North Car', ['Winston-Salem, NC']],
			['New York City, New Yor', ['New York, NY']]
		];

		for (const [query, expected] of cases) {
			assert.deepEqual(
				labels(filterCityContacts(cities, query)),
				expected,
				`Expected "${query}" to match ${expected.join(', ')}`
			);
		}
	});

	it('does not trigger partial state prefix matching on 1- or 2-character queries', () => {
		const twoCharNonState = filterCityContacts(cities, 'te');
		assert.ok(
			twoCharNonState.every((entry) => normalizeCityQuery(entry.city).includes('te')),
			'2-letter non-state query "te" should not match Texas or Tennessee by state prefix'
		);

		const oneChar = filterCityContacts(cities, 'z');
		assert.ok(
			oneChar.every((entry) => normalizeCityQuery(entry.city).includes('z')),
			'1-letter query should only match city names'
		);
	});

	it('preserves all passing control queries for exact cities, state codes, St/Saint, and full state names', () => {
		const exactControls = [
			['Phoenix', 'Phoenix, AZ'],
			['Portland, OR', 'Portland, OR'],
			['Portland, ME', 'Portland, ME'],
			['Portland, Oregon', 'Portland, OR'],
			['St Louis', 'St. Louis, MO'],
			['St. Louis', 'St. Louis, MO'],
			['Saint Louis', 'St. Louis, MO'],
			['St Paul', 'Saint Paul, MN'],
			['Saint Paul', 'Saint Paul, MN'],
			['St. Petersburg', 'St. Petersburg, FL'],
			['Saint Petersburg', 'St. Petersburg, FL'],
			['San Jose', 'San Jose, CA'],
			['San José', 'San Jose, CA'],
			['New York', 'New York, NY'],
			['Washington', 'Washington, DC']
		];

		for (const [query, expectedFirst] of exactControls) {
			const result = labels(filterCityContacts(cities, query));
			assert.equal(
				result[0],
				expectedFirst,
				`Expected control query "${query}" to rank "${expectedFirst}" first`
			);
		}

		assert.deepEqual(labels(filterCityContacts(cities, 'OR')), ['Eugene, OR', 'Portland, OR']);
		assert.deepEqual(labels(filterCityContacts(cities, 'Oregon')), ['Eugene, OR', 'Portland, OR']);
		assert.deepEqual(labels(filterCityContacts(cities, 'NY')), ['Buffalo, NY', 'New York, NY']);
		assert.deepEqual(labels(filterCityContacts(cities, 'New York')), [
			'New York, NY',
			'Buffalo, NY'
		]);
		assert.deepEqual(labels(filterCityContacts(cities, 'Washington')), [
			'Washington, DC',
			'Seattle, WA',
			'Spokane, WA'
		]);
		assert.ok(labels(filterCityContacts(cities, 'CA')).includes('Los Angeles, CA'));
		assert.ok(labels(filterCityContacts(cities, 'California')).includes('San Francisco, CA'));
	});
});
