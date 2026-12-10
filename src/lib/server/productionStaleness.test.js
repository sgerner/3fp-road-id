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
const oldestSha = 'c'.repeat(40);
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
 * @typedef {{
 *   health: string;
 *   mainAgeSeconds: number;
 *   compare?: {
 *     status: string;
 *     ahead_by?: number;
 *     commits?: Array<{ sha: string; commit: { committer: { date: string } } }>;
 *   };
 *   compareError?: boolean;
 *   openIssue?: number;
 *   issueBody?: string;
 *   issueComments?: string[];
 * }} StalenessScenario
 */

/**
 * @param {number} ageSeconds
 */
const isoAgo = (ageSeconds) => new Date(Date.now() - ageSeconds * 1000).toISOString();

/**
 * Runs the workflow's bash step against stubbed curl and gh and returns the recorded gh calls.
 * @param {StalenessScenario} scenario
 */
function runStep(scenario) {
	const match = workflowSource.match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/);
	assert.ok(match, 'Expected a run step in the staleness workflow');
	const script = match[1].replace(/^ {10}/gm, '');

	const dir = mkdtempSync(join(tmpdir(), 'staleness-'));
	try {
		const log = join(dir, 'gh.log');
		const mainDate = isoAgo(scenario.mainAgeSeconds);
		const mainJsonPath = join(dir, 'main.json');
		const compareJsonPath = join(dir, 'compare.json');
		const issueListJsonPath = join(dir, 'issue-list.json');
		const issueViewJsonPath = join(dir, 'issue-view.json');

		writeFileSync(
			mainJsonPath,
			JSON.stringify({ sha: mainSha, commit: { committer: { date: mainDate } } })
		);
		const comparePayload = scenario.compare ?? {
			status: 'ahead',
			ahead_by: 1,
			commits: [{ sha: mainSha, commit: { committer: { date: mainDate } } }]
		};
		writeFileSync(compareJsonPath, JSON.stringify(comparePayload));
		writeFileSync(
			issueListJsonPath,
			JSON.stringify(scenario.openIssue ? [{ number: scenario.openIssue }] : [])
		);
		writeFileSync(
			issueViewJsonPath,
			JSON.stringify({
				body: scenario.issueBody ?? '',
				comments: (scenario.issueComments ?? []).map((body) => ({ body }))
			})
		);

		writeFileSync(join(dir, 'curl'), `#!/bin/bash\nprintf '%s' '${scenario.health}'\n`);
		writeFileSync(
			join(dir, 'gh'),
			`#!/bin/bash
set -euo pipefail
jq -nc --args '$ARGS.positional' -- "$@" >> '${log}'

subcommand="\${1:-}"
shift || true

case "$subcommand" in
	api)
		endpoint="\${1:-}"
		shift || true
		jq_filter=''
		if [ "$#" -eq 2 ] && [ "$1" = '--jq' ]; then
			jq_filter="$2"
			shift 2
		fi
		if [ "$#" -ne 0 ]; then
			printf 'unexpected gh api arguments: %s\\n' "$*" >&2
			exit 2
		fi
		case "$endpoint" in
			'repos/example/repo/commits/main')
				payload_file='${mainJsonPath}'
				;;
			repos/example/repo/compare/*...*)
				basehead="\${endpoint#repos/example/repo/compare/}"
				base="\${basehead%%...*}"
				head="\${basehead#*...}"
				if [[ ! "$base" =~ ^[0-9a-f]{40}$ ]] || [[ ! "$head" =~ ^[0-9a-f]{40}$ ]]; then
					printf 'invalid compare basehead: %s\\n' "$basehead" >&2
					exit 2
				fi
				if [ '${scenario.compareError ? '1' : '0'}' = '1' ]; then
					printf 'gh: Not Found (HTTP 404)\\n' >&2
					exit 1
				fi
				payload_file='${compareJsonPath}'
				;;
			*)
				printf 'unsupported gh api endpoint: %s\\n' "$endpoint" >&2
				exit 2
				;;
		esac
		if [ -n "$jq_filter" ]; then
			jq -r "$jq_filter" "$payload_file"
		else
			cat "$payload_file"
		fi
		;;
	label)
		action="\${1:-}"
		shift || true
		if [ "$action" != 'create' ] || [ "$#" -lt 1 ]; then
			printf 'unsupported gh label command: %s %s\\n' "$action" "$*" >&2
			exit 2
		fi
		shift
		while [ "$#" -gt 0 ]; do
			case "$1" in
				--color|--description)
					[ "$#" -ge 2 ] || exit 2
					shift 2
					;;
				--force)
					shift
					;;
				*)
					printf 'unsupported gh label flag: %s\\n' "$1" >&2
					exit 2
					;;
			esac
		done
		;;
	issue)
		action="\${1:-}"
		shift || true
		case "$action" in
			list)
				jq_filter=''
				while [ "$#" -gt 0 ]; do
					case "$1" in
						--label|--state|--limit|--json)
							[ "$#" -ge 2 ] || exit 2
							shift 2
							;;
						--jq)
							[ "$#" -ge 2 ] || exit 2
							jq_filter="$2"
							shift 2
							;;
						*)
							printf 'unsupported gh issue list flag: %s\\n' "$1" >&2
							exit 2
							;;
					esac
				done
				if [ -n "$jq_filter" ]; then
					jq -r "$jq_filter" '${issueListJsonPath}'
				else
					cat '${issueListJsonPath}'
				fi
				;;
			view)
				[[ "\${1:-}" =~ ^[0-9]+$ ]] || exit 2
				shift
				jq_filter=''
				while [ "$#" -gt 0 ]; do
					case "$1" in
						--json)
							[ "$#" -ge 2 ] || exit 2
							shift 2
							;;
						--jq)
							[ "$#" -ge 2 ] || exit 2
							jq_filter="$2"
							shift 2
							;;
						*)
							printf 'unsupported gh issue view flag: %s\\n' "$1" >&2
							exit 2
							;;
					esac
				done
				if [ -n "$jq_filter" ]; then
					jq -r "$jq_filter" '${issueViewJsonPath}'
				else
					cat '${issueViewJsonPath}'
				fi
				;;
			create)
				has_title=0
				has_body=0
				while [ "$#" -gt 0 ]; do
					case "$1" in
						--label)
							[ "$#" -ge 2 ] || exit 2
							shift 2
							;;
						--title)
							[ "$#" -ge 2 ] || exit 2
							has_title=1
							shift 2
							;;
						--body)
							[ "$#" -ge 2 ] || exit 2
							has_body=1
							shift 2
							;;
						*)
							printf 'unsupported gh issue create flag: %s\\n' "$1" >&2
							exit 2
							;;
					esac
				done
				[ "$has_title" -eq 1 ] && [ "$has_body" -eq 1 ] || exit 2
				;;
			comment)
				[[ "\${1:-}" =~ ^[0-9]+$ ]] || exit 2
				shift
				[ "$#" -eq 2 ] && [ "$1" = '--body' ] || exit 2
				;;
			close)
				[[ "\${1:-}" =~ ^[0-9]+$ ]] || exit 2
				shift
				[ "$#" -eq 2 ] && [ "$1" = '--comment' ] || exit 2
				;;
			*)
				printf 'unsupported gh issue action: %s\\n' "$action" >&2
				exit 2
				;;
		esac
		;;
	*)
		printf 'unsupported gh subcommand: %s\\n' "$subcommand" >&2
		exit 2
		;;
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
		/** @type {string[][]} */
		let calls = [];
		try {
			calls = readFileSync(log, 'utf8')
				.trim()
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		} catch {
			// no gh calls
		}
		return { stdout: result.stdout, calls };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * @param {string[][]} calls
 * @param {string} subcommand
 * @param {string} action
 */
const findCall = (calls, subcommand, action) =>
	calls.find((call) => call[0] === subcommand && call[1] === action);

/**
 * @param {string[]} call
 * @param {string} flag
 */
const flagValue = (call, flag) => {
	const index = call.indexOf(flag);
	return index >= 0 ? call[index + 1] : undefined;
};

const withRevision = (/** @type {string | null} */ revision) =>
	JSON.stringify({ ok: true, revision });

test('staleness step opens an issue during a multi-commit burst when the oldest undeployed commit exceeds 60 minutes', () => {
	const oldestDate = isoAgo(3900);
	const { calls } = runStep({
		health: withRevision(prodSha),
		mainAgeSeconds: 1,
		compare: {
			status: 'ahead',
			ahead_by: 10,
			commits: [
				{ sha: oldestSha, commit: { committer: { date: oldestDate } } },
				{ sha: mainSha, commit: { committer: { date: isoAgo(1) } } }
			]
		}
	});
	const commitApiCalls = calls.filter(
		(call) => call[0] === 'api' && call[1] === 'repos/example/repo/commits/main'
	);
	assert.equal(commitApiCalls.length, 1);
	assert.ok(
		calls.some(
			(call) =>
				call[0] === 'api' && call[1] === `repos/example/repo/compare/${prodSha}...${mainSha}`
		)
	);
	const createCall = findCall(calls, 'issue', 'create');
	assert.ok(createCall, 'Expected gh issue create to be called');
	assert.equal(flagValue(createCall, '--label'), 'production-stale');
	const body = flagValue(createCall, '--body') ?? '';
	assert.match(body, new RegExp(prodSha));
	assert.match(body, new RegExp(mainSha));
	assert.match(body, /ahead by 10 commit\(s\)/);
	assert.match(body, new RegExp(oldestSha));
	assert.match(body, new RegExp(oldestDate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('staleness step waits when all undeployed commits in a burst are under 60 minutes old', () => {
	const recent = runStep({
		health: withRevision(prodSha),
		mainAgeSeconds: 10,
		compare: {
			status: 'ahead',
			ahead_by: 3,
			commits: [
				{ sha: oldestSha, commit: { committer: { date: isoAgo(600) } } },
				{ sha: mainSha, commit: { committer: { date: isoAgo(10) } } }
			]
		}
	});
	assert.ok(
		!recent.calls.some(
			(call) => call[0] === 'issue' && ['create', 'comment', 'close'].includes(call[1])
		)
	);
	assert.match(recent.stdout, /waiting for the deploy/);

	const missing = runStep({ health: withRevision(null), mainAgeSeconds: 7200 });
	assert.deepEqual(missing.calls, []);
	assert.match(missing.stdout, /::warning::/);
});

test('staleness step treats diverged, behind, empty-commits, and compare errors as stale immediately', () => {
	for (const scenario of [
		{
			name: 'diverged',
			compare: {
				status: 'diverged',
				ahead_by: 2,
				commits: [{ sha: oldestSha, commit: { committer: { date: isoAgo(30) } } }]
			}
		},
		{
			name: 'behind',
			compare: {
				status: 'behind',
				ahead_by: 0,
				commits: []
			}
		},
		{
			name: 'empty commits',
			compare: {
				status: 'ahead',
				ahead_by: 1,
				commits: []
			}
		},
		{
			name: 'compare API 404 error',
			compareError: true
		}
	]) {
		const { calls } = runStep({
			health: withRevision(prodSha),
			mainAgeSeconds: 5,
			compare: scenario.compare,
			compareError: scenario.compareError
		});
		const createCall = findCall(calls, 'issue', 'create');
		assert.ok(createCall, `Expected gh issue create for ${scenario.name}`);
		const body = flagValue(createCall, '--body') ?? '';
		assert.match(body, new RegExp(prodSha));
		assert.match(body, new RegExp(mainSha));
	}
});

test('staleness step comments once per main commit on an open issue', () => {
	const opened = runStep({
		health: withRevision(prodSha),
		mainAgeSeconds: 7200,
		openIssue: 7,
		issueBody: 'older commit'
	});
	const commentCall = findCall(opened.calls, 'issue', 'comment');
	assert.ok(commentCall, 'Expected gh issue comment to be called');
	assert.equal(commentCall[2], '7');

	const repeated = runStep({
		health: withRevision(prodSha),
		mainAgeSeconds: 7200,
		openIssue: 7,
		issueBody: 'initial report',
		issueComments: [`already reported ${mainSha}`]
	});
	assert.ok(!findCall(repeated.calls, 'issue', 'comment'));
});

test('staleness step closes the open issue once production matches main without calling compare', () => {
	const { calls } = runStep({
		health: withRevision(mainSha),
		mainAgeSeconds: 7200,
		openIssue: 7
	});
	const closeCall = findCall(calls, 'issue', 'close');
	assert.ok(closeCall, 'Expected gh issue close to be called');
	assert.equal(closeCall[2], '7');
	assert.ok(!findCall(calls, 'issue', 'create'));
	assert.ok(!calls.some((call) => call[0] === 'api' && call[1].includes('/compare/')));
});
