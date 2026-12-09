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
import { withoutCiEventEnv } from './testSupport/ciEventEnv.js';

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
	git(originDir, ['config', 'uploadpack.allowFilter', 'true']);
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
	const defaultBase = resolveBaseRef({ cwd: REPO_ROOT, env: withoutCiEventEnv() });
	const baseRef = defaultBase.ok ? defaultBase.ref : 'HEAD';

	const start = performance.now();
	const result = checkSupabaseMigrations({ cwd: REPO_ROOT, baseRef, env: withoutCiEventEnv() });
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

	const explicitOnPush = resolveBaseRef({
		cwd: workDir,
		baseRef: 'HEAD',
		env: { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: 'not-a-hex-sha' }
	});
	assert.equal(explicitOnPush.ok, true);
	if (explicitOnPush.ok) {
		assert.equal(explicitOnPush.ref, 'HEAD');
	}

	const initialMainSha = git(workDir, ['rev-parse', 'HEAD']);
	writeMigration(workDir, '20261126000000_second_main_commit.sql', 'select 2;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Second main commit']);
	git(workDir, ['push', 'origin', 'main']);

	const fromPushBefore = resolveBaseRef({
		cwd: workDir,
		env: {
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: initialMainSha,
			GITHUB_BASE_REF: ''
		}
	});
	assert.equal(fromPushBefore.ok, true);
	if (fromPushBefore.ok) {
		assert.equal(fromPushBefore.ref, initialMainSha);
		assert.equal(fromPushBefore.sha, initialMainSha);
	}

	for (const zeroSha of ['0'.repeat(40), '0'.repeat(64), '']) {
		const fromPushFallback = resolveBaseRef({
			cwd: workDir,
			env: {
				GITHUB_EVENT_NAME: 'push',
				GITHUB_EVENT_BEFORE: zeroSha
			}
		});
		assert.equal(fromPushFallback.ok, true);
		if (fromPushFallback.ok) {
			assert.equal(fromPushFallback.ref, 'HEAD~1');
			assert.equal(fromPushFallback.sha, initialMainSha);
		}
	}

	for (const malformedBefore of [
		'main',
		'origin/main',
		'HEAD~1',
		'-flag',
		'1234567',
		initialMainSha.toUpperCase(),
		'g'.repeat(40),
		'a'.repeat(50),
		`${initialMainSha} extra`
	]) {
		const badPush = resolveBaseRef({
			cwd: workDir,
			env: {
				GITHUB_EVENT_NAME: 'push',
				GITHUB_EVENT_BEFORE: malformedBefore
			}
		});
		assert.equal(badPush.ok, false, `Expected "${malformedBefore}" to fail`);
		if (!badPush.ok) {
			assert.match(badPush.error, /invalid GITHUB_EVENT_BEFORE/);
		}
	}

	// Verify 64-character SHA-256 commit resolution on push
	const sha256Dir = path.join(root, 'sha256-repo');
	fs.mkdirSync(sha256Dir, { recursive: true });
	git(sha256Dir, ['init', '--object-format=sha256', '--initial-branch=main']);
	configureGitIdentity(sha256Dir);
	writeMigration(sha256Dir, '20261120120000_sha256_init.sql', 'select 1;\n');
	git(sha256Dir, ['add', '.']);
	git(sha256Dir, ['commit', '-m', 'Initial sha256 migration']);
	const sha256Before = git(sha256Dir, ['rev-parse', 'HEAD']);
	assert.equal(sha256Before.length, 64);
	writeMigration(sha256Dir, '20261121120000_sha256_next.sql', 'select 2;\n');
	git(sha256Dir, ['add', '.']);
	git(sha256Dir, ['commit', '-m', 'Next sha256 migration']);

	const resolvedSha256 = resolveBaseRef({
		cwd: sha256Dir,
		env: { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: sha256Before }
	});
	assert.equal(resolvedSha256.ok, true);
	if (resolvedSha256.ok) {
		assert.equal(resolvedSha256.ref, sha256Before);
		assert.equal(resolvedSha256.sha, sha256Before);
	}
	const sha256Check = checkSupabaseMigrations({
		cwd: sha256Dir,
		env: { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: sha256Before },
		now: FIXED_NOW
	});
	assert.equal(sha256Check.ok, true, sha256Check.errors.join('\n'));
	assert.deepEqual(sha256Check.addedFiles, ['20261121120000_sha256_next.sql']);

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
	assert.equal(beforeMerge.errors.length, 2);
	assert.match(
		beforeMerge.errors[0] ?? '',
		/Out-of-order migration "supabase\/migrations\/20261125000000_branch_migration\.sql": version 20261125000000 must be strictly greater than 20261126000000/
	);
	assert.match(
		beforeMerge.errors[0] ?? '',
		/git mv supabase\/migrations\/20261125000000_branch_migration\.sql supabase\/migrations\/20261128183000_branch_migration\.sql/
	);
	assert.match(
		beforeMerge.errors[1] ?? '',
		/Branch modifies supabase\/migrations\/ while behind origin\/main/
	);

	// Merge origin/main into the feature branch (reproducing PR #121) — still rejected for ordering only
	git(workDir, ['merge', '--no-edit', 'origin/main']);
	const afterMerge = checkSupabaseMigrations({ cwd: workDir, env: {}, now: FIXED_NOW });
	assert.equal(afterMerge.ok, false);
	assert.equal(afterMerge.errors.length, 1);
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

	// Shallow fallback (--depth=1 without unshallowing) still works when HEAD has all base migrations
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

test('CI pull_request merge-commit workflow (--filter=blob:none --unshallow) resolves merge-base and enforces all PR checks', (t) => {
	const { originDir, root, workDir } = createMigrationFixture(t);
	const originUrl = pathToFileURLString(originDir);
	const ciWorkflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
	assert.match(
		ciWorkflow,
		/git fetch --no-tags --filter=blob:none --unshallow origin "\+refs\/heads\/\$\{GITHUB_BASE_REF\}:refs\/remotes\/origin\/\$\{GITHUB_BASE_REF\}"/
	);

	// Advance origin/main to M1 (20261126000000) so PRs branching off M0 diverge from M1
	const m0Sha = git(workDir, ['rev-parse', 'HEAD']);
	writeMigration(workDir, '20261126000000_main_m1.sql', 'select 10;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Advance main to M1']);
	git(workDir, ['push', 'origin', 'main']);
	const m1Sha = git(workDir, ['rev-parse', 'HEAD']);

	/**
	 * Synthesizes refs/pull/<id>/merge on origin merging `baseSha` and `prBranch`, then checks it
	 * out detached with `--depth=1` and runs the CI verify blobless unshallow fetch against live `main`.
	 * @param {string} name
	 * @param {string} baseSha
	 * @param {string} prBranch
	 */
	function checkoutPrMergeRefLikeCi(name, baseSha, prBranch) {
		const synthDir = path.join(root, `synth-${name}`);
		git(root, ['clone', originDir, synthDir]);
		configureGitIdentity(synthDir);
		git(synthDir, ['checkout', '--detach', baseSha]);
		git(synthDir, ['merge', '--no-ff', '--no-edit', `origin/${prBranch}`]);
		const mergeCommitSha = git(synthDir, ['rev-parse', 'HEAD']);
		git(synthDir, ['push', 'origin', `${mergeCommitSha}:refs/pull/${name}/merge`]);

		const ciDir = createDetachedShallowCheckout(root, `ci-${name}`, originUrl, mergeCommitSha);
		assert.equal(git(ciDir, ['rev-parse', '--is-shallow-repository']), 'true');
		git(ciDir, [
			'fetch',
			'--no-tags',
			'--filter=blob:none',
			'--unshallow',
			'origin',
			'+refs/heads/main:refs/remotes/origin/main'
		]);
		assert.equal(git(ciDir, ['rev-parse', '--is-shallow-repository']), 'false');
		return { ciDir, mergeCommitSha };
	}

	// 1. Unrelated UI PR whose refs/pull/<n>/merge was synthesized at M1 while live origin/main advanced to M2
	git(workDir, ['checkout', '-b', 'pr-ui', m0Sha]);
	fs.writeFileSync(path.join(workDir, 'README.md'), '# UI PR\n', 'utf8');
	git(workDir, ['add', 'README.md']);
	git(workDir, ['commit', '-m', 'UI only change']);
	git(workDir, ['push', '-u', 'origin', 'pr-ui']);

	// Advance live origin/main to M2 (20261127000000) after M1
	git(workDir, ['checkout', 'main']);
	writeMigration(workDir, '20261127000000_main_m2.sql', 'select 20;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Concurrent main M2 migration']);
	git(workDir, ['push', 'origin', 'main']);
	const m2Sha = git(workDir, ['rev-parse', 'HEAD']);

	const uiPr = checkoutPrMergeRefLikeCi('ui', m1Sha, 'pr-ui');
	const uiResult = checkSupabaseMigrations({
		cwd: uiPr.ciDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(uiResult.ok, true, uiResult.errors.join('\n'));
	assert.equal(uiResult.headSha, uiPr.mergeCommitSha);
	assert.equal(uiResult.baseSha, m2Sha);
	assert.equal(uiResult.mergeBaseSha, m1Sha);
	assert.equal(uiResult.anchorRef, 'merge-base(origin/main)');
	assert.equal(uiResult.maxBaseVersion, '20261127000000');

	// 2. Valid monotonic migration PR (> M2)
	git(workDir, ['checkout', '-b', 'pr-valid-ci', m1Sha]);
	writeMigration(workDir, '20261128010000_valid_ci.sql', 'select 21;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Valid monotonic migration']);
	git(workDir, ['push', '-u', 'origin', 'pr-valid-ci']);

	const validPr = checkoutPrMergeRefLikeCi('valid', m2Sha, 'pr-valid-ci');
	const validCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: validPr.ciDir,
		encoding: 'utf8',
		env: { PATH: process.env.PATH, GITHUB_BASE_REF: 'main', GIT_NO_LAZY_FETCH: '1' }
	});
	assert.equal(validCli.status, 0, validCli.stderr);
	assert.match(validCli.stdout, /1 new after origin\/main/);
	assert.match(validCli.stdout, new RegExp(`HEAD ${validPr.mergeCommitSha}`));
	assert.match(validCli.stdout, new RegExp(`base ${m2Sha}`));
	assert.match(validCli.stdout, new RegExp(`merge-base ${m2Sha}`));

	// 2b. Diverged migration PR (monotonic > M2, but synthesized at M1 while live origin/main is M2) exits 1
	const divergedMonotonicPr = checkoutPrMergeRefLikeCi('diverged-monotonic', m1Sha, 'pr-valid-ci');
	const divergedMonotonicRes = checkSupabaseMigrations({
		cwd: divergedMonotonicPr.ciDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(divergedMonotonicRes.ok, false);
	assert.equal(divergedMonotonicRes.mergeBaseSha, m1Sha);
	assert.equal(divergedMonotonicRes.baseSha, m2Sha);
	assert.equal(divergedMonotonicRes.errors.length, 1);
	assert.match(
		divergedMonotonicRes.errors[0] ?? '',
		/Branch modifies supabase\/migrations\/ while behind origin\/main/
	);

	// 3. Stale migration PR (20261126120000 > M1, synthesized at M1, but <= live M2 20261127000000)
	git(workDir, ['checkout', '-b', 'pr-stale-vs-m2', m1Sha]);
	writeMigration(workDir, '20261126120000_stale_after_m2.sql', 'select 22;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Migration stale against M2']);
	git(workDir, ['push', '-u', 'origin', 'pr-stale-vs-m2']);

	const stalePr = checkoutPrMergeRefLikeCi('stale', m1Sha, 'pr-stale-vs-m2');
	const staleRes = checkSupabaseMigrations({
		cwd: stalePr.ciDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(staleRes.ok, false);
	assert.equal(staleRes.mergeBaseSha, m1Sha);
	assert.match(
		staleRes.errors[0] ?? '',
		/Out-of-order migration "supabase\/migrations\/20261126120000_stale_after_m2\.sql": version 20261126120000 must be strictly greater than 20261127000000/
	);

	// 4. Duplicate prefix colliding with main, invalid filename, and invalid UTC calendar timestamp
	git(workDir, ['checkout', '-b', 'pr-invalid-suite', m2Sha]);
	writeMigration(workDir, '20261127000000_collides_with_m2.sql', 'select 23;\n');
	writeMigration(workDir, '20261128020000_BadCaps.sql', 'select 24;\n');
	writeMigration(workDir, '20261301000000_add_table.sql', 'select 25;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Invalid suite']);
	git(workDir, ['push', '-u', 'origin', 'pr-invalid-suite']);

	const invalidPr = checkoutPrMergeRefLikeCi('invalid', m2Sha, 'pr-invalid-suite');
	const invalidRes = checkSupabaseMigrations({
		cwd: invalidPr.ciDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(invalidRes.ok, false);
	assert.ok(invalidRes.errors.some((e) => /Duplicate 14-digit migration version/.test(e)));
	assert.ok(invalidRes.errors.some((e) => /Out-of-order migration/.test(e)));
	assert.ok(invalidRes.errors.some((e) => /Invalid migration filename.*BadCaps/.test(e)));
	assert.ok(invalidRes.errors.some((e) => /Invalid migration timestamp "20261301000000"/.test(e)));

	// 5. Edited, renamed, and deleted base migrations on refs/pull/<n>/merge
	git(workDir, ['checkout', '-b', 'pr-mutated-base', m0Sha]);
	writeMigration(workDir, '20261120120000_create_initial_tables.sql', '-- mutated\n');
	git(workDir, [
		'mv',
		'supabase/migrations/20261124041500_add_item_status.sql',
		'supabase/migrations/20261128030000_add_item_status.sql'
	]);
	git(workDir, ['add', '-A']);
	git(workDir, ['commit', '-m', 'Mutate base migrations']);
	git(workDir, ['push', '-u', 'origin', 'pr-mutated-base']);

	const mutatedPr = checkoutPrMergeRefLikeCi('mutated', m2Sha, 'pr-mutated-base');
	const mutatedRes = checkSupabaseMigrations({
		cwd: mutatedPr.ciDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(mutatedRes.ok, false);
	assert.ok(mutatedRes.errors.some((e) => /Edited committed migration/.test(e)));
	assert.ok(mutatedRes.errors.some((e) => /Renamed committed migration/.test(e)));

	git(workDir, ['checkout', '-b', 'pr-deleted-base', m0Sha]);
	git(workDir, ['rm', 'supabase/migrations/20261120120000_create_initial_tables.sql']);
	git(workDir, ['commit', '-m', 'Delete base migration']);
	git(workDir, ['push', '-u', 'origin', 'pr-deleted-base']);

	const deletedPr = checkoutPrMergeRefLikeCi('deleted', m2Sha, 'pr-deleted-base');
	const deletedRes = checkSupabaseMigrations({
		cwd: deletedPr.ciDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(deletedRes.ok, false);
	assert.ok(deletedRes.errors.some((e) => /Deleted committed migration/.test(e)));
});

test('tip-scoped migration recovery permits forward git mv and git revert PRs for broken main tip while keeping resolvedBase~1 immutable', (t) => {
	const { originDir, root, workDir } = createMigrationFixture(t);
	const originUrl = pathToFileURLString(originDir);

	// M_prev on main: max version 20261127000000
	writeMigration(workDir, '20261127000000_main_healthy.sql', 'select 100;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Healthy main commit M_prev']);
	git(workDir, ['push', 'origin', 'main']);
	const mPrevSha = git(workDir, ['rev-parse', 'HEAD']);

	/**
	 * @param {string} name
	 * @param {string} baseSha
	 * @param {string} prBranch
	 */
	function checkoutPrLikeCi(name, baseSha, prBranch) {
		const synthDir = path.join(root, `rec-synth-${name}`);
		git(root, ['clone', originDir, synthDir]);
		configureGitIdentity(synthDir);
		git(synthDir, ['checkout', '--detach', baseSha]);
		git(synthDir, ['merge', '--no-ff', '--no-edit', `origin/${prBranch}`]);
		const mergeSha = git(synthDir, ['rev-parse', 'HEAD']);
		git(synthDir, ['push', 'origin', `${mergeSha}:refs/pull/rec-${name}/merge`]);

		const ciDir = createDetachedShallowCheckout(root, `rec-ci-${name}`, originUrl, mergeSha);
		git(ciDir, [
			'fetch',
			'--no-tags',
			'--filter=blob:none',
			'--unshallow',
			'origin',
			'+refs/heads/main:refs/remotes/origin/main'
		]);
		return ciDir;
	}

	// --- Scenario A: Out-of-order tip migration on origin/main ---
	writeMigration(workDir, '20261126120000_broken_ooo.sql', 'select 200;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Bad out-of-order merge on main']);
	git(workDir, ['push', 'origin', 'main']);
	const mBadOooSha = git(workDir, ['rev-parse', 'HEAD']);

	// A1. Forward git mv PR (unchanged SQL, version > maxBaseVersion 20261127000000) exits 0
	git(workDir, ['checkout', '-b', 'fix/ooo-mv', mBadOooSha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261126120000_broken_ooo.sql',
		'supabase/migrations/20261128010000_broken_ooo.sql'
	]);
	git(workDir, ['commit', '-m', 'Recover out-of-order tip via forward git mv']);
	git(workDir, ['push', '-u', 'origin', 'fix/ooo-mv']);
	const oooMvCiDir = checkoutPrLikeCi('ooo-mv', mBadOooSha, 'fix/ooo-mv');
	const oooMvRes = checkSupabaseMigrations({
		cwd: oooMvCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(oooMvRes.ok, true, oooMvRes.errors.join('\n'));
	assert.deepEqual(oooMvRes.addedFiles, ['20261128010000_broken_ooo.sql']);

	// A2. git revert PR exits 0
	git(workDir, ['checkout', '-b', 'fix/ooo-revert', mBadOooSha]);
	git(workDir, ['revert', '--no-edit', mBadOooSha]);
	git(workDir, ['push', '-u', 'origin', 'fix/ooo-revert']);
	const oooRevertCiDir = checkoutPrLikeCi('ooo-revert', mBadOooSha, 'fix/ooo-revert');
	const oooRevertRes = checkSupabaseMigrations({
		cwd: oooRevertCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(oooRevertRes.ok, true, oooRevertRes.errors.join('\n'));
	assert.deepEqual(oooRevertRes.addedFiles, []);

	// A3. Recovery rename that alters SQL content exits 1
	git(workDir, ['checkout', '-b', 'fix/ooo-altered-sql', mBadOooSha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261126120000_broken_ooo.sql',
		'supabase/migrations/20261128020000_broken_ooo.sql'
	]);
	writeMigration(workDir, '20261128020000_broken_ooo.sql', 'select 200; -- altered\n');
	git(workDir, ['add', '-A']);
	git(workDir, ['commit', '-m', 'Attempt recovery rename with altered SQL']);
	git(workDir, ['push', '-u', 'origin', 'fix/ooo-altered-sql']);
	const oooAlteredCiDir = checkoutPrLikeCi('ooo-altered', mBadOooSha, 'fix/ooo-altered-sql');
	const oooAlteredRes = checkSupabaseMigrations({
		cwd: oooAlteredCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(oooAlteredRes.ok, false);
	assert.ok(
		oooAlteredRes.errors.some((e) => /Altered or replaced broken tip migration/.test(e)),
		oooAlteredRes.errors.join('\n')
	);

	// A4. Recovery rename with prefix <= maxBaseVersion (20261127000000) exits 1
	git(workDir, ['checkout', '-b', 'fix/ooo-still-stale', mBadOooSha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261126120000_broken_ooo.sql',
		'supabase/migrations/20261126235959_broken_ooo.sql'
	]);
	git(workDir, ['commit', '-m', 'Attempt recovery rename still <= maxBaseVersion']);
	git(workDir, ['push', '-u', 'origin', 'fix/ooo-still-stale']);
	const oooStillStaleCiDir = checkoutPrLikeCi('ooo-stale', mBadOooSha, 'fix/ooo-still-stale');
	const oooStillStaleRes = checkSupabaseMigrations({
		cwd: oooStillStaleCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(oooStillStaleRes.ok, false);
	assert.ok(
		oooStillStaleRes.errors.some((e) => /Out-of-order migration/.test(e)),
		oooStillStaleRes.errors.join('\n')
	);

	// A5. Editing the broken tip file in place exits 1
	git(workDir, ['checkout', '-b', 'fix/ooo-edit-in-place', mBadOooSha]);
	writeMigration(workDir, '20261126120000_broken_ooo.sql', 'select 999;\n');
	git(workDir, ['add', '-A']);
	git(workDir, ['commit', '-m', 'Edit broken tip in place']);
	git(workDir, ['push', '-u', 'origin', 'fix/ooo-edit-in-place']);
	const oooEditCiDir = checkoutPrLikeCi('ooo-edit', mBadOooSha, 'fix/ooo-edit-in-place');
	const oooEditRes = checkSupabaseMigrations({
		cwd: oooEditCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(oooEditRes.ok, false);
	assert.ok(oooEditRes.errors.some((e) => /Edited committed migration/.test(e)));

	// A6. Renaming, editing, or deleting any migration committed in resolvedBase~1 still exits 1
	git(workDir, ['checkout', '-b', 'fix/ooo-mutate-prev', mBadOooSha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261127000000_main_healthy.sql',
		'supabase/migrations/20261128030000_main_healthy.sql'
	]);
	writeMigration(workDir, '20261124041500_add_item_status.sql', '-- mutated prev\n');
	git(workDir, ['rm', 'supabase/migrations/20261120120000_create_initial_tables.sql']);
	git(workDir, ['add', '-A']);
	git(workDir, ['commit', '-m', 'Mutate resolvedBase~1 migrations during tip recovery']);
	git(workDir, ['push', '-u', 'origin', 'fix/ooo-mutate-prev']);
	const oooMutatePrevCiDir = checkoutPrLikeCi('ooo-prev', mBadOooSha, 'fix/ooo-mutate-prev');
	const oooMutatePrevRes = checkSupabaseMigrations({
		cwd: oooMutatePrevCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(oooMutatePrevRes.ok, false);
	assert.ok(oooMutatePrevRes.errors.some((e) => /Renamed committed migration/.test(e)));
	assert.ok(oooMutatePrevRes.errors.some((e) => /Edited committed migration/.test(e)));
	assert.ok(oooMutatePrevRes.errors.some((e) => /Deleted committed migration/.test(e)));

	// --- Scenario B: Duplicate-prefix tip migration on origin/main ---
	git(workDir, ['checkout', 'main']);
	git(workDir, ['reset', '--hard', mPrevSha]);
	writeMigration(workDir, '20261127000000_duplicate_tip.sql', 'select 300;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Bad duplicate-prefix merge on main']);
	git(workDir, ['push', '--force', 'origin', 'main']);
	const mBadDupSha = git(workDir, ['rev-parse', 'HEAD']);

	// B1. Forward git mv PR of the newly added duplicate tip file exits 0
	git(workDir, ['checkout', '-b', 'fix/dup-mv', mBadDupSha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261127000000_duplicate_tip.sql',
		'supabase/migrations/20261128040000_duplicate_tip.sql'
	]);
	git(workDir, ['commit', '-m', 'Recover duplicate tip via forward git mv']);
	git(workDir, ['push', '-u', 'origin', 'fix/dup-mv']);
	const dupMvCiDir = checkoutPrLikeCi('dup-mv', mBadDupSha, 'fix/dup-mv');
	const dupMvRes = checkSupabaseMigrations({
		cwd: dupMvCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(dupMvRes.ok, true, dupMvRes.errors.join('\n'));
	assert.deepEqual(dupMvRes.addedFiles, ['20261128040000_duplicate_tip.sql']);

	// B2. git revert PR deleting the duplicate tip file exits 0
	git(workDir, ['checkout', '-b', 'fix/dup-revert', mBadDupSha]);
	git(workDir, ['revert', '--no-edit', mBadDupSha]);
	git(workDir, ['push', '-u', 'origin', 'fix/dup-revert']);
	const dupRevertCiDir = checkoutPrLikeCi('dup-revert', mBadDupSha, 'fix/dup-revert');
	const dupRevertRes = checkSupabaseMigrations({
		cwd: dupRevertCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(dupRevertRes.ok, true, dupRevertRes.errors.join('\n'));

	// B3. Renaming the original resolvedBase~1 file with the colliding prefix still exits 1
	git(workDir, ['checkout', '-b', 'fix/dup-wrong-file', mBadDupSha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261127000000_main_healthy.sql',
		'supabase/migrations/20261128050000_main_healthy.sql'
	]);
	git(workDir, ['commit', '-m', 'Wrongly rename resolvedBase~1 file instead of broken tip']);
	git(workDir, ['push', '-u', 'origin', 'fix/dup-wrong-file']);
	const dupWrongCiDir = checkoutPrLikeCi('dup-wrong', mBadDupSha, 'fix/dup-wrong-file');
	const dupWrongRes = checkSupabaseMigrations({
		cwd: dupWrongCiDir,
		env: { GITHUB_BASE_REF: 'main' },
		now: FIXED_NOW
	});
	assert.equal(dupWrongRes.ok, false);
	assert.ok(dupWrongRes.errors.some((e) => /Renamed committed migration/.test(e)));
});

test('CI main push workflow (--filter=blob:none --deepen=2) compares against GITHUB_EVENT_BEFORE or HEAD~1, blocks bad pushes, and permits tip recovery pushes', (t) => {
	const { originDir, root, workDir } = createMigrationFixture(t);
	const originUrl = pathToFileURLString(originDir);
	const ciWorkflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
	assert.match(ciWorkflow, /if:\s*github\.event_name == 'push'/);
	assert.match(ciWorkflow, /GITHUB_EVENT_BEFORE:\s*\$\{\{\s*github\.event\.before\s*\}\}/);
	assert.match(ciWorkflow, /GITHUB_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/);
	assert.match(ciWorkflow, /GITHUB_EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
	assert.match(
		ciWorkflow,
		/git fetch --no-tags --filter=blob:none --deepen=2 origin "\$GITHUB_SHA"/
	);
	assert.match(
		ciWorkflow,
		/git fetch --no-tags --filter=blob:none --depth=2 origin "\$GITHUB_EVENT_BEFORE"/
	);

	/**
	 * Creates a depth-1 main checkout (with local `main` and `origin/main` pointing at `commitSha`,
	 * matching `actions/checkout` on a `push` to `refs/heads/main`).
	 * @param {string} name
	 * @param {string} commitSha
	 */
	function createMainPushShallowCheckout(name, commitSha) {
		const dir = path.join(root, name);
		fs.mkdirSync(dir, { recursive: true });
		git(dir, ['init', '--initial-branch=main']);
		git(dir, ['remote', 'add', 'origin', originUrl]);
		git(dir, ['fetch', '--no-tags', '--depth=1', 'origin', commitSha]);
		git(dir, ['checkout', '-B', 'main', 'FETCH_HEAD']);
		git(dir, ['update-ref', 'refs/remotes/origin/main', commitSha]);
		assert.equal(git(dir, ['rev-parse', '--is-shallow-repository']), 'true');
		return dir;
	}

	const pushStepMatch = ciWorkflow.match(
		/- name: Fetch prior commit for migration checks\n {8}if: github\.event_name == 'push'\n {8}env:\n {10}GITHUB_EVENT_BEFORE: \$\{\{ github\.event\.before \}\}\n {10}GITHUB_SHA: \$\{\{ github\.sha \}\}\n {8}run: \|\n((?: {10}.*\n)+)/
	);
	assert.ok(pushStepMatch, 'Expected push fetch step in .github/workflows/ci.yml');
	const pushFetchScript = pushStepMatch[1]
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');

	/**
	 * Runs the exact `Fetch prior commit for migration checks` bash script from `.github/workflows/ci.yml`.
	 * @param {string} dir
	 * @param {string} headSha
	 * @param {string} beforeSha
	 */
	function runCiPushFetchStep(dir, headSha, beforeSha) {
		return spawnSync('bash', ['-eo', 'pipefail', '-c', pushFetchScript], {
			cwd: dir,
			encoding: 'utf8',
			env: {
				PATH: process.env.PATH,
				GITHUB_SHA: headSha,
				GITHUB_EVENT_BEFORE: beforeSha
			}
		});
	}

	/**
	 * Runs the CI push fetch step and asserts it exits 0.
	 * @param {string} dir
	 * @param {string} headSha
	 * @param {string} beforeSha
	 */
	function fetchPushPriorLikeCi(dir, headSha, beforeSha) {
		const res = runCiPushFetchStep(dir, headSha, beforeSha);
		assert.equal(res.status, 0, res.stderr);
	}

	// M0 -> M1 (valid forward squash merge onto main)
	const m0Sha = git(workDir, ['rev-parse', 'HEAD']);
	writeMigration(workDir, '20261126000000_first_squash.sql', 'select 10;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Squash merge PR 1']);
	git(workDir, ['push', 'origin', 'main']);
	const m1Sha = git(workDir, ['rev-parse', 'HEAD']);

	// 1. Before deepening, depth-1 push checkout must NEVER resolve local `main` or `origin/main`
	const undeepenedDir = createMainPushShallowCheckout('push-undeepened', m1Sha);
	for (const badSha of ['main', '--upload-pack=evil', m1Sha.toUpperCase(), `${m1Sha}\nextra`]) {
		const badHeadFetch = runCiPushFetchStep(undeepenedDir, badSha, m0Sha);
		assert.equal(badHeadFetch.status, 1);
		assert.match(badHeadFetch.stderr, /Invalid GITHUB_SHA/);
	}
	for (const badBefore of [
		'--upload-pack=evil',
		'refs/heads/main',
		m0Sha.toUpperCase(),
		`${m0Sha}\n--upload-pack=evil`
	]) {
		const badBeforeFetch = runCiPushFetchStep(undeepenedDir, m1Sha, badBefore);
		assert.equal(badBeforeFetch.status, 1);
		assert.match(badBeforeFetch.stderr, /Invalid GITHUB_EVENT_BEFORE/);
	}
	// Because invalid SHAs are rejected before any `git fetch`, `undeepenedDir` still lacks `HEAD~1`
	const undeepenedResolved = resolveBaseRef({
		cwd: undeepenedDir,
		env: { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: m0Sha, GITHUB_BASE_REF: '' }
	});
	assert.equal(undeepenedResolved.ok, false);
	const undeepenedCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: undeepenedDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: '0'.repeat(40),
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(undeepenedCli.status, 1);
	assert.match(undeepenedCli.stderr, /could not resolve push base ref "HEAD~1"/);

	// Explicit --base-ref HEAD still passes on depth-1 push checkouts (e.g. CI `tests` job)
	const explicitHeadOnPush = spawnSync(process.execPath, [SCRIPT_PATH, '--base-ref', 'HEAD'], {
		cwd: undeepenedDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(explicitHeadOnPush.status, 0, explicitHeadOnPush.stderr);

	// 2. Valid forward push passes with GITHUB_EVENT_BEFORE and with all-zero 40/64-hex SHAs (HEAD~1)
	const validPushDir = createMainPushShallowCheckout('push-valid', m1Sha);
	fetchPushPriorLikeCi(validPushDir, m1Sha, m0Sha);
	const validPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: validPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m0Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(validPushCli.status, 0, validPushCli.stderr);
	assert.match(validPushCli.stdout, new RegExp(`1 new after ${m0Sha}`));

	for (const zeroBefore of ['0'.repeat(40), '0'.repeat(64)]) {
		const zeroPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
			cwd: validPushDir,
			encoding: 'utf8',
			env: {
				PATH: process.env.PATH,
				GITHUB_EVENT_NAME: 'push',
				GITHUB_EVENT_BEFORE: zeroBefore,
				GITHUB_BASE_REF: '',
				GIT_NO_LAZY_FETCH: '1'
			}
		});
		assert.equal(zeroPushCli.status, 0, zeroPushCli.stderr);
		assert.match(zeroPushCli.stdout, /1 new after HEAD~1/);
	}

	// Self-comparison on push (GITHUB_EVENT_BEFORE === HEAD) exits 1
	const selfCompareCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: validPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m1Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(selfCompareCli.status, 1);
	assert.match(selfCompareCli.stderr, /refusing to compare HEAD against itself/);

	// 3. Multi-commit forward push where GITHUB_EVENT_BEFORE precedes HEAD~1
	writeMigration(workDir, '20261127000000_second_forward.sql', 'select 11;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Forward commit M2']);
	git(workDir, ['push', 'origin', 'main']);
	const m2Sha = git(workDir, ['rev-parse', 'HEAD']);

	const multiPushDir = createMainPushShallowCheckout('push-multi', m2Sha);
	fetchPushPriorLikeCi(multiPushDir, m2Sha, m0Sha);
	const multiPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: multiPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m0Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(multiPushCli.status, 0, multiPushCli.stderr);
	assert.match(multiPushCli.stdout, new RegExp(`2 new after ${m0Sha}`));

	// 4. Back-to-back stale squash merge onto main (20261126120000 <= M2 20261127000000) exits 1
	writeMigration(workDir, '20261126120000_stale_squash_merge.sql', 'select 12;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Stale squash merge PR 2']);
	git(workDir, ['push', 'origin', 'main']);
	const stalePushSha = git(workDir, ['rev-parse', 'HEAD']);

	const stalePushDir = createMainPushShallowCheckout('push-stale', stalePushSha);
	fetchPushPriorLikeCi(stalePushDir, stalePushSha, m2Sha);
	const stalePushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: stalePushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m2Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(stalePushCli.status, 1);
	assert.match(
		stalePushCli.stderr,
		/Out-of-order migration "supabase\/migrations\/20261126120000_stale_squash_merge\.sql": version 20261126120000 must be strictly greater than 20261127000000/
	);
	assert.match(
		stalePushCli.stderr,
		/git mv supabase\/migrations\/20261126120000_stale_squash_merge\.sql/
	);

	// Also caught when GITHUB_EVENT_BEFORE is all-zero via HEAD~1 fallback
	const staleZeroCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: stalePushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: '0'.repeat(40),
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(staleZeroCli.status, 1);
	assert.match(staleZeroCli.stderr, /Out-of-order migration/);

	// 5. Edited, renamed, and deleted prior migrations on shallow main pushes exit 1
	git(workDir, ['reset', '--hard', m2Sha]);
	writeMigration(workDir, '20261120120000_create_initial_tables.sql', '-- mutated on push\n');
	git(workDir, ['add', '-A']);
	git(workDir, ['commit', '-m', 'Edit prior migration']);
	git(workDir, ['push', '--force', 'origin', 'main']);
	const editedPushSha = git(workDir, ['rev-parse', 'HEAD']);

	const editedPushDir = createMainPushShallowCheckout('push-edited', editedPushSha);
	fetchPushPriorLikeCi(editedPushDir, editedPushSha, m2Sha);
	const editedPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: editedPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m2Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(editedPushCli.status, 1);
	assert.match(
		editedPushCli.stderr,
		/Edited committed migration "supabase\/migrations\/20261120120000_create_initial_tables\.sql"/
	);

	git(workDir, ['reset', '--hard', m2Sha]);
	git(workDir, [
		'mv',
		'supabase/migrations/20261124041500_add_item_status.sql',
		'supabase/migrations/20261128010000_add_item_status.sql'
	]);
	git(workDir, ['commit', '-m', 'Rename prior migration']);
	git(workDir, ['push', '--force', 'origin', 'main']);
	const renamedPushSha = git(workDir, ['rev-parse', 'HEAD']);

	const renamedPushDir = createMainPushShallowCheckout('push-renamed', renamedPushSha);
	fetchPushPriorLikeCi(renamedPushDir, renamedPushSha, m2Sha);
	const renamedPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: renamedPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m2Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(renamedPushCli.status, 1);
	assert.match(
		renamedPushCli.stderr,
		/Renamed committed migration "supabase\/migrations\/20261124041500_add_item_status\.sql" -> "supabase\/migrations\/20261128010000_add_item_status\.sql"/
	);

	git(workDir, ['reset', '--hard', m2Sha]);
	git(workDir, ['rm', 'supabase/migrations/20261120120000_create_initial_tables.sql']);
	git(workDir, ['commit', '-m', 'Delete prior migration']);
	git(workDir, ['push', '--force', 'origin', 'main']);
	const deletedPushSha = git(workDir, ['rev-parse', 'HEAD']);

	const deletedPushDir = createMainPushShallowCheckout('push-deleted', deletedPushSha);
	fetchPushPriorLikeCi(deletedPushDir, deletedPushSha, m2Sha);
	const deletedPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: deletedPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: m2Sha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(deletedPushCli.status, 1);
	assert.match(
		deletedPushCli.stderr,
		/Deleted committed migration "supabase\/migrations\/20261120120000_create_initial_tables\.sql"/
	);

	// 6. Post-recovery push onto main (forward git mv and git revert over broken tip) exits 0
	git(workDir, ['reset', '--hard', m2Sha]);
	writeMigration(workDir, '20261126120000_bad_tip_for_recovery.sql', 'select 400;\n');
	git(workDir, ['add', '.']);
	git(workDir, ['commit', '-m', 'Bad out-of-order tip on main']);
	git(workDir, ['push', '--force', 'origin', 'main']);
	const badTipSha = git(workDir, ['rev-parse', 'HEAD']);

	// 6a. Squash-merged forward git mv recovery push exits 0 (unlocking deploy-farin)
	git(workDir, [
		'mv',
		'supabase/migrations/20261126120000_bad_tip_for_recovery.sql',
		'supabase/migrations/20261128060000_bad_tip_for_recovery.sql'
	]);
	git(workDir, ['commit', '-m', 'Recover bad tip via forward git mv']);
	git(workDir, ['push', 'origin', 'main']);
	const mvRecoveryPushSha = git(workDir, ['rev-parse', 'HEAD']);

	const mvRecoveryPushDir = createMainPushShallowCheckout('push-mv-recovery', mvRecoveryPushSha);
	fetchPushPriorLikeCi(mvRecoveryPushDir, mvRecoveryPushSha, badTipSha);
	const mvRecoveryPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: mvRecoveryPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: badTipSha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(mvRecoveryPushCli.status, 0, mvRecoveryPushCli.stderr);
	assert.match(mvRecoveryPushCli.stdout, new RegExp(`1 new after ${badTipSha}`));

	// Also passes with all-zero GITHUB_EVENT_BEFORE via HEAD~1 + HEAD~2 deepened history
	const mvRecoveryZeroCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: mvRecoveryPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: '0'.repeat(40),
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(mvRecoveryZeroCli.status, 0, mvRecoveryZeroCli.stderr);

	// Subsequent push attempting to delete the now-valid recovered migration exits 1
	git(workDir, ['rm', 'supabase/migrations/20261128060000_bad_tip_for_recovery.sql']);
	git(workDir, ['commit', '-m', 'Attempt to delete recovered valid migration']);
	git(workDir, ['push', 'origin', 'main']);
	const deleteRecoveredPushSha = git(workDir, ['rev-parse', 'HEAD']);

	const deleteRecoveredPushDir = createMainPushShallowCheckout(
		'push-delete-recovered',
		deleteRecoveredPushSha
	);
	fetchPushPriorLikeCi(deleteRecoveredPushDir, deleteRecoveredPushSha, mvRecoveryPushSha);
	const deleteRecoveredPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: deleteRecoveredPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: mvRecoveryPushSha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(deleteRecoveredPushCli.status, 1);
	assert.match(
		deleteRecoveredPushCli.stderr,
		/Deleted committed migration "supabase\/migrations\/20261128060000_bad_tip_for_recovery\.sql"/
	);

	// 6b. Squash-merged git revert recovery push exits 0 (unlocking deploy-farin)
	git(workDir, ['reset', '--hard', badTipSha]);
	git(workDir, ['revert', '--no-edit', badTipSha]);
	git(workDir, ['push', '--force', 'origin', 'main']);
	const revertRecoveryPushSha = git(workDir, ['rev-parse', 'HEAD']);

	const revertRecoveryPushDir = createMainPushShallowCheckout(
		'push-revert-recovery',
		revertRecoveryPushSha
	);
	fetchPushPriorLikeCi(revertRecoveryPushDir, revertRecoveryPushSha, badTipSha);
	const revertRecoveryPushCli = spawnSync(process.execPath, [SCRIPT_PATH], {
		cwd: revertRecoveryPushDir,
		encoding: 'utf8',
		env: {
			PATH: process.env.PATH,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_EVENT_BEFORE: badTipSha,
			GITHUB_BASE_REF: '',
			GIT_NO_LAZY_FETCH: '1'
		}
	});
	assert.equal(revertRecoveryPushCli.status, 0, revertRecoveryPushCli.stderr);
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
