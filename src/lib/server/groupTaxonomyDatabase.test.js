import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
	buildFacetHybridOrClause,
	computeHybridFacetCounts,
	partitionGroupTypeSelections
} from '#lib/groups/taxonomyClassifier.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

test('PostgREST !inner Social join and hybrid .or() predicates match PostgreSQL search_document and skill_levels_description without URI overflow', async (t) => {
	const dbUrl = process.env.ACCOUNTING_TEST_DATABASE_URL || process.env.SUPABASE_DB_URL || '';
	if (!dbUrl) {
		t.skip(
			'ACCOUNTING_TEST_DATABASE_URL not set; skipping PostgREST hybrid predicate integration test'
		);
		return;
	}

	let supabaseStatus = null;
	try {
		const raw = execFileSync('npx', ['supabase', 'status', '-o', 'json'], {
			cwd: ROOT_DIR,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore']
		});
		supabaseStatus = JSON.parse(raw);
	} catch {
		t.skip(
			'Local Supabase stack is not running; skipping PostgREST hybrid predicate integration test'
		);
		return;
	}

	if (!supabaseStatus?.API_URL || !supabaseStatus?.SERVICE_ROLE_KEY) {
		t.skip('Local Supabase API credentials unavailable');
		return;
	}

	const admin = createClient(supabaseStatus.API_URL, supabaseStatus.SERVICE_ROLE_KEY, {
		auth: { persistSession: false, autoRefreshToken: false }
	});

	/** @type {string[]} */
	const insertedGroupIds = [];
	/** @type {Record<string, number[]>} */
	const insertedTaxonomyIds = {
		group_types: [],
		riding_disciplines: [],
		audience_focuses: [],
		skill_levels: []
	};
	const testPrefix = `hybrid-tax-test-${Date.now()}`;

	try {
		/**
		 * @param {'group_types' | 'riding_disciplines' | 'audience_focuses' | 'skill_levels'} table
		 * @param {string} name
		 * @param {string} slug
		 */
		const ensureTaxonomyOption = async (table, name, slug) => {
			const { data: existing } = await admin
				.from(table)
				.select('id, name')
				.eq('name', name)
				.maybeSingle();
			if (existing) return existing;
			const { data: created, error } = await admin
				.from(table)
				.insert({ name, slug })
				.select('id, name')
				.single();
			assert.equal(error, null, `Failed seeding ${table}.${name}: ${error?.message}`);
			insertedTaxonomyIds[table].push(created.id);
			return created;
		};

		const socialType = await ensureTaxonomyOption('group_types', 'Social', 'social');
		const advocacyType = await ensureTaxonomyOption('group_types', 'Advocacy', 'advocacy');
		const mtbDiscipline = await ensureTaxonomyOption(
			'riding_disciplines',
			'Mountain Biking (MTB)',
			'mountain-biking'
		);
		const womenAudience = await ensureTaxonomyOption(
			'audience_focuses',
			'Women-Only',
			'women-only'
		);
		const beginnerSkill = await ensureTaxonomyOption('skill_levels', 'Beginner', 'beginner');

		const [{ data: groupTypes }, { data: disciplines }, { data: audiences }, { data: skills }] =
			await Promise.all([
				admin.from('group_types').select('id, name').neq('name', 'Bike Shop').order('name'),
				admin.from('riding_disciplines').select('id, name').order('name'),
				admin.from('audience_focuses').select('id, name').order('name'),
				admin.from('skill_levels').select('id, name').order('name')
			]);

		assert.ok(socialType && advocacyType && mtbDiscipline && womenAudience && beginnerSkill);

		const seedClubs = [
			{
				slug: `${testPrefix}-bike-east-bay`,
				name: `${testPrefix} (Oakland) Bike East Bay`,
				tagline: 'Bicycle advocacy organization',
				description: 'Safe streets and protected bike lanes across the East Bay.',
				skill_levels_description: null,
				city: 'Oakland',
				state_region: 'CA',
				country: 'US',
				is_published: true
			},
			{
				slug: `${testPrefix}-207mtb`,
				name: `${testPrefix} 207MTB`,
				tagline: 'Cycling club',
				description: 'Trail stewardship and singletrack rides in Maine.',
				skill_levels_description: 'All skill levels welcome',
				city: 'Portland',
				state_region: 'ME',
				country: 'US',
				is_published: true
			},
			{
				slug: `${testPrefix}-desert-femmes`,
				name: `${testPrefix} Desert Femmes Ride`,
				tagline: 'Women and femme cycling community',
				description: 'Supportive weekly group rides in Phoenix.',
				skill_levels_description: 'Beginner friendly and casual pace',
				city: 'Phoenix',
				state_region: 'Arizona',
				country: 'US',
				is_published: true
			},
			{
				slug: `${testPrefix}-skill-only`,
				name: `${testPrefix} Sunrise Rollers`,
				tagline: 'Morning neighborhood loop',
				description: 'Meet at the plaza at 7am.',
				// Only `skill_levels_description` contains Beginner cues (omitted from search_document!)
				skill_levels_description: 'Beginner riders welcome at a relaxed pace',
				city: 'Tempe',
				state_region: 'AZ',
				country: 'US',
				is_published: true
			}
		];

		const { data: createdGroups, error: insertErr } = await admin
			.from('groups')
			.insert(seedClubs)
			.select(
				'id, slug, name, tagline, description, membership_info, service_area_description, skill_levels_description, city, state_region, country, zip_code, specific_meeting_point_address'
			);
		assert.equal(insertErr, null);
		assert.equal((createdGroups || []).length, 4);
		for (const row of createdGroups || []) {
			insertedGroupIds.push(row.id);
		}

		// Link all 4 clubs ONLY to default `Social` in `group_x_group_types` (simulating unclaimed directory clubs)
		const gxSocialRows = insertedGroupIds.map((group_id) => ({
			group_id,
			group_type_id: socialType.id
		}));
		const { error: linkErr } = await admin.from('group_x_group_types').insert(gxSocialRows);
		assert.equal(linkErr, null);

		// 1. Social filter uses PostgREST `!inner` join with compact URL (no `.in('id', ...)` UUID list)
		const { socialTypeIds, sparseTypeOptions } = partitionGroupTypeSelections(
			[socialType.id],
			groupTypes || []
		);
		assert.deepEqual(socialTypeIds, [socialType.id]);
		assert.deepEqual(sparseTypeOptions, []);

		const socialRes = await admin
			.from('groups')
			.select('id, name, group_x_group_types!inner(group_type_id)', { count: 'exact' })
			.like('slug', `${testPrefix}-%`)
			.eq('group_x_group_types.group_type_id', socialType.id);
		assert.equal(socialRes.error, null);
		assert.equal(socialRes.count, 4);

		// 2. Hybrid `.or(...)` queries match MTB (including alphanumeric 207MTB), Advocacy, Women-Only, and Beginner (via skill_levels_description.ilike)
		const counts = computeHybridFacetCounts({
			groups: createdGroups || [],
			facets: {
				group_types: groupTypes || [],
				riding_disciplines: disciplines || [],
				audience_focuses: audiences || [],
				skill_levels: skills || []
			},
			explicitLinks: {
				group_types: gxSocialRows,
				riding_disciplines: [],
				audience_focuses: [],
				skill_levels: []
			}
		});

		const checks = [
			{
				label: 'Advocacy',
				facet: /** @type {const} */ ('group_types'),
				option: advocacyType,
				expectedSlugSuffix: '-bike-east-bay'
			},
			{
				label: 'Mountain Biking (MTB)',
				facet: /** @type {const} */ ('riding_disciplines'),
				option: mtbDiscipline,
				expectedSlugSuffix: '-207mtb'
			},
			{
				label: 'Women-Only',
				facet: /** @type {const} */ ('audience_focuses'),
				option: womenAudience,
				expectedSlugSuffix: '-desert-femmes'
			},
			{
				label: 'Beginner',
				facet: /** @type {const} */ ('skill_levels'),
				option: beginnerSkill,
				expectedSlugSuffix: '-skill-only'
			}
		];

		for (const check of checks) {
			const orClause = buildFacetHybridOrClause(check.facet, [check.option], []);
			const {
				data: matchedRows,
				error: queryErr,
				count
			} = await admin
				.from('groups')
				.select('id, slug', { count: 'exact' })
				.like('slug', `${testPrefix}-%`)
				.or(orClause);
			assert.equal(queryErr, null, `PostgREST error for ${check.label}: ${queryErr?.message}`);
			assert.equal(
				count,
				counts[check.facet][check.option.id],
				`Expected PostgREST count (${count}) to match cached hybrid count (${counts[check.facet][check.option.id]}) for ${check.label}`
			);
			assert.equal(
				(matchedRows || []).some((row) => row.slug.endsWith(check.expectedSlugSuffix)),
				true,
				`Expected ${check.label} hybrid query to return ${check.expectedSlugSuffix}`
			);
		}
	} finally {
		if (insertedGroupIds.length > 0) {
			await admin.from('groups').delete().in('id', insertedGroupIds);
		}
		for (const [table, ids] of Object.entries(insertedTaxonomyIds)) {
			if (ids.length > 0) {
				await admin.from(table).delete().in('id', ids);
			}
		}
	}
});
