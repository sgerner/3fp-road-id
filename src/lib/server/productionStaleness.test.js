import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectWorkflowActionViolations } from '../../../scripts/check-farin.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workflowRelPath = '.github/workflows/production-staleness.yml';
const workflowSource = readFileSync(join(repoRoot, workflowRelPath), 'utf8');

const prodSha = 'a'.repeat(40);
const mainSha = 'b'.repeat(40);

test('production staleness workflow is scheduled, scoped, and pinned', () => {
	assert.match(
		workflowSource,
		/^on:\n {2}schedule:\n {4}- cron: '\d+ \* \* \* \*'\n {2}workflow_dispatch:\n/m
	);
	assert.match(workflowSource, /^permissions:\n {2}contents: read\n/m);
	assert.match(workflowSource, /^ {4}permissions:\n {6}contents: read\n {6}issues: write\n/m);
	assert.equal(workflowSource.match(/issues: write/g)?.length, 1);
	assert.doesNotMatch(workflowSource, /\buses:/);
	assert.doesNotMatch(workflowSource, /\bsecrets\./);
	assert.deepEqual(collectWorkflowActionViolations(workflowSource, workflowRelPath), []);
});

/**
 * Runs the workflow's bash step against stubbed curl and gh and returns the recorded gh calls.
 * @param {{ health: string, mainAgeSeconds: number, openIssue?: string, issueText?: string }} scenario
 */
function runStep(scenario) {
	const match = workflowSource.match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/);
	assert.ok(match, 'Expected a run step in the staleness workflow');
	const script = match[1].replace(/^ {10}/gm, '');

	const dir = mkdtempSync(join(tmpdir(), 'staleness-'));
	try {
		const log = join(dir, 'gh.log');
		const mainDate = new Date(Date.now() - scenario.mainAgeSeconds * 1000).toISOString();
		writeFileSync(join(dir, 'curl'), `#!/bin/bash\nprintf '%s' '${scenario.health}'\n`);
		writeFileSync(
			join(dir, 'gh'),
			`#!/bin/bash
printf '%s\\n' "$*" >> '${log}'
case "$*" in
	'api repos/'*'/commits/main --jq .sha') echo '${mainSha}' ;;
	'api repos/'*'/commits/main --jq .commit.committer.date') echo '${mainDate}' ;;
	'issue list'*) echo '${scenario.openIssue ?? ''}' ;;
	'issue view'*) echo '${scenario.issueText ?? ''}' ;;
esac
`
		);
		chmodSync(join(dir, 'curl'), 0o755);
		chmodSync(join(dir, 'gh'), 0o755);
		const result = spawnSync('bash', ['-c', script], {
			encoding: 'utf8',
			env: {
				PATH: `${dir}:${process.env.PATH}`,
				GH_REPO: 'example/repo',
				PRODUCTION_URL: 'https://prod.example',
				STALE_AFTER_SECONDS: '3600',
				GITHUB_SERVER_URL: 'https://github.example',
				GITHUB_RUN_ID: '42'
			}
		});
		assert.equal(result.status, 0, result.stderr);
		let calls = [];
		try {
			calls = readFileSync(log, 'utf8').trim().split('\n');
		} catch {
			// no gh calls
		}
		return { stdout: result.stdout, calls };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const withRevision = (/** @type {string | null} */ revision) =>
	JSON.stringify({ ok: true, revision });

test('staleness step opens an issue when production differs and main is older than 60 minutes', () => {
	const { calls } = runStep({ health: withRevision(prodSha), mainAgeSeconds: 7200 });
	assert.ok(calls.some((call) => call.startsWith('issue create --label production-stale')));
});

test('staleness step comments once per main commit on an open issue', () => {
	const opened = runStep({
		health: withRevision(prodSha),
		mainAgeSeconds: 7200,
		openIssue: '7',
		issueText: 'older commit'
	});
	assert.ok(opened.calls.some((call) => call.startsWith('issue comment 7 ')));
	const repeated = runStep({
		health: withRevision(prodSha),
		mainAgeSeconds: 7200,
		openIssue: '7',
		issueText: `already reported ${mainSha}`
	});
	assert.ok(!repeated.calls.some((call) => call.startsWith('issue comment')));
});

test('staleness step waits for a recent main commit and ignores health without a revision', () => {
	const recent = runStep({ health: withRevision(prodSha), mainAgeSeconds: 600 });
	assert.ok(!recent.calls.some((call) => /^issue (create|comment|close)/.test(call)));
	const missing = runStep({ health: withRevision(null), mainAgeSeconds: 7200 });
	assert.deepEqual(missing.calls, []);
	assert.match(missing.stdout, /::warning::/);
});

test('staleness step closes the open issue once production matches main', () => {
	const { calls } = runStep({
		health: withRevision(mainSha),
		mainAgeSeconds: 7200,
		openIssue: '7'
	});
	assert.ok(calls.some((call) => call.startsWith('issue close 7 ')));
	assert.ok(!calls.some((call) => call.startsWith('issue create')));
});
