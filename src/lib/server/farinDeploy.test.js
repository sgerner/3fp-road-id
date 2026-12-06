import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const ciWorkflowPath = join(repoRoot, '.github/workflows/ci.yml');
const deployScriptPath = join(repoRoot, 'ops/farin/deploy-release.sh');
const installScriptPath = join(repoRoot, 'ops/farin/install-deployer.sh');
const sampleSha = '1077a4a82ee81bc43574ad383e635938f2066e75';

/**
 * @param {string} source
 * @param {string} target
 * @param {string} replacement
 */
function replaceExactOnce(source, target, replacement) {
	const parts = source.split(target);
	assert.equal(parts.length, 2, `Expected exact literal once in deploy-release.sh: ${target}`);
	return `${parts[0]}${replacement}${parts[1]}`;
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 */
function git(cwd, args, env) {
	return execFileSync(
		'git',
		[
			'-c',
			'user.name=Farin Deploy Test',
			'-c',
			'user.email=farin-test@example.com',
			'-c',
			'commit.gpgsign=false',
			'-c',
			'tag.gpgsign=false',
			...args
		],
		{
			cwd,
			env,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe']
		}
	).trim();
}

/**
 * @param {(ctx: {
 *   tempRoot: string;
 *   originDir: string;
 *   authorDir: string;
 *   checkoutDir: string;
 *   stateFile: string;
 *   etcDir: string;
 *   dockerLogFile: string;
 *   gitEnv: Record<string, string | undefined>;
 *   runDeploy: (ref: string, sha: string, extraEnv?: Record<string, string>) => import('node:child_process').SpawnSyncReturns<string>;
 * }) => void} fn
 */
function withFarinDeployHarness(fn) {
	const tempRoot = mkdtempSync(join(tmpdir(), 'farin-deploy-test-'));
	try {
		const homeDir = join(tempRoot, 'home');
		const originDir = join(tempRoot, 'origin.git');
		const authorDir = join(tempRoot, 'author');
		const checkoutDir = join(tempRoot, 'checkout');
		const stateDir = join(tempRoot, 'state');
		const stateFile = join(stateDir, 'last-successful-commit');
		const etcDir = join(tempRoot, 'etc-3fp');
		const lockFile = join(tempRoot, 'deploy.lock');
		const binDir = join(tempRoot, 'bin');
		const dockerLogFile = join(tempRoot, 'docker.log');
		const harnessScriptPath = join(tempRoot, 'deploy-release-harness.sh');

		for (const dir of [homeDir, authorDir, etcDir, binDir]) {
			mkdirSync(dir, { recursive: true });
		}
		writeFileSync(join(etcDir, 'build.env'), 'PUBLIC_URL_BASE=https://3fp.org\n', { mode: 0o600 });
		writeFileSync(join(etcDir, 'production.env'), 'NODE_ENV=production\n', { mode: 0o600 });

		writeFileSync(
			join(binDir, 'docker'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\\n' "$*" >> "$FARIN_TEST_DOCKER_LOG"
if [[ "\${1:-}" == 'inspect' ]]; then
	if [[ "\${FARIN_TEST_CONTAINER_HEALTH:-healthy}" == 'missing' ]]; then
		exit 1
	fi
	if [[ "$*" == *'{{.Image}}'* ]]; then
		printf 'sha256:previous-farin-image\\n'
		exit 0
	fi
	printf '%s\\n' "\${FARIN_TEST_CONTAINER_HEALTH:-healthy}"
	exit 0
fi
exit 0
`,
			{ mode: 0o755 }
		);

		writeFileSync(
			join(binDir, 'curl'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
dump_file=''
while [[ $# -gt 0 ]]; do
	case "$1" in
		--dump-header | -D)
			dump_file="$2"
			shift 2
			;;
		*)
			shift
			;;
	esac
done
if [[ "\${FARIN_TEST_CURL_FAIL:-0}" == '1' ]]; then
	exit 22
fi
if [[ -n "$dump_file" ]]; then
	printf 'HTTP/2 200\\r\\npermissions-policy: camera=(), geolocation=(), microphone=()\\r\\n\\r\\n' > "$dump_file"
fi
exit 0
`,
			{ mode: 0o755 }
		);

		writeFileSync(
			join(binDir, 'install'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
args=()
while [[ $# -gt 0 ]]; do
	case "$1" in
		-o|-g)
			shift 2
			;;
		*)
			args+=("$1")
			shift
			;;
	esac
done
exec /usr/bin/install "\${args[@]}"
`,
			{ mode: 0o755 }
		);

		const rawScript = readFileSync(deployScriptPath, 'utf8');
		let harnessScript = replaceExactOnce(
			rawScript,
			"readonly repository_url='https://github.com/sgerner/3fp-road-id.git'",
			`readonly repository_url='${originDir}'`
		);
		harnessScript = replaceExactOnce(
			harnessScript,
			"readonly repository_path='/opt/3fp-farin-release'",
			`readonly repository_path='${checkoutDir}'`
		);
		harnessScript = replaceExactOnce(
			harnessScript,
			"readonly state_directory='/var/lib/3fp-farin-release-deploy'",
			`readonly state_directory='${stateDir}'`
		);
		harnessScript = replaceExactOnce(
			harnessScript,
			'exec 9>/run/lock/3fp-farin-release-deploy.lock',
			`exec 9>'${lockFile}'`
		);
		harnessScript = harnessScript
			.replaceAll('/etc/3fp/build.env', `'${join(etcDir, 'build.env')}'`)
			.replaceAll('/etc/3fp/production.env', `'${join(etcDir, 'production.env')}'`);
		writeFileSync(harnessScriptPath, harnessScript, { mode: 0o755 });
		chmodSync(harnessScriptPath, 0o755);

		const gitEnv = {
			...process.env,
			HOME: homeDir,
			GIT_CONFIG_NOSYSTEM: '1',
			FARIN_TEST_DOCKER_LOG: dockerLogFile,
			PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`
		};

		git(tempRoot, ['init', '--bare', '--initial-branch=main', originDir], gitEnv);
		git(authorDir, ['init', '--initial-branch=main'], gitEnv);
		git(authorDir, ['remote', 'add', 'origin', originDir], gitEnv);
		mkdirSync(join(authorDir, 'ops/farin'), { recursive: true });
		writeFileSync(
			join(authorDir, 'ops/farin/compose.yaml'),
			'services:\n  web:\n    image: 3fp-road-id:farin\n'
		);
		writeFileSync(join(authorDir, 'ops/farin/deploy-release.sh'), harnessScript, {
			mode: 0o644
		});
		writeFileSync(join(authorDir, 'version.txt'), 'v1\n');
		git(authorDir, ['add', '.'], gitEnv);
		git(authorDir, ['commit', '-m', 'Initial production commit'], gitEnv);
		git(authorDir, ['push', 'origin', 'HEAD:refs/heads/main'], gitEnv);

		/**
		 * @param {string} ref
		 * @param {string} sha
		 * @param {Record<string, string>} [extraEnv]
		 */
		const runDeploy = (ref, sha, extraEnv = {}) =>
			spawnSync('bash', [harnessScriptPath], {
				input: `${ref}\n${sha}\n`,
				env: { ...gitEnv, ...extraEnv },
				encoding: 'utf8'
			});

		fn({
			tempRoot,
			originDir,
			authorDir,
			checkoutDir,
			etcDir,
			stateFile,
			dockerLogFile,
			gitEnv,
			runDeploy
		});
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

test('CI workflow triggers only on pull_request and main pushes and pins deploy-farin to github.sha', () => {
	const ciYaml = readFileSync(ciWorkflowPath, 'utf8');

	const onSectionMatch = ciYaml.match(/^on:\n((?: {2}.*\n)+)/m);
	assert.ok(onSectionMatch, 'Expected top-level on: section in .github/workflows/ci.yml');
	const onSection = onSectionMatch[1];
	assert.match(onSection, /^ {2}pull_request:\s*$/m);
	assert.match(onSection, /^ {2}push:\n {4}branches: \[main\]\s*$/m);
	assert.doesNotMatch(onSection, /\brelease\b/);

	assert.match(ciYaml, /^permissions:\n {2}contents: read\s*$/m);
	assert.match(ciYaml, /^ {2}verify:\s*$/m);
	assert.match(ciYaml, /^ {2}build:\s*$/m);
	assert.match(ciYaml, /^ {2}tests:\s*$/m);

	const jobsSectionIndex = ciYaml.indexOf('\njobs:\n');
	assert.notEqual(jobsSectionIndex, -1, 'Expected jobs: section in .github/workflows/ci.yml');
	const jobsYaml = ciYaml.slice(jobsSectionIndex + '\njobs:\n'.length);
	/** @type {Map<string, string>} */
	const jobSections = new Map();
	for (const match of jobsYaml.matchAll(/^ {2}([a-z0-9-]+):\n((?: {4}.*\n|\n)*)/gm)) {
		jobSections.set(match[1], match[2]);
	}

	for (const ciJobName of ['verify', 'build', 'tests']) {
		const jobSection = jobSections.get(ciJobName);
		assert.ok(jobSection, `Expected ${ciJobName} job in .github/workflows/ci.yml`);
		assert.doesNotMatch(
			jobSection,
			/^\s+environment\s*:/m,
			`Expected ${ciJobName} job to omit environment`
		);
		assert.doesNotMatch(
			jobSection,
			/\bFARIN_DEPLOY_KEY\b/,
			`Expected ${ciJobName} job to omit FARIN_DEPLOY_KEY`
		);
	}

	const verifySection = jobSections.get('verify');
	const buildSection = jobSections.get('build');
	assert.ok(verifySection, 'Expected verify job section in .github/workflows/ci.yml');
	assert.ok(buildSection, 'Expected build job section in .github/workflows/ci.yml');

	const verifyCacheShaMatch = verifySection.match(/actions\/cache@([0-9a-f]{40})\b/);
	assert.ok(verifyCacheShaMatch, 'Expected pinned actions/cache SHA in verify job');
	const buildCacheShaMatch = buildSection.match(/actions\/cache@([0-9a-f]{40})\b/);
	assert.ok(buildCacheShaMatch, 'Expected pinned actions/cache SHA in build job');
	assert.equal(
		buildCacheShaMatch[1],
		verifyCacheShaMatch[1],
		'Expected build job to reuse the pinned actions/cache SHA from verify'
	);
	assert.match(buildSection, /run:\s*npm run build\b/);
	assert.match(buildSection, /run:\s*npm run test:server-sanitizer\b/);
	assert.match(buildSection, /run:\s*npm run test:node-server\b/);
	assert.match(
		buildSection,
		/docker buildx create[^\n]*--driver docker-container/,
		'Expected build job to configure a docker-container Buildx builder'
	);
	assert.match(
		buildSection,
		/chmod 0600 "\$secret_env_file"/,
		'Expected build job to enforce mode 0600 on the placeholder production_env file'
	);
	assert.match(
		buildSection,
		/--file ops\/farin\/Dockerfile/,
		'Expected build job to build ops/farin/Dockerfile'
	);
	assert.match(
		buildSection,
		/--target runtime/,
		'Expected build job to execute up to the runtime stage of ops/farin/Dockerfile'
	);
	assert.match(
		buildSection,
		/--secret "id=production_env,src=\$\{secret_env_file\}"/,
		'Expected build job to mount the placeholder production_env BuildKit secret'
	);
	assert.match(buildSection, /--cache-from "type=local,src=\$\{cache_dir\}"/);
	assert.match(buildSection, /--cache-to "type=local,dest=\$\{cache_next\},mode=max/);
	assert.match(buildSection, /\bdocker buildx build\b/);
	assert.doesNotMatch(buildSection, /\bsecrets\./);
	assert.doesNotMatch(buildSection, /upload-artifact/);

	const deploySectionIndex = ciYaml.indexOf('\n  deploy-farin:\n');
	assert.notEqual(deploySectionIndex, -1, 'Expected deploy-farin job in .github/workflows/ci.yml');
	const preDeployYaml = ciYaml.slice(0, deploySectionIndex);
	assert.doesNotMatch(preDeployYaml, /^\s*environment\s*:/m);
	assert.doesNotMatch(preDeployYaml, /\bFARIN_DEPLOY_KEY\b/);

	const deploySection = jobSections.get('deploy-farin');
	assert.ok(deploySection, 'Expected parsed deploy-farin job body in .github/workflows/ci.yml');

	assert.match(
		deploySection,
		/^\s+if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\s*$/m
	);
	assert.match(deploySection, /^\s+needs: \[verify, build, tests\]\s*$/m);
	assert.match(
		deploySection,
		/^ {4}environment:\n {6}name: production\n {6}url: https:\/\/3fp\.org\s*$/m
	);
	assert.match(
		deploySection,
		/^\s+concurrency:\n\s+group: farin-production-deploy\n\s+cancel-in-progress: false\s*$/m
	);
	assert.match(
		deploySection,
		/- uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+persist-credentials: false\s*\n\s+- name:/
	);
	assert.doesNotMatch(deploySection, /\bref:/);
	assert.doesNotMatch(deploySection, /rev-parse/);
	assert.doesNotMatch(deploySection, /\brelease\b/);
	assert.match(deploySection, /^\s+FARIN_DEPLOY_KEY: \$\{\{ secrets\.FARIN_DEPLOY_KEY \}\}\s*$/m);
	assert.match(deploySection, /^\s+DEPLOY_REF: \$\{\{ github\.ref \}\}\s*$/m);
	assert.match(deploySection, /^\s+DEPLOY_SHA: \$\{\{ github\.sha \}\}\s*$/m);

	const sshDeployIndex = deploySection.indexOf('3fp-deploy@45.142.194.24');
	assert.notEqual(sshDeployIndex, -1, 'Expected SSH deploy target in deploy-farin');
	const postDeploySection = deploySection.slice(sshDeployIndex + '3fp-deploy@45.142.194.24'.length);

	assert.match(
		postDeploySection,
		/^\s+- name: Verify external Farin ingress and host headers\s*$/m
	);
	assert.match(postDeploySection, /max_attempts=\d+/);
	assert.match(
		postDeploySection,
		/ops\/farin\/verify-host-headers\.sh https:\/\/3fp\.org https:\/\/www\.3fp\.org/
	);
	assert.match(
		postDeploySection,
		/ops\/farin\/verify-farin-ingress\.sh https:\/\/3fp\.org https:\/\/www\.3fp\.org --origin-ip 45\.142\.194\.24 --skip-header-matrix/
	);
	assert.doesNotMatch(deploySection, /--check-container/);
	assert.doesNotMatch(deploySection, /--verify-rate-limit/);
});

test('Farin deployment shell scripts pass bash syntax checks and reject non-main refs with exit code 2', () => {
	for (const scriptPath of [deployScriptPath, installScriptPath]) {
		const syntaxResult = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
		assert.equal(syntaxResult.status, 0, syntaxResult.stderr);
	}

	const rejectedRefs = [
		'refs/tags/v1.0.0',
		'refs/tags/v0.0.1-rc.1',
		'refs/tags/*',
		'refs/heads/master',
		'refs/heads/hotfix/rollback',
		'refs/pull/128/head',
		'main',
		''
	];
	for (const ref of rejectedRefs) {
		const result = spawnSync('bash', [deployScriptPath], {
			input: `${ref}\n${sampleSha}\n`,
			encoding: 'utf8'
		});
		assert.equal(result.status, 2, `Expected exit 2 for ref "${ref}", got ${result.status}`);
		assert.equal(result.stderr, 'Rejected deployment ref.\n');
	}

	const rejectedCommits = [
		'',
		'1077a4a',
		'1077A4A82EE81BC43574AD383E635938F2066E75',
		'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
		`${sampleSha} extra`
	];
	for (const commit of rejectedCommits) {
		const result = spawnSync('bash', [deployScriptPath], {
			input: `refs/heads/main\n${commit}\n`,
			encoding: 'utf8'
		});
		assert.equal(result.status, 2, `Expected exit 2 for commit "${commit}", got ${result.status}`);
		assert.equal(result.stderr, 'Rejected deployment commit.\n');
	}
});

test('deploy-release.sh deploys fast-forward main and revert commits while rejecting tags, stale SHAs, and rewinds', () => {
	withFarinDeployHarness(
		({ originDir, authorDir, checkoutDir, stateFile, dockerLogFile, gitEnv, runDeploy }) => {
			const c1 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);

			// Publish annotated and lightweight tags on origin pointing to c1.
			git(authorDir, ['tag', '-a', 'v1.0.0', '-m', 'Release 1.0.0', c1], gitEnv);
			git(authorDir, ['tag', 'v1.0.0-light', c1], gitEnv);
			git(authorDir, ['push', 'origin', 'refs/tags/v1.0.0', 'refs/tags/v1.0.0-light'], gitEnv);

			// Tag refs must be rejected with exit code 2 without cloning or touching state.
			const tagAttempt = runDeploy('refs/tags/v1.0.0', c1);
			assert.equal(tagAttempt.status, 2);
			assert.equal(tagAttempt.stderr, 'Rejected deployment ref.\n');
			assert.equal(existsSync(stateFile), false);
			assert.equal(existsSync(checkoutDir), false);

			// Initial main deploy succeeds, writes last-successful-commit, and fetches no tags.
			const initialDeploy = runDeploy('refs/heads/main', c1);
			assert.equal(initialDeploy.status, 0, initialDeploy.stderr);
			assert.equal(initialDeploy.stdout, `Deployed refs/heads/main at ${c1}.\n`);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c1}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c1);
			assert.equal(git(checkoutDir, ['tag', '--list'], gitEnv), '');

			// Re-deploying the already-deployed commit exits 0 without rebuilding Docker.
			writeFileSync(dockerLogFile, '');
			const duplicateDeploy = runDeploy('refs/heads/main', c1);
			assert.equal(duplicateDeploy.status, 0, duplicateDeploy.stderr);
			assert.equal(duplicateDeploy.stdout, `Commit ${c1} is already deployed.\n`);
			assert.equal(readFileSync(dockerLogFile, 'utf8'), '');

			// Advance main with c2 and c3 back-to-back: c2 deploys cleanly by checking out c2 (not c3),
			// non-ancestor SHAs abort with exit code 1, c3 advances main, and a delayed c2 deploy skips cleanly.
			writeFileSync(join(authorDir, 'version.txt'), 'v2-regression\n');
			git(authorDir, ['add', 'version.txt'], gitEnv);
			git(authorDir, ['commit', '-m', 'Ship v2 change'], gitEnv);
			const c2 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['push', 'origin', `${c2}:refs/heads/main`], gitEnv);

			writeFileSync(join(authorDir, 'version.txt'), 'v3-followup\n');
			git(authorDir, ['add', 'version.txt'], gitEnv);
			git(authorDir, ['commit', '-m', 'Ship v3 change'], gitEnv);
			const c3 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['push', 'origin', `${c3}:refs/heads/main`], gitEnv);

			const nonAncestorDeploy = runDeploy('refs/heads/main', sampleSha);
			assert.equal(nonAncestorDeploy.status, 1);
			assert.equal(
				nonAncestorDeploy.stderr,
				`Commit ${sampleSha} is not an ancestor of refs/heads/main.\n`
			);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c1}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c1);

			const c2Deploy = runDeploy('refs/heads/main', c2);
			assert.equal(c2Deploy.status, 0, c2Deploy.stderr);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c2}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c2);
			assert.equal(readFileSync(join(checkoutDir, 'version.txt'), 'utf8'), 'v2-regression\n');

			const c3Deploy = runDeploy('refs/heads/main', c3);
			assert.equal(c3Deploy.status, 0, c3Deploy.stderr);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c3}\n`);
			assert.equal(readFileSync(join(checkoutDir, 'version.txt'), 'utf8'), 'v3-followup\n');

			writeFileSync(dockerLogFile, '');
			const supersededDeploy = runDeploy('refs/heads/main', c2);
			assert.equal(supersededDeploy.status, 0, supersededDeploy.stderr);
			assert.equal(
				supersededDeploy.stdout,
				`Skipping commit ${c2}; newer commit ${c3} is already deployed.\n`
			);
			assert.equal(readFileSync(dockerLogFile, 'utf8'), '');
			assert.equal(readFileSync(stateFile, 'utf8'), `${c3}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c3);

			// Simulate a revert pull request squash-merged onto main: deploys cleanly as fast-forward.
			git(authorDir, ['checkout', '-b', 'revert-v3'], gitEnv);
			git(authorDir, ['revert', '--no-commit', c3], gitEnv);
			git(authorDir, ['commit', '-m', 'Revert "Ship v3 change" (#129)'], gitEnv);
			const revertBranchTip = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['checkout', 'main'], gitEnv);
			git(authorDir, ['merge', '--squash', revertBranchTip], gitEnv);
			git(authorDir, ['commit', '-m', 'Revert "Ship v3 change" (#129)'], gitEnv);
			const c4Revert = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['push', 'origin', `${c4Revert}:refs/heads/main`], gitEnv);

			// Also move release tag on origin to an older commit to confirm tags cannot wedge main.
			git(originDir, ['tag', '-f', 'v1.0.0', c1], gitEnv);

			const revertDeploy = runDeploy('refs/heads/main', c4Revert);
			assert.equal(revertDeploy.status, 0, revertDeploy.stderr);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c4Revert}\n`);
			assert.equal(readFileSync(join(checkoutDir, 'version.txt'), 'utf8'), 'v2-regression\n');
			assert.equal(git(checkoutDir, ['tag', '--list'], gitEnv), '');

			// Force-rewinding origin/main to an older commit must abort the non-fast-forward deploy.
			git(authorDir, ['push', '--force', 'origin', `${c2}:refs/heads/main`], gitEnv);
			const rewindDeploy = runDeploy('refs/heads/main', c2);
			assert.equal(rewindDeploy.status, 1);
			assert.equal(
				rewindDeploy.stderr,
				'New deployment is not a fast-forward from the last successful version.\n'
			);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c4Revert}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c4Revert);
		}
	);
});

test('ops/farin/deploy-release.sh runs scripts/publish-3fp-site.mjs after health checks when SUPABASE_SERVICE_ROLE_KEY is set', () => {
	withFarinDeployHarness(({ authorDir, dockerLogFile, etcDir, gitEnv, runDeploy }) => {
		mkdirSync(join(authorDir, 'scripts'), { recursive: true });
		mkdirSync(join(authorDir, 'src'), { recursive: true });
		writeFileSync(join(authorDir, 'scripts/publish-3fp-site.mjs'), '// sync stub\n');
		writeFileSync(join(authorDir, 'src/index.js'), '// src stub\n');
		writeFileSync(
			join(etcDir, 'production.env'),
			'NODE_ENV=production\nSUPABASE_SERVICE_ROLE_KEY=test-service-role-secret\n',
			{ mode: 0o600 }
		);

		git(authorDir, ['add', '.'], gitEnv);
		git(authorDir, ['commit', '-m', 'Add publish-3fp-site sync'], gitEnv);
		const c2 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
		git(authorDir, ['push', 'origin', 'HEAD:refs/heads/main'], gitEnv);

		const result = runDeploy('refs/heads/main', c2);
		assert.equal(result.status, 0, result.stderr);
		const dockerLog = readFileSync(dockerLogFile, 'utf8');
		assert.match(
			dockerLog,
			/run --rm --network supabase_default .*\/app\/scripts\/publish-3fp-site\.mjs --allow-missing-group/
		);
	});
});
