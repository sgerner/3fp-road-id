import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	MIGRATION_FILENAME_PATTERN,
	checkSupabaseMigrations,
	parseArgs,
	parseUtcTimestamp14,
	resolveBaseRef,
	runCli
} from '../../../scripts/check-supabase-migrations.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/check-supabase-migrations.mjs');
const FIXED_NOW = new Date('2026-11-28T18:30:00Z');

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	}).trim();
}

/**
 * @param {string} dir
 */
function configureGitIdentity(dir) {
	git(dir, ['config', 'user.name', 'Test Runner']);
	git(dir, ['config', 'user.email', 'test@example.com']);
	git(dir, ['config', 'commit.gpgsign', 'false']);
}

/**
 * @param {string} repoDir
 * @param {string} fileName
 * @param {string} sql
 */
function writeMigration(repoDir, fileName, sql) {
	const migrationsDir = path.join(repoDir, 'supabase/migrations');
	fs.mkdirSync(migrationsDir, { recursive: true });
	fs.writeFileSync(path.join(migrationsDir, fileName), sql, 'utf8');
}

/**
 * Creates a bare origin repo and a working clone initialized on `main` with two baseline migrations.
 * @param {import('node:test').TestContext} t
 */
function createMigrationFixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'supabase-migrations-check-'));
	t.after(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	const originDir = path.join(root, 'origin.git');
	const workDir = path.join(root, 'work');
	git(root, ['init', '--bare', '--initial-branch=main', originDir]);
	git(root, ['clone', originDir, workDir]);
	configureGitIdentity(workDir);
	git(workDir, ['checkout', '-B', 'main']);

	writeMigration(
		workDir,
		'20261120120000_create_initial_tables.sql',
		'create table public.items (id uuid primary key);\n'
	);
	writeMigration(
		workDir,
		'20261124041500_add_item_status.sql',
		'alter table public.items add column status text;\n'
	);
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Initial baseline migrations']);
	git(workDir, ['push', '-u', 'origin', 'main']);

	return { root, originDir, workDir };
}

test('repository baseline passes check-supabase-migrations in under one second', () => {
	assert.equal(MIGRATION_FILENAME_PATTERN.test('20261126000000_valid_name_1.sql'), true);
	assert.equal(MIGRATION_FILENAME_PATTERN.test('20261126000000_InvalidCaps.sql'), false);

	// CI `tests` checks out `refs/remotes/pull/<n>/merge` (or a release tag) shallowly without
	// fetching `origin/main` or `main`; fall back to `HEAD` there while using the default base ref
	// whenever present.
	const defaultBase = resolveBaseRef({ cwd: REPO_ROOT, env: process.env });
	const baseRef = defaultBase.ok ? defaultBase.ref : 'HEAD';

	const start = performance.now();
	const result = checkSupabaseMigrations({ cwd: REPO_ROOT, baseRef, env: process.env });
	const elapsedMs = performance.now() - start;

	assert.equal(result.ok, true, result.errors.join('\n'));
	assert.ok(result.migrationCount >= 180);
	assert.ok(elapsedMs < 1000, `Expected <1000ms, took ${elapsedMs.toFixed(1)}ms`);
});

test('parseArgs validates --base-ref forms and rejects invalid flags', () => {
	assert.deepEqual(parseArgs([]), { ok: true, value: {} });
	assert.deepEqual(parseArgs(['--base-ref', 'origin/main']), {
		ok: true,
		value: { baseRef: 'origin/main' }
	});
	assert.deepEqual(parseArgs(['--base-ref=main']), {
		ok: true,
		value: { baseRef: 'main' }
	});

	assert.equal(parseArgs(['--base-ref']).ok, false);
	assert.equal(parseArgs(['--base-ref=']).ok, false);
	assert.equal(parseArgs(['--base-ref', '--other']).ok, false);
	assert.equal(parseArgs(['--base-ref=-bad']).ok, false);
	assert.equal(parseArgs(['--unexpected']).ok, false);
});

test('resolveBaseRef follows priority order and fails closed when refs are missing', (t) => {
	const { root, workDir } = createMigrationFixture(t);

	git(workDir, ['checkout', '-b', 'release']);
	writeMigration(workDir, '20261125000000_release_only.sql', 'select 1;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Release migration']);
	git(workDir, ['push', '-u', 'origin', 'release']);
	git(workDir, ['checkout', 'main']);

	const explicit = resolveBaseRef({
		cwd: workDir,
		baseRef: 'origin/release',
		env: { GITHUB_BASE_REF: 'main' }
	});
	assert.equal(explicit.ok, true);
	if (explicit.ok) {
		assert.equal(explicit.ref, 'origin/release');
	}

	const missingExplicit = resolveBaseRef({
		cwd: workDir,
		baseRef: 'origin/does-not-exist',
		env: { GITHUB_BASE_REF: 'main' }
	});
	assert.equal(missingExplicit.ok, false);

	const fromGithubEnv = resolveBaseRef({
		cwd: workDir,
		env: { GITHUB_BASE_REF: 'release' }
	});
	assert.equal(fromGithubEnv.ok, true);
	if (fromGithubEnv.ok) {
		assert.equal(fromGithubEnv.ref, 'origin/release');
	}

	const fromOriginMain = resolveBaseRef({ cwd: workDir, env: {} });
	assert.equal(fromOriginMain.ok, true);
	if (fromOriginMain.ok) {
		assert.equal(fromOriginMain.ref, 'origin/main');
	}

	git(workDir, ['remote', 'remove', 'origin']);
	const fromLocalMain = resolveBaseRef({ cwd: workDir, env: {} });
	assert.equal(fromLocalMain.ok, true);
	if (fromLocalMain.ok) {
		assert.equal(fromLocalMain.ref, 'main');
	}

	git(workDir, ['checkout', '--detach', 'HEAD']);
	git(workDir, ['branch', '-D', 'main', 'release']);
	const missingAll = resolveBaseRef({ cwd: workDir, env: { GITHUB_BASE_REF: 'main' } });
	assert.equal(missingAll.ok, false);
	if (!missingAll.ok) {
		assert.match(missingAll.error, /could not resolve a base ref/);
	}

	const nonGitDir = path.join(root, 'not-a-repo');
	fs.mkdirSync(nonGitDir, { recursive: true });
	const nonGitResult = checkSupabaseMigrations({ cwd: nonGitDir, env: {} });
	assert.equal(nonGitResult.ok, false);
	assert.match(nonGitResult.errors[0] ?? '', /not inside a Git repository/);
});

test('accepts valid monotonic migration additions on a branch and in the working tree', (t) => {
	const { workDir } = createMigrationFixture(t);
	git(workDir, ['checkout', '-b', 'feat/add-monotonic-migrations']);

	writeMigration(workDir, '20261126010000_first_addition.sql', 'select 1;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Add first monotonic migration']);

	// Also add an untracked monotonic file in the working tree
	writeMigration(workDir, '20261126020000_second_untracked_addition.sql', 'select 2;\n');

	/** @type {string[]} */
	const stdoutLines = [];
	const exitCode = runCli([], {
		cwd: workDir,
		env: {},
		now: FIXED_NOW,
		stdout: (line) => stdoutLines.push(line),
		stderr: () => {}
	});

	assert.equal(exitCode, 0);
	assert.match(stdoutLines[0] ?? '', /2 new after origin\/main/);
});

test('rejects stale or equal migration prefixes on branches, working tree, and after merging main', (t) => {
	const { originDir, root, workDir } = createMigrationFixture(t);

	// Branch off main at 20261124041500
	git(workDir, ['checkout', '-b', 'feat/stale-migration']);
	writeMigration(workDir, '20261125000000_branch_migration.sql', 'select 1;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Add migration before main advances']);

	// Concurrent PR advances origin/main to 20261126000000
	const concurrentDir = path.join(root, 'concurrent');
	git(root, ['clone', originDir, concurrentDir]);
	configureGitIdentity(concurrentDir);
	writeMigration(concurrentDir, '20261126000000_concurrent_main_migration.sql', 'select 2;\n');
	git(concurrentDir, ['add', '.']);
	git(concurrentDir, ['commit', '-m', 'Advance main migration tip']);
	git(concurrentDir, ['push', 'origin', 'main']);

	// Fetch updated origin/main into workDir (without merging yet)
	git(workDir, ['fetch', 'origin', 'main']);

	const beforeMerge = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(beforeMerge.ok, false);
	assert.equal(beforeMerge.errors.length, 1);
	assert.match(
		beforeMerge.errors[0] ?? '',
		/Out-of-order migration "supabase\/migrations\/20261125000000_branch_migration\.sql": version 20261125000000 must be strictly greater than 20261126000000/
	);
	assert.match(
		beforeMerge.errors[0] ?? '',
		/git mv supabase\/migrations\/20261125000000_branch_migration\.sql supabase\/migrations\/20261128183000_branch_migration\.sql/
	);

	// Merge origin/main into the feature branch (reproducing PR #121) — still rejected
	git(workDir, ['merge', '--no-edit', 'origin/main']);
	const afterMerge = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(afterMerge.ok, false);
	assert.match(afterMerge.errors[0] ?? '', /Out-of-order migration/);

	// Untracked migration with equal prefix on main is also rejected
	git(workDir, ['checkout', 'main']);
	git(workDir, ['pull', '--ff-only', 'origin', 'main']);
	writeMigration(workDir, '20261126000000_equal_version_untracked.sql', 'select 3;\n');

	const equalPrefixResult = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(equalPrefixResult.ok, false);
	assert.ok(
		equalPrefixResult.errors.some((err) => /Duplicate 14-digit migration version/.test(err))
	);
	assert.ok(equalPrefixResult.errors.some((err) => /Out-of-order migration/.test(err)));
});

test('allows a diverged branch behind origin/main when it makes no migration changes', (t) => {
	const { originDir, root, workDir } = createMigrationFixture(t);

	git(workDir, ['checkout', '-b', 'feat/ui-only']);
	fs.writeFileSync(path.join(workDir, 'README.md'), '# UI change\n', 'utf8');
	git(workDir, ['add', 'README.md']);
	git(workDir, ['commit', '-m', 'Non-migration change']);

	const concurrentDir = path.join(root, 'concurrent-main');
	git(root, ['clone', originDir, concurrentDir]);
	configureGitIdentity(concurrentDir);
	writeMigration(concurrentDir, '20261126000000_newer_main.sql', 'select 1;\n');
	git(concurrentDir, ['add', '.']);
	git(concurrentDir, ['commit', '-m', 'New migration on main']);
	git(concurrentDir, ['push', 'origin', 'main']);

	git(workDir, ['fetch', 'origin', 'main']);
	const result = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(result.ok, true, result.errors.join('\n'));
	assert.deepEqual(result.addedFiles, []);
});

test('rejects invalid filenames, subdirectories, and duplicate 14-digit prefixes', (t) => {
	const { workDir } = createMigrationFixture(t);
	git(workDir, ['checkout', '-b', 'feat/bad-names']);

	writeMigration(workDir, '20261127000000_InvalidCaps.sql', 'select 1;\n');
	writeMigration(workDir, '20261127_short_prefix.sql', 'select 1;\n');
	writeMigration(workDir, '20261128010000_first_valid.sql', 'select 1;\n');
	writeMigration(workDir, '20261128010000_second_collide.sql', 'select 2;\n');
	fs.mkdirSync(path.join(workDir, 'supabase/migrations/nested'), { recursive: true });

	const result = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some((err) => /Invalid migration entry.*nested/.test(err)));
	assert.ok(
		result.errors.some((err) =>
			/Invalid migration filename.*20261127000000_InvalidCaps\.sql/.test(err)
		)
	);
	assert.ok(
		result.errors.some((err) => /Invalid migration filename.*20261127_short_prefix\.sql/.test(err))
	);
	assert.ok(
		result.errors.some((err) => /Duplicate 14-digit migration version "20261128010000"/.test(err))
	);
});

test('validates 14-digit UTC calendar timestamps and rejects non-round-tripping dates and times', (t) => {
	assert.equal(parseUtcTimestamp14('20261128183000')?.toISOString(), '2026-11-28T18:30:00.000Z');
	assert.equal(parseUtcTimestamp14('20280229235959')?.toISOString(), '2028-02-29T23:59:59.000Z');
	assert.equal(parseUtcTimestamp14('20000229000000')?.toISOString(), '2000-02-29T00:00:00.000Z');

	for (const invalidVersion of [
		'20260001000000', // month 00
		'20261301000000', // month 13
		'20260100000000', // day 00
		'20260132000000', // Jan 32
		'20260431000000', // Apr 31
		'20261131000000', // Nov 31
		'20260229000000', // non-leap Feb 29
		'21000229000000', // century non-leap Feb 29
		'20261128240000', // hour 24
		'20261128250000', // hour 25
		'20261128126000', // minute 60
		'20261128120060', // second 60
		'00990101000000', // two-digit Date.UTC rollover year
		'20261128', // short
		'2026112812000a' // non-digit
	]) {
		assert.equal(parseUtcTimestamp14(invalidVersion), null, `Expected ${invalidVersion} to fail`);
	}

	const { workDir } = createMigrationFixture(t);
	git(workDir, ['checkout', '-b', 'feat/invalid-timestamps']);

	const invalidFiles = [
		'20260015000000_zero_month.sql',
		'20260229000000_non_leap_feb_29.sql',
		'20261128120060_bad_second.sql',
		'20261128126000_bad_minute.sql',
		'20261128240000_bad_hour.sql',
		'20261131000000_nov_31.sql',
		'20261301000000_add_table.sql'
	];
	for (const fileName of invalidFiles) {
		writeMigration(workDir, fileName, 'select 1;\n');
	}
	writeMigration(workDir, '20280229235959_valid_leap_day.sql', 'select 1;\n');

	/** @type {string[]} */
	const stderrLines = [];
	const exitCode = runCli([], {
		cwd: workDir,
		env: {},
		now: FIXED_NOW,
		stdout: () => {},
		stderr: (line) => stderrLines.push(line)
	});
	assert.equal(exitCode, 1);

	const result = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(result.ok, false);
	assert.equal(result.errors.length, invalidFiles.length);
	for (const fileName of invalidFiles) {
		const version = fileName.slice(0, 14);
		assert.ok(
			result.errors.some(
				(err) =>
					err.includes(`Invalid migration timestamp "${version}"`) &&
					err.includes(`supabase/migrations/${fileName}`)
			),
			`Expected invalid timestamp error for ${fileName}, got: ${result.errors.join('\n')}`
		);
	}
	assert.ok(
		stderrLines.some((line) => line.includes('20261301000000_add_table.sql')),
		`Expected CLI stderr to mention 20261301000000_add_table.sql`
	);

	// Removing all invalid-timestamp files leaves the valid leap-day migration passing
	for (const fileName of invalidFiles) {
		fs.unlinkSync(path.join(workDir, 'supabase/migrations', fileName));
	}
	const validAfterCleanup = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(validAfterCleanup.ok, true, validAfterCleanup.errors.join('\n'));
	assert.deepEqual(validAfterCleanup.addedFiles, ['20280229235959_valid_leap_day.sql']);
});

test('rejects edits, renames, and deletions of committed base migrations', (t) => {
	const { workDir } = createMigrationFixture(t);

	// 1. Edit existing migration in working tree
	git(workDir, ['checkout', '-b', 'feat/edit-base']);
	writeMigration(workDir, '20261124041500_add_item_status.sql', '-- mutated\nselect 1;\n');
	const editedResult = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(editedResult.ok, false);
	assert.match(
		editedResult.errors[0] ?? '',
		/Edited committed migration "supabase\/migrations\/20261124041500_add_item_status\.sql"/
	);
	git(workDir, ['checkout', '--', 'supabase/migrations/20261124041500_add_item_status.sql']);

	// 2. Rename existing migration to a newer timestamp
	git(workDir, [
		'mv',
		'supabase/migrations/20261124041500_add_item_status.sql',
		'supabase/migrations/20261128000000_add_item_status.sql'
	]);
	const renamedResult = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(renamedResult.ok, false);
	assert.equal(renamedResult.errors.length, 1);
	assert.match(
		renamedResult.errors[0] ?? '',
		/Renamed committed migration "supabase\/migrations\/20261124041500_add_item_status\.sql" -> "supabase\/migrations\/20261128000000_add_item_status\.sql"/
	);
	git(workDir, ['reset', '--hard', 'HEAD']);

	// 3. Delete existing migration
	fs.unlinkSync(path.join(workDir, 'supabase/migrations/20261120120000_create_initial_tables.sql'));
	const deletedResult = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(deletedResult.ok, false);
	assert.match(
		deletedResult.errors[0] ?? '',
		/Deleted committed migration "supabase\/migrations\/20261120120000_create_initial_tables\.sql"/
	);
});

test('handles shallow PR checkouts (--depth=1) via CLI subprocess with GITHUB_BASE_REF', (t) => {
	const { originDir, root, workDir } = createMigrationFixture(t);
	const originUrl = pathToFileURLString(originDir);

	// Advance origin/main by another commit so shallow depth=1 truncates ancestry
	writeMigration(workDir, '20261126000000_main_tip.sql', 'select 10;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Main tip 20261126000000']);
	git(workDir, ['push', 'origin', 'main']);

	// Create a valid PR branch pushed to origin
	git(workDir, ['checkout', '-b', 'pr-valid']);
	writeMigration(workDir, '20261127050000_pr_valid_addition.sql', 'select 11;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Valid PR migration']);
	git(workDir, ['push', '-u', 'origin', 'pr-valid']);
	const validPrSha = git(workDir, ['rev-parse', 'HEAD']);

	// Create a stale PR branch pushed to origin
	git(workDir, ['checkout', 'main']);
	git(workDir, ['checkout', '-b', 'pr-stale']);
	writeMigration(workDir, '20261125090000_pr_stale_addition.sql', 'select 12;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Stale PR migration']);
	git(workDir, ['push', '-u', 'origin', 'pr-stale']);
	const stalePrSha = git(workDir, ['rev-parse', 'HEAD']);

	// Simulate CI shallow detached PR checkout for valid PR (without local main branch)
	const shallowValidDir = createDetachedShallowCheckout(
		root,
		'shallow-valid',
		originUrl,
		validPrSha
	);

	// Before fetching origin/main, must fail closed without --base-ref
	const missingBaseRun = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: shallowValidDir,
		encoding: 'utf8',
		env: { PATH: process.env.PATH, GITHUB_BASE_REF: 'main' }
	});
	assert.equal(missingBaseRun.status, 1);
	assert.match(missingBaseRun.stderr, /could not resolve a base ref/);

	// Explicit baseRef HEAD validates filename/prefix/blob invariants on detached shallow checkouts
	const detachedHeadResult = checkSupabaseMigrations({
		cwd: shallowValidDir,
		baseRef: 'HEAD',
		env: { GITHUB_BASE_REF: 'main' }
	});
	assert.equal(detachedHeadResult.ok, true, detachedHeadResult.errors.join('\n'));

	// Shallow fetch origin/main exactly as .github/workflows/ci.yml does
	git(shallowValidDir, [
		'fetch',
		'--no-tags',
		'--depth=1',
		'origin',
		'+refs/heads/main:refs/remotes/origin/main'
	]);
	assert.equal(git(shallowValidDir, ['rev-parse', '--is-shallow-repository']), 'true');

	const validRun = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: shallowValidDir,
		encoding: 'utf8',
		env: { PATH: process.env.PATH, GITHUB_BASE_REF: 'main' }
	});
	assert.equal(validRun.status, 0, validRun.stderr);
	assert.match(validRun.stdout, /Verified 4 Supabase migrations against origin\/main \(1 new/);

	// Mutating a shallow-base migration in shallowValidDir exits 1
	writeMigration(shallowValidDir, '20261126000000_main_tip.sql', '-- edited in shallow clone\n');
	const mutatedShallowRun = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: shallowValidDir,
		encoding: 'utf8',
		env: { PATH: process.env.PATH, GITHUB_BASE_REF: 'main' }
	});
	assert.equal(mutatedShallowRun.status, 1);
	assert.match(mutatedShallowRun.stderr, /Edited committed migration/);

	// Simulate CI shallow detached PR checkout for stale PR
	const shallowStaleDir = createDetachedShallowCheckout(
		root,
		'shallow-stale',
		originUrl,
		stalePrSha
	);
	git(shallowStaleDir, [
		'fetch',
		'--no-tags',
		'--depth=1',
		'origin',
		'+refs/heads/main:refs/remotes/origin/main'
	]);

	const staleRun = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: shallowStaleDir,
		encoding: 'utf8',
		env: { PATH: process.env.PATH, GITHUB_BASE_REF: 'main' }
	});
	assert.equal(staleRun.status, 1);
	assert.match(
		staleRun.stderr,
		/Out-of-order migration "supabase\/migrations\/20261125090000_pr_stale_addition\.sql"/
	);
	assert.match(
		staleRun.stderr,
		/git mv supabase\/migrations\/20261125090000_pr_stale_addition\.sql/
	);
});

/**
 * @param {string} dirPath
 * @returns {string}
 */
function pathToFileURLString(dirPath) {
	return `file://${dirPath}`;
}

/**
 * Mimics `actions/checkout` shallow detached checkout (`--depth=1` of a single commit SHA).
 * @param {string} root
 * @param {string} name
 * @param {string} originUrl
 * @param {string} commitSha
 * @returns {string}
 */
function createDetachedShallowCheckout(root, name, originUrl, commitSha) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, ['init']);
	git(dir, ['remote', 'add', 'origin', originUrl]);
	git(dir, ['fetch', '--no-tags', '--depth=1', 'origin', commitSha]);
	git(dir, ['checkout', '--detach', 'FETCH_HEAD']);
	return dir;
}
