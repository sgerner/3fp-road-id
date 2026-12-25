import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectWorkflowActionViolations } from '../../../scripts/check-farin.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workflowRelPath = '.github/workflows/cron-health.yml';
const workflowSource = readFileSync(join(repoRoot, workflowRelPath), 'utf8');

test('cron health workflow is scheduled, scoped, and pinned', () => {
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
 * A null `health` makes curl fail the way `-f` does on a 503.
 * @param {{ health: string | null; openIssue?: number }} scenario
 */
function runStep({ health, openIssue }) {
	const match = workflowSource.match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/);
	assert.ok(match, 'Expected a run step in the cron health workflow');
	const script = match[1].replace(/^ {10}/gm, '');

	const dir = mkdtempSync(join(tmpdir(), 'cron-health-'));
	try {
		const log = join(dir, 'gh.log');
		writeFileSync(
			join(dir, 'curl'),
			health === null
				? `#!/bin/bash\nprintf 'curl: (22) The requested URL returned error: 503\\n' >&2\nexit 22\n`
				: `#!/bin/bash\nprintf '%s' '${health}'\n`
		);
		writeFileSync(
			join(dir, 'gh'),
			`#!/bin/bash
set -euo pipefail
jq -nc --args '$ARGS.positional' -- "$@" >> '${log}'
command="$1 $2"
shift 2
case "$command" in
	'label create') allowed='--color --description --force'; [ "$1" = 'cron-failing' ]; shift ;;
	'issue list') allowed='--label --state --limit --json --jq' ;;
	'issue create') allowed='--label --title --body' ;;
	'issue close') allowed='--comment'; [[ "$1" =~ ^[0-9]+$ ]]; shift ;;
	*) echo "unsupported gh command: $command" >&2; exit 2 ;;
esac
while [ "$#" -gt 0 ]; do
	[[ " $allowed " == *" $1 "* ]] || { echo "unsupported flag for $command: $1" >&2; exit 2; }
	if [ "$1" = '--force' ]; then shift; else [ "$#" -ge 2 ]; shift 2; fi
done
if [ "$command" = 'issue list' ]; then
	echo '${openIssue ?? ''}'
fi
`
		);
		chmodSync(join(dir, 'curl'), 0o755);
		chmodSync(join(dir, 'gh'), 0o755);

		const result = spawnSync('bash', ['-c', script], {
			encoding: 'utf8',
			env: {
				PATH: `${dir}:${process.env.PATH}`,
				PRODUCTION_URL: 'https://example.test',
				GH_REPO: 'example/repo',
				GITHUB_SERVER_URL: 'https://github.test',
				GITHUB_RUN_ID: '1'
			}
		});
		assert.equal(result.status, 0, result.stderr);

		/** @type {string[][]} */
		let calls = [];
		try {
			calls = readFileSync(log, 'utf8')
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line));
		} catch {
			// no gh calls
		}
		return { stdout: result.stdout, calls };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** @param {string[][]} calls */
const issueActions = (calls) =>
	calls.filter((call) => call[0] === 'issue' && call[1] !== 'list').map((call) => call[1]);

test('cron health step opens one issue that points at net._http_response', () => {
	const { calls } = runStep({ health: '{"cron_ok":false}' });
	assert.deepEqual(issueActions(calls), ['create']);
	const create = calls.find((call) => call[1] === 'create' && call[0] === 'issue') ?? [];
	assert.equal(create[create.indexOf('--label') + 1], 'cron-failing');
	assert.match(create[create.indexOf('--body') + 1], /net\._http_response/);
	assert.match(create[create.indexOf('--body') + 1], /not cron\.job_run_details/);
});

test('cron health step stays quiet while the issue is already open', () => {
	const { calls } = runStep({ health: '{"cron_ok":false}', openIssue: 7 });
	assert.deepEqual(issueActions(calls), []);
});

test('cron health step closes the open issue once jobs succeed', () => {
	const { calls } = runStep({ health: '{"cron_ok":true}', openIssue: 7 });
	assert.deepEqual(issueActions(calls), ['close']);
	assert.deepEqual(issueActions(runStep({ health: '{"cron_ok":true}' }).calls), []);
});

test('cron health step only warns when the check cannot be read', () => {
	for (const health of [null, '{}', '<!doctype html>', '{"cron_ok":"false"}']) {
		const { stdout, calls } = runStep({ health, openIssue: 7 });
		assert.deepEqual(calls, [], `${health}`);
		assert.match(stdout, /::warning::/);
	}
});
