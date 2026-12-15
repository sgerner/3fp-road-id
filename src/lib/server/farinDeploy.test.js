import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	buildFarinReleaseManifest,
	FARIN_RELEASE_MANIFEST_FILES,
	FARIN_RELEASE_MANIFEST_REPOSITORY,
	FARIN_RELEASE_MANIFEST_SCHEMA
} from '../../../scripts/build-farin-release-manifest.mjs';
import { collectWorkflowActionViolations } from '../../../scripts/check-farin.mjs';
import { withoutCiEventEnv } from './testSupport/ciEventEnv.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const ciWorkflowPath = join(repoRoot, '.github/workflows/ci.yml');
const deployScriptPath = join(repoRoot, 'ops/farin/deploy-release.sh');
const installScriptPath = join(repoRoot, 'ops/farin/install-deployer.sh');
const sampleSha = '1077a4a82ee81bc43574ad383e635938f2066e75';
const sampleManifestSha = 'a'.repeat(64);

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
 * @template T
 * @param {(ctx: {
 *   tempRoot: string;
 *   originDir: string;
 *   authorDir: string;
 *   checkoutDir: string;
 *   stateFile: string;
 *   etcDir: string;
 *   dockerLogFile: string;
 *   gitEnv: Record<string, string | undefined>;
 *   runDeploy: (ref: string, sha: string, extraEnv?: Record<string, string>, manifestShaOverride?: string) => import('node:child_process').SpawnSyncReturns<string>;
 *   runDeployAsync: (ref: string, sha: string, extraEnv?: Record<string, string>, manifestShaOverride?: string) => Promise<{ status: number | null; stdout: string; stderr: string }>;
 *   manifestShaForCommit: (sha: string) => string;
 * }) => T} fn
 * @returns {T}
 */
function withFarinDeployHarness(fn) {
	const tempRoot = mkdtempSync(join(tmpdir(), 'farin-deploy-test-'));
	let asyncPending = false;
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
		const dockerRunHelperPath = join(tempRoot, 'docker-run-helper.mjs');
		const harnessScriptPath = join(tempRoot, 'deploy-release-harness.sh');

		for (const dir of [homeDir, authorDir, etcDir, binDir]) {
			mkdirSync(dir, { recursive: true });
		}
		writeFileSync(join(etcDir, 'build.env'), 'PUBLIC_URL_BASE=https://3fp.org\n', { mode: 0o600 });
		writeFileSync(join(etcDir, 'production.env'), 'NODE_ENV=production\n', { mode: 0o600 });

		writeFileSync(
			dockerRunHelperPath,
			`import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = ${JSON.stringify(repoRoot)};
const tempRoot = ${JSON.stringify(tempRoot)};
const args = process.argv.slice(2);

const mounts = [];
let imageIndex = -1;
for (let i = 1; i < args.length; i += 1) {
	const token = args[i];
	if (token === '-v' && args[i + 1]) {
		mounts.push(args[i + 1]);
		i += 1;
	} else if (
		(token === '--network' || token === '--entrypoint' || token === '--env-file' || token === '-e') &&
		args[i + 1]
	) {
		i += 1;
	} else if (!token.startsWith('-')) {
		imageIndex = i;
		break;
	}
}

if (imageIndex === -1 || imageIndex + 1 >= args.length) {
	process.exit(0);
}

const cmdArgs = args.slice(imageIndex + 1);
const containerRoot = mkdtempSync(join(tempRoot, 'container-app-'));
try {
	symlinkSync(join(repoRoot, 'package.json'), join(containerRoot, 'package.json'));
	symlinkSync(join(repoRoot, 'node_modules'), join(containerRoot, 'node_modules'));
	for (const spec of mounts) {
		const [hostPath, containerPath] = spec.split(':');
		if (hostPath && containerPath?.startsWith('/app/')) {
			cpSync(hostPath, join(containerRoot, containerPath.slice('/app/'.length)), {
				recursive: true
			});
		}
	}
	let mappedScript = false;
	const mappedArgs = cmdArgs.map((arg) => {
		if (!mappedScript && arg !== '--') {
			mappedScript = true;
			if (arg.startsWith('/app/')) {
				return join(containerRoot, arg.slice('/app/'.length));
			}
		}
		return arg;
	});
	const child = spawnSync(process.execPath, mappedArgs, {
		cwd: containerRoot,
		stdio: 'inherit',
		env: {
			PATH: process.env.PATH ?? '/usr/bin:/bin',
			HOME: process.env.HOME ?? tempRoot,
			NODE_ENV: 'production',
			HOST: '0.0.0.0',
			PORT: '3000'
		}
	});
	process.exit(child.status ?? 1);
} finally {
	rmSync(containerRoot, { recursive: true, force: true });
}
`,
			{ mode: 0o644 }
		);

		writeFileSync(
			join(binDir, 'docker'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\\n' "$*" >> "$FARIN_TEST_DOCKER_LOG"
if [[ "\${1:-}" == 'inspect' ]]; then
	target="\${@: -1}"
	if [[ "$target" == 'farin-candidate-123' ]]; then
		if [[ "$*" == *'supabase_default'* ]]; then
			printf '%s\\n' "\${FARIN_TEST_CANDIDATE_IP:-172.18.0.20}"
			exit 0
		fi
		printf '%s\\n' "\${FARIN_TEST_CANDIDATE_HEALTH:-healthy}"
		exit 0
	fi
	if [[ "\${FARIN_TEST_CONTAINER_HEALTH:-healthy}" == 'missing' ]]; then
		exit 1
	fi
	if [[ "$*" == *'{{.Image}}'* ]]; then
		printf 'sha256:previous-farin-image\\n'
		exit 0
	fi
	if [[ "$*" == *'org.opencontainers.image.revision'* ]]; then
		printf '%s\\n' "\${FARIN_TEST_CONTAINER_REVISION:-}"
		exit 0
	fi
	if [[ "$*" == *'supabase_default'* ]]; then
		printf '%s\\n' "\${FARIN_TEST_CONTAINER_IP:-172.18.0.10}"
		exit 0
	fi
	printf '%s\\n' "\${FARIN_TEST_CONTAINER_HEALTH:-healthy}"
	exit 0
fi
if [[ "\${1:-}" == 'compose' && "$*" == *' ps -q web-candidate'* ]]; then
	printf 'farin-candidate-123\\n'
	exit 0
fi
if [[ "\${1:-}" == 'run' ]]; then
	exec ${JSON.stringify(process.execPath)} ${JSON.stringify(dockerRunHelperPath)} "$@"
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
if [[ "\${FARIN_TEST_CURL_FAIL:-0}" == '1' && -n "$dump_file" ]]; then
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
			join(binDir, 'gh'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "\${1:-}" != 'attestation' || "\${2:-}" != 'verify' ]]; then
	printf 'unexpected gh command: %s\\n' "$*" >&2
	exit 1
fi
manifest_path="\${3:-}"
if [[ -z "$manifest_path" || ! -f "$manifest_path" ]]; then
	printf 'missing manifest file\\n' >&2
	exit 1
fi
case "\${5:-}" in
*.json | *.jsonl) ;;
*)
	printf 'Error: bundle file extension not supported, must be json or jsonl\\n' >&2
	exit 1
	;;
esac
if [[ "$#" -ne 13 || "\${4:-}" != '--bundle' || "$(cat -- "\${5:-}")" != '{}' ||
	"\${6:-}" != '--repo' || "\${7:-}" != 'sgerner/3fp-road-id' ||
	"\${8:-}" != '--signer-workflow' || "\${9:-}" != 'sgerner/3fp-road-id/.github/workflows/ci.yml' ||
	"\${10:-}" != '--source-ref' || "\${11:-}" != 'refs/heads/main' ||
	"\${12:-}" != '--source-digest' || ! "\${13:-}" =~ ^[0-9a-f]{40}$ ]]; then
	printf 'unexpected gh attestation verify flags: %s\\n' "$*" >&2
	exit 1
fi
if [[ "\${FARIN_TEST_GH_ATTEST_FAIL:-0}" == '1' ]]; then
	printf 'gh: no attestations found\\n' >&2
	exit 1
fi
printf 'Verification succeeded!\\n'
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
		harnessScript = replaceExactOnce(
			harnessScript,
			'readonly local_health_delay_seconds=2',
			'readonly local_health_delay_seconds=0'
		);
		harnessScript = replaceExactOnce(
			harnessScript,
			'readonly public_health_delay_seconds=5',
			'readonly public_health_delay_seconds=0'
		);
		harnessScript = replaceExactOnce(
			harnessScript,
			'readonly public_verify_delay_seconds=5',
			'readonly public_verify_delay_seconds=0'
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
		cpSync(join(repoRoot, 'ops/farin/Dockerfile'), join(authorDir, 'ops/farin/Dockerfile'));
		writeFileSync(
			join(authorDir, 'ops/farin/compose.yaml'),
			'services:\n  web:\n    image: 3fp-road-id:farin\n'
		);
		writeFileSync(join(authorDir, 'ops/farin/deploy-release.sh'), harnessScript, {
			mode: 0o644
		});
		writeFileSync(
			join(authorDir, 'package-lock.json'),
			'{"name":"3fp-road-id","lockfileVersion":3}\n'
		);
		writeFileSync(
			join(authorDir, 'ops/farin/verify-host-headers.sh'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$*" == *'--connect-url'* ]]; then
	if [[ "\${FARIN_TEST_STAGE1_HEADERS_FAIL:-0}" == '1' ]]; then
		printf 'FAIL: simulated stage 1 header regression\\n' >&2
		exit 1
	fi
elif [[ "\${FARIN_TEST_STAGE2_HEADERS_FAIL:-0}" == '1' ]]; then
	printf 'FAIL: simulated stage 2 header regression\\n' >&2
	exit 1
fi
printf '[PASS] mock verify-host-headers %s\\n' "$*"
`,
			{ mode: 0o644 }
		);
		writeFileSync(
			join(authorDir, 'ops/farin/verify-farin-ingress.sh'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$*" == *'--connect-url'* ]]; then
	if [[ "\${FARIN_TEST_STAGE1_INGRESS_FAIL:-0}" == '1' ]]; then
		printf 'FAIL: simulated stage 1 ingress regression\\n' >&2
		exit 1
	fi
elif [[ "\${FARIN_TEST_STAGE2_INGRESS_FAIL:-0}" == '1' ]]; then
	printf 'FAIL: simulated stage 2 ingress regression\\n' >&2
	exit 1
fi
printf '[PASS] mock verify-farin-ingress %s\\n' "$*"
`,
			{ mode: 0o644 }
		);
		writeFileSync(join(authorDir, 'version.txt'), 'v1\n');
		git(authorDir, ['add', '.'], gitEnv);
		git(authorDir, ['commit', '-m', 'Initial production commit'], gitEnv);
		git(authorDir, ['push', 'origin', 'HEAD:refs/heads/main'], gitEnv);

		/**
		 * @param {string} sha
		 */
		const manifestShaForCommit = (sha) => {
			try {
				return buildFarinReleaseManifest({ repoDir: authorDir, commit: sha }).sha256;
			} catch {
				return sampleManifestSha;
			}
		};

		/**
		 * @param {string} ref
		 * @param {string} sha
		 * @param {Record<string, string>} [extraEnv]
		 * @param {string} [manifestShaOverride]
		 */
		const runDeploy = (ref, sha, extraEnv = {}, manifestShaOverride) => {
			const manifestSha = manifestShaOverride ?? manifestShaForCommit(sha);
			return spawnSync('bash', [harnessScriptPath], {
				input: `${ref}\n${sha}\n${manifestSha}\n{}\n`,
				env: { ...gitEnv, ...extraEnv },
				encoding: 'utf8'
			});
		};

		/**
		 * @param {string} ref
		 * @param {string} sha
		 * @param {Record<string, string>} [extraEnv]
		 * @param {string} [manifestShaOverride]
		 * @returns {Promise<{ status: number | null; stdout: string; stderr: string }>}
		 */
		const runDeployAsync = (ref, sha, extraEnv = {}, manifestShaOverride) =>
			new Promise((resolve, reject) => {
				const manifestSha = manifestShaOverride ?? manifestShaForCommit(sha);
				const child = spawn('bash', [harnessScriptPath], {
					env: { ...gitEnv, ...extraEnv },
					stdio: ['pipe', 'pipe', 'pipe']
				});
				let stdout = '';
				let stderr = '';
				child.stdout.on('data', (chunk) => {
					stdout += chunk.toString();
				});
				child.stderr.on('data', (chunk) => {
					stderr += chunk.toString();
				});
				child.once('error', reject);
				child.stdin.end(`${ref}\n${sha}\n${manifestSha}\n{}\n`);
				child.once('close', (status) => {
					resolve({ status, stdout, stderr });
				});
			});

		const outcome = fn({
			tempRoot,
			originDir,
			authorDir,
			checkoutDir,
			etcDir,
			stateFile,
			dockerLogFile,
			gitEnv,
			runDeploy,
			runDeployAsync,
			manifestShaForCommit
		});
		if (outcome && typeof (/** @type {any} */ (outcome).then) === 'function') {
			asyncPending = true;
			return /** @type {any} */ (outcome).finally(() => {
				rmSync(tempRoot, { recursive: true, force: true });
			});
		}
		return outcome;
	} finally {
		if (!asyncPending) {
			rmSync(tempRoot, { recursive: true, force: true });
		}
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
	assert.match(
		ciYaml,
		/^concurrency:\n {2}group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\s*$/m
	);
	assert.match(ciYaml, /^ {2}verify:\s*$/m);
	assert.match(ciYaml, /^ {2}build:\s*$/m);
	assert.match(ciYaml, /^ {2}tests-unit:\s*$/m);
	assert.match(ciYaml, /^ {2}tests-browser:\s*$/m);
	assert.match(ciYaml, /^ {2}tests-db:\s*$/m);
	assert.match(ciYaml, /^ {2}tests:\s*$/m);

	const jobsSectionIndex = ciYaml.indexOf('\njobs:\n');
	assert.notEqual(jobsSectionIndex, -1, 'Expected jobs: section in .github/workflows/ci.yml');
	const jobsYaml = ciYaml.slice(jobsSectionIndex + '\njobs:\n'.length);
	/** @type {Map<string, string>} */
	const jobSections = new Map();
	for (const match of jobsYaml.matchAll(/^ {2}([a-z0-9-]+):\n((?: {4}.*\n|\n)*)/gm)) {
		jobSections.set(match[1], match[2]);
	}

	for (const ciJobName of ['verify', 'build', 'tests-unit', 'tests-browser', 'tests-db', 'tests']) {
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
	const testsSection = jobSections.get('tests');
	assert.ok(verifySection, 'Expected verify job section in .github/workflows/ci.yml');
	assert.ok(buildSection, 'Expected build job section in .github/workflows/ci.yml');
	assert.ok(testsSection, 'Expected tests job section in .github/workflows/ci.yml');

	const workflowActionViolations = collectWorkflowActionViolations(
		ciYaml,
		'.github/workflows/ci.yml'
	);
	assert.deepEqual(
		workflowActionViolations,
		[],
		`Expected all .github/workflows/ci.yml actions to be pinned and all actions/checkout steps to set persist-credentials: false:\n${workflowActionViolations.join('\n')}`
	);

	for (const jobName of [
		'verify',
		'build',
		'tests-unit',
		'tests-browser',
		'tests-db',
		'attest-release',
		'deploy-farin'
	]) {
		const section = jobSections.get(jobName);
		assert.ok(section, `Expected ${jobName} job section in .github/workflows/ci.yml`);
		assert.match(
			section,
			/- uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+persist-credentials: false\s*\n/,
			`Expected ${jobName} job to pin actions/checkout to a 40-char SHA with persist-credentials: false`
		);
	}

	const verifyCacheShaMatch = verifySection.match(/actions\/cache@([0-9a-f]{40})\b/);
	assert.ok(verifyCacheShaMatch, 'Expected pinned actions/cache SHA in verify job');
	const buildCacheMatches = [...buildSection.matchAll(/actions\/cache@([0-9a-f]{40})\b/g)];
	assert.ok(
		buildCacheMatches.length >= 2,
		'Expected pinned actions/cache steps for Buildx layers and BuildKit archive in build job'
	);
	for (const match of buildCacheMatches) {
		assert.equal(
			match[1],
			verifyCacheShaMatch[1],
			'Expected build job to reuse the pinned actions/cache SHA from verify'
		);
	}
	assert.match(
		buildSection,
		/FARIN_BUILDKIT_DIGEST:\s*sha256:[0-9a-f]{64}\b/,
		'Expected build job to pin FARIN_BUILDKIT_DIGEST to a SHA-256 digest'
	);
	assert.match(
		buildSection,
		/FARIN_BUILDKIT_IMAGE:\s*moby\/buildkit:buildx-stable-1@sha256:[0-9a-f]{64}\b/,
		'Expected build job to pin moby/buildkit by @sha256 digest'
	);
	assert.match(buildSection, /run:\s*npm ci\b/);
	assert.match(buildSection, /run:\s*npm run build\b/);
	assert.match(buildSection, /run:\s*npm run test:server-sanitizer\b/);
	assert.match(buildSection, /run:\s*npm run test:node-server\b/);
	assert.match(
		buildSection,
		/key:\s*\$\{\{ runner\.os \}\}-farin-buildx-\$\{\{ hashFiles\('ops\/farin\/Dockerfile', '\.dockerignore', 'package-lock\.json', '\.npmrc'\) \}\}/,
		'Expected farin-buildx-cache key to hash Dockerfile, .dockerignore, package-lock.json, and .npmrc without package.json'
	);
	assert.match(
		buildSection,
		/path:\s*~\/\.cache\/farin-buildkit\/buildkit\.tar\.zst\b/,
		'Expected build job to cache ~/.cache/farin-buildkit/buildkit.tar.zst'
	);
	assert.match(
		buildSection,
		/zstd -d -T0 -c "\$buildkit_archive" \| docker load/,
		'Expected build job to decompress and load cached BuildKit image archive'
	);
	assert.match(
		buildSection,
		/docker pull "\$FARIN_BUILDKIT_IMAGE"/,
		'Expected build job to pull pinned BuildKit image by @sha256 on cache miss'
	);
	assert.match(
		buildSection,
		/docker save "\$buildkit_local_tag" \| zstd -T0 -3 -f -o "\$buildkit_tmp_archive"/,
		'Expected build job to save pinned BuildKit image into zstd archive on cache miss'
	);
	assert.match(
		buildSection,
		/docker buildx create[^\n]*--driver docker-container[^\n]*--driver-opt "image=\$\{buildkit_local_tag\}"/,
		'Expected build job to pass --driver docker-container and --driver-opt image=${buildkit_local_tag} to docker buildx create'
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
		/--output type=cacheonly/,
		'Expected build job to keep --output type=cacheonly'
	);
	assert.match(
		buildSection,
		/--build-context "npm_seed=\$\{HOME\}\/\.npm"/,
		'Expected build job to pass --build-context "npm_seed=${HOME}/.npm" to docker buildx build'
	);
	assert.match(
		buildSection,
		/--secret "id=production_env,src=\$\{secret_env_file\}"/,
		'Expected build job to mount the placeholder production_env BuildKit secret'
	);
	assert.match(buildSection, /--cache-from "type=local,src=\$\{cache_dir\}"/);
	assert.match(
		buildSection,
		/\[ "\$\{FARIN_BUILDX_CACHE_HIT:-\}" != "true" \] \|\| \[ ! -f "\$cache_dir\/index\.json" \]/,
		'Expected build job to export --cache-to when primary lockfile key misses or index.json is absent'
	);
	assert.match(buildSection, /--cache-to "type=local,dest=\$\{cache_next\},mode=max/);
	assert.match(buildSection, /\bdocker buildx build\b/);
	assert.doesNotMatch(buildSection, /\bsecrets\./);
	assert.doesNotMatch(buildSection, /upload-artifact/);

	const deploySectionIndex = ciYaml.indexOf('\n  deploy-farin:\n');
	assert.notEqual(deploySectionIndex, -1, 'Expected deploy-farin job in .github/workflows/ci.yml');
	const preDeployYaml = ciYaml.slice(0, deploySectionIndex);
	assert.doesNotMatch(preDeployYaml, /^\s*environment\s*:/m);
	assert.doesNotMatch(preDeployYaml, /\bFARIN_DEPLOY_KEY\b/);

	const attestSection = jobSections.get('attest-release');
	assert.ok(attestSection, 'Expected attest-release job in .github/workflows/ci.yml');
	assert.match(
		attestSection,
		/^\s+if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\s*$/m
	);
	assert.match(attestSection, /^\s+needs: \[verify, build, tests\]\s*$/m);
	assert.match(
		attestSection,
		/^ {4}permissions:\n {6}contents: read\n {6}id-token: write\n {6}attestations: write\s*$/m
	);
	assert.match(
		attestSection,
		/^ {4}outputs:\n {6}manifest_sha256: \$\{\{ steps\.manifest\.outputs\.manifest_sha256 \}\}\n {6}manifest_bundle: \$\{\{ steps\.bundle\.outputs\.manifest_bundle \}\}\n {6}should_deploy: \$\{\{ steps\.head_check\.outputs\.should_deploy == 'true' && steps\.deploy_gate\.outputs\.should_deploy == 'true' \}\}\s*$/m
	);
	assert.match(
		attestSection,
		/^ {4}steps:\n {6}- name: Check whether main has moved ahead\n {8}id: head_check\n/m,
		'Expected attest-release to run head_check as its first step before checkout'
	);
	assert.match(
		attestSection,
		/- uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n {8}with:\n {10}persist-credentials: false\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n/
	);
	assert.match(
		attestSection,
		/- uses: actions\/setup-node@[0-9a-f]{40}[^\n]*\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n/
	);
	assert.match(
		attestSection,
		/- name: Build canonical Farin release manifest\n {8}id: manifest\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n/
	);
	assert.match(
		attestSection,
		/node scripts\/build-farin-release-manifest\.mjs --commit "\$DEPLOY_SHA" --output "\$manifest_file" --print-sha256/
	);
	assert.match(
		attestSection,
		/- name: Attest Farin release manifest\n {8}id: provenance\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n {8}uses: actions\/attest-build-provenance@[0-9a-f]{40}\b/
	);
	assert.match(
		attestSection,
		/- name: Prepare signed bundle for Farin\n {8}id: bundle\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n/
	);
	assert.doesNotMatch(attestSection, /\bsecrets\./);

	// CI re-runs the gatekeeper's real `gh attestation verify` so stub-vs-real drift fails on main.
	const realVerifyStep = attestSection.match(
		/- name: Verify release attestation with the real GitHub CLI\n((?: {8}.*\n|\n)+)/
	);
	assert.ok(realVerifyStep, 'Expected real gh attestation verify step in attest-release');
	const realVerifyYaml = realVerifyStep[1];
	assert.match(realVerifyYaml, /^ {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\s*$/m);
	assert.match(realVerifyYaml, /min_gh_version='2\.106\.1'/);
	assert.match(
		attestSection,
		/- name: Install pinned GitHub CLI\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n {8}env:\n {10}GH_VERSION: 2\.106\.1\n {10}GH_SHA256: [0-9a-f]{64}\n/
	);
	assert.match(attestSection, /sha256sum --check --strict -/);
	assert.match(realVerifyYaml, /mktemp --suffix=\.json/);
	assert.match(
		realVerifyYaml,
		/MANIFEST_BUNDLE: \$\{\{ steps\.bundle\.outputs\.manifest_bundle \}\}/
	);
	assert.match(
		realVerifyYaml,
		/MANIFEST_PATH: \$\{\{ steps\.manifest\.outputs\.manifest_path \}\}/
	);
	assert.match(
		realVerifyYaml,
		/gh attestation verify "\$MANIFEST_PATH" \\\n\s+--bundle "\$manifest_bundle_file" \\\n\s+--repo sgerner\/3fp-road-id \\\n\s+--signer-workflow sgerner\/3fp-road-id\/\.github\/workflows\/ci\.yml \\\n\s+--source-ref refs\/heads\/main \\\n\s+--source-digest "\$DEPLOY_SHA"/
	);
	const deployGateStep = attestSection.match(
		/- name: Confirm main has not moved ahead before deploy\n {8}id: deploy_gate\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n((?: {8}.*\n|\n)+)/
	);
	assert.ok(deployGateStep, 'Expected deploy_gate step in attest-release');
	assert.ok(
		attestSection.indexOf('id: deploy_gate') >
			attestSection.indexOf('Verify release attestation with the real GitHub CLI'),
		'Expected deploy_gate to run after attestation verification'
	);
	assert.match(
		deployGateStep[1],
		/gh api "repos\/\$\{GH_REPO\}\/commits\/main" --jq '\.sha'\)" \|\| main_sha=''/
	);
	assert.match(
		deployGateStep[1],
		/\[\[ "\$main_sha" =~ \^\[0-9a-f\]\{40\}\$ && "\$main_sha" != "\$COMMIT_SHA" \]\]/
	);
	const deployReleaseSh = readFileSync(
		new URL('../../../ops/farin/deploy-release.sh', import.meta.url),
		'utf8'
	);
	assert.match(deployReleaseSh, /manifest_bundle_file="\$\(mktemp --suffix=\.json\)"/);
	assert.match(
		deployReleaseSh,
		/gh attestation verify "\$manifest_file" \\\n\s+--bundle "\$manifest_bundle_file" \\\n\s+--repo "\$attestation_repo" \\\n\s+--signer-workflow "\$attestation_signer_workflow" \\\n\s+--source-ref refs\/heads\/main \\\n\s+--source-digest "\$commit"/
	);
	assert.match(deployReleaseSh, /readonly attestation_repo='sgerner\/3fp-road-id'/);
	assert.match(
		deployReleaseSh,
		/readonly attestation_signer_workflow='sgerner\/3fp-road-id\/\.github\/workflows\/ci\.yml'/
	);

	const deploySection = jobSections.get('deploy-farin');
	assert.ok(deploySection, 'Expected parsed deploy-farin job body in .github/workflows/ci.yml');

	assert.match(
		deploySection,
		/^\s+if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && needs\.attest-release\.outputs\.should_deploy == 'true'\s*$/m
	);
	assert.match(deploySection, /^\s+needs: \[verify, build, tests, attest-release\]\s*$/m);
	assert.match(deploySection, /^\s+timeout-minutes: 35\s*$/m);
	assert.match(
		deploySection,
		/^ {4}environment:\n {6}name: production\n {6}url: https:\/\/3fp\.org\s*$/m
	);
	assert.match(
		deploySection,
		/^\s+concurrency:\n\s+group: farin-production-deploy-\$\{\{ github\.run_id \}\}\n\s+cancel-in-progress: false\s*$/m
	);
	assert.match(
		deploySection,
		/- uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+persist-credentials: false\s*\n\s+- name:/
	);
	assert.doesNotMatch(deploySection, /\bref:/);
	assert.doesNotMatch(deploySection, /rev-parse/);
	assert.doesNotMatch(deploySection, /github\.event\.release/);
	assert.match(deploySection, /^\s+FARIN_DEPLOY_KEY: \$\{\{ secrets\.FARIN_DEPLOY_KEY \}\}\s*$/m);
	assert.match(deploySection, /^\s+id: deploy\s*$/m);
	assert.match(deploySection, /^\s+DEPLOY_REF: \$\{\{ github\.ref \}\}\s*$/m);
	assert.match(deploySection, /^\s+DEPLOY_SHA: \$\{\{ github\.sha \}\}\s*$/m);
	assert.match(
		deploySection,
		/^\s+MANIFEST_SHA256: \$\{\{ needs\.attest-release\.outputs\.manifest_sha256 \}\}\s*$/m
	);
	assert.match(deploySection, /^\s+-o ServerAliveInterval=30 \\\s*$/m);
	assert.match(deploySection, /^\s+-o ServerAliveCountMax=65 \\\s*$/m);

	const sshDeployIndex = deploySection.indexOf('3fp-deploy@45.142.194.24');
	assert.notEqual(sshDeployIndex, -1, 'Expected SSH deploy target in deploy-farin');
	const postDeploySection = deploySection.slice(sshDeployIndex + '3fp-deploy@45.142.194.24'.length);

	assert.match(postDeploySection, /Deployed refs\/heads\/main at/);
	assert.match(postDeploySection, /Commit \$\{DEPLOY_SHA\} is already deployed\./);
	assert.match(postDeploySection, /Skipping commit \$\{DEPLOY_SHA\}/);
	assert.match(
		postDeploySection,
		/^\s+- name: Verify external Farin ingress and host headers\s*$/m
	);
	assert.match(postDeploySection, /^\s+if: steps\.deploy\.outputs\.deployed == 'true'\s*$/m);
	assert.match(postDeploySection, /max_attempts=\d+/);
	assert.match(
		postDeploySection,
		/ops\/farin\/verify-host-headers\.sh https:\/\/3fp\.org https:\/\/www\.3fp\.org/
	);
	assert.match(
		postDeploySection,
		/ops\/farin\/verify-farin-ingress\.sh https:\/\/3fp\.org https:\/\/www\.3fp\.org --origin-ip 45\.142\.194\.24 --skip-header-matrix --expect-origin-denied/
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
			input: `${ref}\n${sampleSha}\n${sampleManifestSha}\n`,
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
			input: `refs/heads/main\n${commit}\n${sampleManifestSha}\n`,
			encoding: 'utf8'
		});
		assert.equal(result.status, 2, `Expected exit 2 for commit "${commit}", got ${result.status}`);
		assert.equal(result.stderr, 'Rejected deployment commit.\n');
	}

	const rejectedManifestDigests = [
		'',
		'abc123',
		'A'.repeat(64),
		'z'.repeat(64),
		`${sampleManifestSha} extra`
	];
	for (const digest of rejectedManifestDigests) {
		const result = spawnSync('bash', [deployScriptPath], {
			input: `refs/heads/main\n${sampleSha}\n${digest}\n`,
			encoding: 'utf8'
		});
		assert.equal(
			result.status,
			2,
			`Expected exit 2 for manifest digest "${digest}", got ${result.status}`
		);
		assert.equal(result.stderr, 'Rejected deployment manifest digest.\n');
	}
});

test('build-farin-release-manifest.mjs produces deterministic canonical JSON and deploy-release.sh rejects digest mismatches and failed attestations before checkout', () => {
	const repoManifest = buildFarinReleaseManifest({ repoDir: repoRoot, commit: 'HEAD' });
	assert.equal(repoManifest.manifest.schema, FARIN_RELEASE_MANIFEST_SCHEMA);
	assert.equal(repoManifest.manifest.repository, FARIN_RELEASE_MANIFEST_REPOSITORY);
	assert.match(repoManifest.manifest.commit, /^[a-f0-9]{40}$/);
	assert.match(repoManifest.manifest.tree, /^[a-f0-9]{40}$/);
	assert.match(repoManifest.sha256, /^[a-f0-9]{64}$/);
	assert.deepEqual(Object.keys(repoManifest.manifest.files), [...FARIN_RELEASE_MANIFEST_FILES]);

	withFarinDeployHarness(({ authorDir, checkoutDir, stateFile, gitEnv, runDeploy }) => {
		const c1 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);

		// Mismatched manifest digest aborts with exit 1 before checking out files.
		const badDigestResult = runDeploy('refs/heads/main', c1, {}, '0'.repeat(64));
		assert.equal(badDigestResult.status, 1);
		assert.match(badDigestResult.stderr, /Release manifest digest mismatch/);
		assert.equal(existsSync(stateFile), false);
		assert.equal(existsSync(join(checkoutDir, 'ops/farin/deploy-release.sh')), false);

		// Failed gh attestation verify aborts with exit 1 before checking out files.
		const failedAttestResult = runDeploy('refs/heads/main', c1, {
			FARIN_TEST_GH_ATTEST_FAIL: '1'
		});
		assert.equal(failedAttestResult.status, 1);
		assert.match(failedAttestResult.stderr, /Release manifest attestation verification failed/);
		assert.equal(existsSync(stateFile), false);
		assert.equal(existsSync(join(checkoutDir, 'ops/farin/deploy-release.sh')), false);
	});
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

test('ops/farin/deploy-release.sh executes scripts/publish-3fp-site.mjs against PostgREST via --env-file - and rolls back on sync failure', async () => {
	await withFarinDeployHarness(
		async ({
			authorDir,
			checkoutDir,
			stateFile,
			dockerLogFile,
			etcDir,
			gitEnv,
			runDeployAsync
		}) => {
			/** @type {Array<{ method: string; url: string; apikey: string; auth: string; body: any }>} */
			const requests = [];
			let failUpsert = false;

			const server = http.createServer((req, res) => {
				/** @type {Buffer[]} */
				const chunks = [];
				req.on('data', (chunk) => chunks.push(chunk));
				req.on('end', () => {
					const rawBody = Buffer.concat(chunks).toString('utf8');
					const parsedBody = rawBody ? JSON.parse(rawBody) : null;
					requests.push({
						method: req.method || 'GET',
						url: req.url || '/',
						apikey: String(req.headers['apikey'] || ''),
						auth: String(req.headers['authorization'] || ''),
						body: parsedBody
					});

					const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
					const wantsObject = String(req.headers['accept'] || '').includes(
						'application/vnd.pgrst.object+json'
					);

					if (parsedUrl.pathname === '/rest/v1/groups' && req.method === 'GET') {
						const group = { id: 'group-3fp', slug: '3-feet-please', name: '3 Feet Please' };
						res.writeHead(200, { 'content-type': 'application/json' });
						res.end(JSON.stringify(wantsObject ? group : [group]));
						return;
					}

					if (parsedUrl.pathname === '/rest/v1/group_site_configs' && req.method === 'GET') {
						res.writeHead(200, { 'content-type': 'application/json' });
						res.end(
							JSON.stringify([
								{
									group_id: 'group-3fp',
									background_style: 'void',
									sections: { join: true }
								}
							])
						);
						return;
					}

					if (parsedUrl.pathname === '/rest/v1/group_site_configs' && req.method === 'POST') {
						if (failUpsert) {
							res.writeHead(500, { 'content-type': 'application/json' });
							res.end(JSON.stringify({ message: 'PostgREST write failure' }));
							return;
						}
						const row = Array.isArray(parsedBody) ? parsedBody[0] : parsedBody;
						const saved = {
							group_id: row.group_id,
							published: row.published,
							updated_at: row.updated_at,
							site_pages: row.site_pages
						};
						res.writeHead(201, { 'content-type': 'application/json' });
						res.end(JSON.stringify(wantsObject ? saved : [saved]));
						return;
					}

					res.writeHead(404);
					res.end();
				});
			});

			await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(null)));
			try {
				const address = server.address();
				assert.ok(address && typeof address === 'object');
				const internalSupabaseUrl = `http://127.0.0.1:${address.port}`;

				mkdirSync(join(authorDir, 'scripts'), { recursive: true });
				mkdirSync(join(authorDir, 'src'), { recursive: true });
				cpSync(
					join(repoRoot, 'scripts/publish-3fp-site.mjs'),
					join(authorDir, 'scripts/publish-3fp-site.mjs')
				);
				cpSync(join(repoRoot, 'src/lib'), join(authorDir, 'src/lib'), {
					recursive: true,
					filter: (src) => !src.endsWith('.test.js')
				});

				git(authorDir, ['add', '.'], gitEnv);
				git(authorDir, ['commit', '-m', 'Add real publish-3fp-site sync'], gitEnv);
				const c2 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
				git(authorDir, ['push', 'origin', 'HEAD:refs/heads/main'], gitEnv);

				// Empty quoted SUPABASE_SERVICE_ROLE_KEY skips container execution.
				writeFileSync(
					join(etcDir, 'build.env'),
					'PUBLIC_URL_BASE="https://3fp.org"\nPUBLIC_SUPABASE_URL="https://supabase.3fp.org"',
					{ mode: 0o600 }
				);
				writeFileSync(
					join(etcDir, 'production.env'),
					'NODE_ENV=production\nexport SUPABASE_SERVICE_ROLE_KEY="" # empty\n',
					{ mode: 0o600 }
				);
				const c1 = git(authorDir, ['rev-parse', 'HEAD~1'], gitEnv);
				const emptyKeyDeploy = await runDeployAsync('refs/heads/main', c1);
				assert.equal(emptyKeyDeploy.status, 0, emptyKeyDeploy.stderr);
				assert.doesNotMatch(readFileSync(dockerLogFile, 'utf8'), /^run /m);
				assert.equal(requests.length, 0);

				// Exported & quoted env values with internal SUPABASE_URL rewrite execute real PostgREST sync.
				writeFileSync(dockerLogFile, '');
				writeFileSync(
					join(etcDir, 'production.env'),
					[
						'NODE_ENV=production',
						`export SUPABASE_URL="${internalSupabaseUrl}" # internal kong`,
						"export SUPABASE_SERVICE_ROLE_KEY='test-service-role-secret' # secret",
						''
					].join('\n'),
					{ mode: 0o600 }
				);

				const syncedDeploy = await runDeployAsync('refs/heads/main', c2);
				assert.equal(syncedDeploy.status, 0, syncedDeploy.stderr);
				assert.equal(readFileSync(stateFile, 'utf8'), `${c2}\n`);

				const dockerLog = readFileSync(dockerLogFile, 'utf8');
				assert.match(
					dockerLog,
					/run --rm -i --network supabase_default .*\/app\/scripts\/publish-3fp-site\.mjs --env-file - --allow-missing-group/
				);
				assert.doesNotMatch(dockerLog, /run [^\n]*--env-file ['/]/);

				assert.equal(requests.length, 3);
				for (const req of requests) {
					assert.equal(req.apikey, 'test-service-role-secret');
					assert.equal(req.auth, 'Bearer test-service-role-secret');
				}
				assert.match(requests[0].url, /^\/rest\/v1\/groups\?.*slug=eq\.3-feet-please/);
				assert.match(requests[1].url, /^\/rest\/v1\/group_site_configs\?.*group_id=eq\.group-3fp/);
				assert.match(requests[2].url, /^\/rest\/v1\/group_site_configs\?.*on_conflict=group_id/);
				assert.equal(requests[2].body.background_style, 'cinematic');
				assert.equal(requests[2].body.published, true);

				// Non-zero sync exit fails closed, rolls back checkout & last-successful-commit, and allows retry.
				writeFileSync(join(authorDir, 'version.txt'), 'v3-sync-failure\n');
				git(authorDir, ['add', 'version.txt'], gitEnv);
				git(authorDir, ['commit', '-m', 'Advance to v3'], gitEnv);
				const c3 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
				git(authorDir, ['push', 'origin', 'HEAD:refs/heads/main'], gitEnv);

				failUpsert = true;
				const failedSyncDeploy = await runDeployAsync('refs/heads/main', c3);
				assert.equal(failedSyncDeploy.status, 1);
				assert.match(
					failedSyncDeploy.stderr,
					/Failed to sync 3-feet-please site config; restoring the previous image\./
				);
				assert.doesNotMatch(failedSyncDeploy.stderr, /Warning: failed to sync/);
				assert.equal(readFileSync(stateFile, 'utf8'), `${c2}\n`);
				assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c2);

				failUpsert = false;
				const retriedDeploy = await runDeployAsync('refs/heads/main', c3);
				assert.equal(retriedDeploy.status, 0, retriedDeploy.stderr);
				assert.equal(readFileSync(stateFile, 'utf8'), `${c3}\n`);
				assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c3);
			} finally {
				await new Promise((resolve) => server.close(() => resolve(null)));
			}
		}
	);
});

test('deploy-farin workflow shell steps gate external checks on Deployed refs/heads/main at and propagate SSH failures', () => {
	const ciYaml = readFileSync(ciWorkflowPath, 'utf8');
	const deployStepMatch = ciYaml.match(
		/- name: Deploy the checked commit\n {8}id: deploy\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n {8}env:\n {10}DEPLOY_REF: \$\{\{ github\.ref \}\}\n {10}DEPLOY_SHA: \$\{\{ github\.sha \}\}\n {10}MANIFEST_SHA256: \$\{\{ needs\.attest-release\.outputs\.manifest_sha256 \}\}\n {10}MANIFEST_BUNDLE: \$\{\{ needs\.attest-release\.outputs\.manifest_bundle \}\}\n {8}run: \|\n((?: {10}.*\n)+)/
	);
	assert.ok(deployStepMatch, 'Expected Deploy the checked commit step in .github/workflows/ci.yml');
	const deployStepScript = deployStepMatch[1]
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');

	const verifyStepMatch = ciYaml.match(
		/- name: Verify external Farin ingress and host headers\n {8}if: steps\.deploy\.outputs\.deployed == 'true'\n {8}env:\n {10}DEPLOY_SHA: \$\{\{ github\.sha \}\}\n {8}run: \|\n((?: {10}.*\n|\n)+)/
	);
	assert.ok(
		verifyStepMatch,
		'Expected Verify external Farin ingress and host headers step in .github/workflows/ci.yml'
	);
	const verifyStepScript = verifyStepMatch[1]
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');

	const tempRoot = mkdtempSync(join(tmpdir(), 'farin-ci-step-test-'));
	try {
		const binDir = join(tempRoot, 'bin');
		const workDir = join(tempRoot, 'repo');
		const runnerTemp = join(tempRoot, 'runner-temp');
		const externalCallsLog = join(tempRoot, 'external-checks.log');
		const sshCallsLog = join(tempRoot, 'ssh-calls.log');
		mkdirSync(binDir, { recursive: true });
		mkdirSync(join(workDir, 'ops/farin'), { recursive: true });
		mkdirSync(join(runnerTemp, 'farin-ssh'), { recursive: true });
		writeFileSync(join(runnerTemp, 'farin-ssh/id_ed25519'), 'stub-key\n', { mode: 0o600 });
		writeFileSync(join(runnerTemp, 'farin-ssh/known_hosts'), 'stub-host\n', { mode: 0o600 });

		writeFileSync(
			join(binDir, 'ssh'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
available="\${MOCK_SSH_KEX-mlkem768x25519-sha256 sntrup761x25519-sha512@openssh.com}"
if [[ "$#" == 2 && "$1" == '-Q' && "$2" == 'kex' ]]; then
	printf '%s\\n' "$available" | tr ' ' '\\n'
	exit 0
fi
printf '%s\\n' "$*" >> "$FARIN_SSH_CALLS_LOG"
found_kex=false
for argument in "$@"; do
	if [[ "$argument" == KexAlgorithms=* ]]; then
		found_kex=true
		IFS=, read -ra algorithms <<< "\${argument#KexAlgorithms=}"
		for algorithm in "\${algorithms[@]}"; do
			[[ " $available " == *" $algorithm "* ]] || exit 255
		done
	fi
done
[[ "$found_kex" == true ]] || exit 255
cat >/dev/null
printf '%s\\n' "\${MOCK_SSH_STDOUT:-}"
exit "\${MOCK_SSH_EXIT:-0}"
`,
			{ mode: 0o755 }
		);

		writeFileSync(
			join(binDir, 'sleep'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
exit 0
`,
			{ mode: 0o755 }
		);

		for (const scriptName of ['verify-host-headers.sh', 'verify-farin-ingress.sh']) {
			writeFileSync(
				join(workDir, 'ops/farin', scriptName),
				`#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s %s\\n' '${scriptName}' "$*" >> "$FARIN_EXTERNAL_CALLS_LOG"
if [[ "\${MOCK_VERIFY_FAIL_SCRIPT:-}" == '${scriptName}' ]]; then
	printf 'FAIL: simulated %s failure\\n' '${scriptName}' >&2
	exit 1
fi
`,
				{ mode: 0o755 }
			);
		}

		/**
		 * @param {string} sshStdout
		 * @param {number} [sshExit]
		 * @param {Record<string, string>} [extraEnv]
		 */
		const runWorkflowSteps = (sshStdout, sshExit = 0, extraEnv = {}) => {
			const githubOutput = join(tempRoot, `github-output-${Date.now()}-${Math.random()}.txt`);
			writeFileSync(githubOutput, '');
			writeFileSync(externalCallsLog, '');
			writeFileSync(sshCallsLog, '');
			const stepEnv = {
				...withoutCiEventEnv(),
				PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
				RUNNER_TEMP: runnerTemp,
				GITHUB_OUTPUT: githubOutput,
				DEPLOY_REF: 'refs/heads/main',
				DEPLOY_SHA: sampleSha,
				MANIFEST_SHA256: sampleManifestSha,
				MANIFEST_BUNDLE: '{}',
				MOCK_SSH_STDOUT: sshStdout,
				MOCK_SSH_EXIT: String(sshExit),
				FARIN_EXTERNAL_CALLS_LOG: externalCallsLog,
				FARIN_SSH_CALLS_LOG: sshCallsLog,
				...extraEnv
			};
			const deployRes = spawnSync('bash', ['-eo', 'pipefail', '-c', deployStepScript], {
				cwd: workDir,
				env: stepEnv,
				encoding: 'utf8'
			});
			const outputText = readFileSync(githubOutput, 'utf8');
			let verifyRes = null;
			if (deployRes.status === 0 && outputText.includes('deployed=true')) {
				verifyRes = spawnSync('bash', ['-eo', 'pipefail', '-c', verifyStepScript], {
					cwd: workDir,
					env: stepEnv,
					encoding: 'utf8'
				});
			}
			const directVerifyRes = spawnSync('bash', ['-eo', 'pipefail', '-c', verifyStepScript], {
				cwd: workDir,
				env: stepEnv,
				encoding: 'utf8'
			});
			return {
				deployRes,
				verifyRes,
				directVerifyRes,
				outputText,
				sshCalls: readFileSync(sshCallsLog, 'utf8'),
				externalCalls: readFileSync(externalCallsLog, 'utf8')
			};
		};

		// 1. Newly deployed commit runs external checks.
		const deployedRun = runWorkflowSteps(
			`Building web...\nDeployed refs/heads/main at ${sampleSha}.`
		);
		assert.equal(deployedRun.deployRes.status, 0, deployedRun.deployRes.stderr);
		assert.equal(deployedRun.outputText, 'deployed=true\n');
		assert.ok(deployedRun.verifyRes);
		assert.equal(deployedRun.verifyRes.status, 0, deployedRun.verifyRes.stderr);
		assert.match(deployedRun.externalCalls, /verify-host-headers\.sh https:\/\/3fp\.org/);
		assert.match(deployedRun.externalCalls, /verify-farin-ingress\.sh https:\/\/3fp\.org/);
		assert.match(
			deployedRun.sshCalls,
			/KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512@openssh\.com/
		);

		// OpenSSH 9.6 supports the older hybrid name but not ML-KEM or the newer alias.
		const legacyHybridRun = runWorkflowSteps(`Commit ${sampleSha} is already deployed.`, 0, {
			MOCK_SSH_KEX: 'curve25519-sha256 sntrup761x25519-sha512@openssh.com'
		});
		assert.equal(legacyHybridRun.deployRes.status, 0, legacyHybridRun.deployRes.stderr);
		assert.match(
			legacyHybridRun.sshCalls,
			/KexAlgorithms=sntrup761x25519-sha512@openssh\.com(?:\s|$)/
		);
		assert.doesNotMatch(legacyHybridRun.sshCalls, /curve25519-sha256/);

		const noHybridRun = runWorkflowSteps(`Commit ${sampleSha} is already deployed.`, 0, {
			MOCK_SSH_KEX: 'curve25519-sha256 diffie-hellman-group14-sha256'
		});
		assert.equal(noHybridRun.deployRes.status, 1);
		assert.match(noHybridRun.deployRes.stdout, /does not support an approved hybrid key exchange/);
		assert.equal(noHybridRun.sshCalls, '');
		assert.equal(noHybridRun.outputText, '');

		// 2. Superseded older commit exits 0 and skips external checks cleanly.
		const supersededRun = runWorkflowSteps(
			`Skipping commit ${sampleSha}; newer commit ffffffffffffffffffffffffffffffffffffffff is already deployed.`
		);
		assert.equal(supersededRun.deployRes.status, 0, supersededRun.deployRes.stderr);
		assert.equal(supersededRun.outputText, 'deployed=false\n');
		assert.equal(supersededRun.verifyRes, null);
		assert.equal(supersededRun.directVerifyRes.status, 0);
		assert.equal(supersededRun.externalCalls, '');

		// 3. Re-running the live already-deployed commit still executes external checks and succeeds when healthy.
		const duplicateRun = runWorkflowSteps(`Commit ${sampleSha} is already deployed.`);
		assert.equal(duplicateRun.deployRes.status, 0, duplicateRun.deployRes.stderr);
		assert.equal(duplicateRun.outputText, 'deployed=true\n');
		assert.ok(duplicateRun.verifyRes);
		assert.equal(duplicateRun.verifyRes.status, 0, duplicateRun.verifyRes.stderr);
		assert.match(duplicateRun.externalCalls, /verify-host-headers\.sh https:\/\/3fp\.org/);
		assert.match(duplicateRun.externalCalls, /verify-farin-ingress\.sh https:\/\/3fp\.org/);

		// 3b. Re-running the live already-deployed commit propagates external verification failures.
		const duplicateFailedVerifyRun = runWorkflowSteps(
			`Commit ${sampleSha} is already deployed.`,
			0,
			{ MOCK_VERIFY_FAIL_SCRIPT: 'verify-farin-ingress.sh' }
		);
		assert.equal(duplicateFailedVerifyRun.deployRes.status, 0);
		assert.equal(duplicateFailedVerifyRun.outputText, 'deployed=true\n');
		assert.ok(duplicateFailedVerifyRun.verifyRes);
		assert.equal(duplicateFailedVerifyRun.verifyRes.status, 1);
		assert.match(
			duplicateFailedVerifyRun.verifyRes.stderr,
			/Farin ingress verification failed after 5 attempts/
		);
		assert.match(
			duplicateFailedVerifyRun.externalCalls,
			/verify-farin-ingress\.sh https:\/\/3fp\.org/
		);

		// 4. Failed SSH deploy/rollback propagates non-zero exit code despite tee pipeline.
		const failedRun = runWorkflowSteps('Deployment health check failed', 1);
		assert.equal(failedRun.deployRes.status, 1);
		assert.equal(failedRun.outputText, '');

		// 5. A stale installed gatekeeper (exit 3) fails the job with a clear annotation.
		const staleRun = runWorkflowSteps(
			`Stale Farin gatekeeper: installed /usr/local/sbin/deploy-3fp-release is revision 1 but commit ${sampleSha} requires revision 2.`,
			3
		);
		assert.equal(staleRun.deployRes.status, 3);
		assert.equal(staleRun.outputText, '');
		assert.match(staleRun.deployRes.stdout, /::error title=Stale Farin gatekeeper::/);
		assert.match(staleRun.deployRes.stdout, /install-deployer\.sh --refresh-script/);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test('CI main-tip gates skip superseded main pushes and default to deploy on transient API errors and malformed responses', () => {
	const ciYaml = readFileSync(ciWorkflowPath, 'utf8');
	const jobsYaml = ciYaml.slice(ciYaml.indexOf('\njobs:\n') + '\njobs:\n'.length);
	const attestMatch = jobsYaml.match(/^ {2}attest-release:\n((?: {4}.*\n|\n)*)/m);
	assert.ok(attestMatch, 'Expected attest-release job in .github/workflows/ci.yml');
	const attestYaml = attestMatch[1];

	const headCheckMatch = attestYaml.match(
		/- name: Check whether main has moved ahead\n {8}id: head_check\n {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n {10}GH_REPO: \$\{\{ github\.repository \}\}\n {10}COMMIT_SHA: \$\{\{ github\.sha \}\}\n {8}run: \|\n((?: {10}.*\n)+)/
	);
	assert.ok(headCheckMatch, 'Expected head_check step in attest-release');
	const headCheckScript = headCheckMatch[1]
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');

	const deployGateMatch = attestYaml.match(
		/- name: Confirm main has not moved ahead before deploy\n {8}id: deploy_gate\n {8}if: steps\.head_check\.outputs\.should_deploy == 'true'\n {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n {10}GH_REPO: \$\{\{ github\.repository \}\}\n {10}COMMIT_SHA: \$\{\{ github\.sha \}\}\n {8}run: \|\n((?: {10}.*\n)+)/
	);
	assert.ok(deployGateMatch, 'Expected deploy_gate step in attest-release');
	const deployGateScript = deployGateMatch[1]
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');

	const deployMatch = jobsYaml.match(/^ {2}deploy-farin:\n((?: {4}.*\n|\n)*)/m);
	assert.ok(deployMatch, 'Expected deploy-farin job in .github/workflows/ci.yml');
	const deployYaml = deployMatch[1];
	const deployHeadCheckMatch = deployYaml.match(
		/- name: Check whether main has moved ahead\n {8}id: head_check\n {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n {10}GH_REPO: \$\{\{ github\.repository \}\}\n {10}COMMIT_SHA: \$\{\{ github\.sha \}\}\n {8}run: \|\n((?: {10}.*\n)+)/
	);
	assert.ok(deployHeadCheckMatch, 'Expected head_check step in deploy-farin');
	const deployHeadCheckScript = deployHeadCheckMatch[1]
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');

	const tempRoot = mkdtempSync(join(tmpdir(), 'farin-attest-gate-test-'));
	try {
		const binDir = join(tempRoot, 'bin');
		mkdirSync(binDir, { recursive: true });
		writeFileSync(
			join(binDir, 'gh'),
			`#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$#" -ne 4 || "$1" != 'api' || "$2" != "repos/\${GH_REPO}/commits/main" || "$3" != '--jq' || "$4" != '.sha' ]]; then
	printf 'Unexpected gh invocation: %s\\n' "$*" >&2
	exit 2
fi
if [[ "\${MOCK_GH_EXIT:-0}" -ne 0 ]]; then
	if [[ "\${MOCK_GH_FAILURE_FORMAT:-json}" == 'bare' ]]; then
		printf '%s\\n' "\${MOCK_MAIN_SHA:-}"
	else
		printf '{"sha":"%s"}\\n' "\${MOCK_MAIN_SHA:-}"
	fi
	printf 'gh: HTTP 502 Bad Gateway\\n' >&2
	exit "\${MOCK_GH_EXIT}"
fi
printf '%s\\n' "\${MOCK_MAIN_SHA:-}"
`,
			{ mode: 0o755 }
		);

		/**
		 * @param {string} script
		 * @param {Record<string, string>} extraEnv
		 */
		const runGateStep = (script, extraEnv) => {
			const githubOutput = join(tempRoot, `github-output-${Date.now()}-${Math.random()}.txt`);
			writeFileSync(githubOutput, '');
			const res = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
				cwd: tempRoot,
				env: {
					...withoutCiEventEnv(),
					PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
					GITHUB_OUTPUT: githubOutput,
					GH_TOKEN: 'test-token',
					GH_REPO: 'sgerner/3fp-road-id',
					COMMIT_SHA: sampleSha,
					...extraEnv
				},
				encoding: 'utf8'
			});
			return { res, output: readFileSync(githubOutput, 'utf8') };
		};

		const newerSha = 'ffffffffffffffffffffffffffffffffffffffff';
		for (const [label, script] of [
			['attest head_check', headCheckScript],
			['attest deploy_gate', deployGateScript],
			['deploy-farin head_check', deployHeadCheckScript]
		]) {
			const tipMatch = runGateStep(script, { MOCK_MAIN_SHA: sampleSha });
			assert.equal(tipMatch.res.status, 0, `${label} tip match: ${tipMatch.res.stderr}`);
			assert.equal(tipMatch.output, 'should_deploy=true\n');

			const superseded = runGateStep(script, { MOCK_MAIN_SHA: newerSha });
			assert.equal(superseded.res.status, 0, `${label} superseded: ${superseded.res.stderr}`);
			assert.equal(superseded.output, 'should_deploy=false\n');
			assert.match(superseded.res.stdout, new RegExp(`main moved to ${newerSha}`));

			const apiFailure = runGateStep(script, { MOCK_GH_EXIT: '1', MOCK_MAIN_SHA: newerSha });
			assert.equal(apiFailure.res.status, 0, `${label} api failure: ${apiFailure.res.stderr}`);
			assert.equal(apiFailure.output, 'should_deploy=true\n');

			// Nonzero gh that still writes a bare different SHA to stdout must not skip either.
			const apiFailureBareSha = runGateStep(script, {
				MOCK_GH_EXIT: '1',
				MOCK_GH_FAILURE_FORMAT: 'bare',
				MOCK_MAIN_SHA: newerSha
			});
			assert.equal(
				apiFailureBareSha.res.status,
				0,
				`${label} api failure bare sha: ${apiFailureBareSha.res.stderr}`
			);
			assert.equal(apiFailureBareSha.output, 'should_deploy=true\n');

			for (const malformedSha of [
				'null',
				newerSha.toUpperCase(),
				newerSha.slice(0, 39),
				`${newerSha}f`,
				'g'.repeat(40),
				`{"sha":"${newerSha}"}`
			]) {
				const malformed = runGateStep(script, { MOCK_MAIN_SHA: malformedSha });
				assert.equal(
					malformed.res.status,
					0,
					`${label} malformed ${malformedSha}: ${malformed.res.stderr}`
				);
				assert.equal(
					malformed.output,
					'should_deploy=true\n',
					`${label} malformed ${malformedSha}`
				);
			}
		}
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test('deploy-release.sh handles four-commit bursts, out-of-order skips, and intermediate rollbacks', () => {
	withFarinDeployHarness(
		({ authorDir, checkoutDir, stateFile, dockerLogFile, gitEnv, runDeploy }) => {
			const rawScript = readFileSync(deployScriptPath, 'utf8');
			assert.match(rawScript, /^readonly lock_wait_seconds=1800$/m);

			const c1 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			assert.equal(runDeploy('refs/heads/main', c1).status, 0);

			/** @type {string[]} */
			const burstCommits = [];
			for (const label of ['burst-1', 'burst-2', 'burst-3', 'burst-4']) {
				writeFileSync(join(authorDir, 'version.txt'), `${label}\n`);
				git(authorDir, ['add', 'version.txt'], gitEnv);
				git(authorDir, ['commit', '-m', `Ship ${label}`], gitEnv);
				const sha = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
				git(authorDir, ['push', 'origin', `${sha}:refs/heads/main`], gitEnv);
				burstCommits.push(sha);
			}
			const [b1, b2, b3, b4] = burstCommits;

			// Out-of-order burst: faster tip b4 finishes tests first, followed by b2, b1, and b3.
			const tipResult = runDeploy('refs/heads/main', b4);
			assert.equal(tipResult.status, 0, tipResult.stderr);
			assert.equal(tipResult.stdout, `Deployed refs/heads/main at ${b4}.\n`);
			assert.equal(readFileSync(stateFile, 'utf8'), `${b4}\n`);

			writeFileSync(dockerLogFile, '');
			for (const olderSha of [b2, b1, b3]) {
				const skipResult = runDeploy('refs/heads/main', olderSha);
				assert.equal(skipResult.status, 0, skipResult.stderr);
				assert.equal(
					skipResult.stdout,
					`Skipping commit ${olderSha}; newer commit ${b4} is already deployed.\n`
				);
			}
			assert.equal(readFileSync(dockerLogFile, 'utf8'), '');
			assert.equal(readFileSync(stateFile, 'utf8'), `${b4}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), b4);

			// Intermediate rollback: healthy intermediate commit m1 deploys before broken commit m2 fails /api/health.
			writeFileSync(join(authorDir, 'version.txt'), 'intermediate-healthy\n');
			git(authorDir, ['add', 'version.txt'], gitEnv);
			git(authorDir, ['commit', '-m', 'Ship healthy intermediate commit'], gitEnv);
			const m1 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['push', 'origin', `${m1}:refs/heads/main`], gitEnv);

			writeFileSync(join(authorDir, 'version.txt'), 'broken-tip\n');
			git(authorDir, ['add', 'version.txt'], gitEnv);
			git(authorDir, ['commit', '-m', 'Ship broken tip commit'], gitEnv);
			const m2 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['push', 'origin', `${m2}:refs/heads/main`], gitEnv);

			const m1Result = runDeploy('refs/heads/main', m1);
			assert.equal(m1Result.status, 0, m1Result.stderr);
			assert.equal(readFileSync(stateFile, 'utf8'), `${m1}\n`);
			assert.equal(
				readFileSync(join(checkoutDir, 'version.txt'), 'utf8'),
				'intermediate-healthy\n'
			);

			const m2Failed = runDeploy('refs/heads/main', m2, { FARIN_TEST_CURL_FAIL: '1' });
			assert.equal(m2Failed.status, 1);
			assert.match(
				m2Failed.stderr,
				/Deployment health check failed; restoring the previous image\./
			);
			assert.equal(readFileSync(stateFile, 'utf8'), `${m1}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), m1);
			assert.equal(
				readFileSync(join(checkoutDir, 'version.txt'), 'utf8'),
				'intermediate-healthy\n'
			);
		}
	);
});

test('deploy-release.sh verifies web-candidate before cutover, aborts without touching 3fp-web on Stage 1 failure, and tears down candidate before web cutover', () => {
	withFarinDeployHarness(
		({ authorDir, checkoutDir, stateFile, dockerLogFile, gitEnv, runDeploy }) => {
			const c1 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			const initialDeploy = runDeploy('refs/heads/main', c1);
			assert.equal(initialDeploy.status, 0, initialDeploy.stderr);

			const initialDockerLog = readFileSync(dockerLogFile, 'utf8');
			const buildCandidateIdx = initialDockerLog.indexOf('--profile candidate build web-candidate');
			const upCandidateIdx = initialDockerLog.indexOf(
				'--profile candidate up -d --no-deps --force-recreate web-candidate'
			);
			const rmCandidateIdx = initialDockerLog.indexOf('--profile candidate rm -f -s web-candidate');
			const tagFarinIdx = initialDockerLog.indexOf(
				'image tag 3fp-road-id:candidate 3fp-road-id:farin'
			);
			const upWebIdx = initialDockerLog.indexOf('up -d --no-deps web');
			assert.ok(buildCandidateIdx >= 0, 'Expected candidate image build');
			assert.ok(upCandidateIdx > buildCandidateIdx, 'Expected candidate startup after build');
			assert.ok(rmCandidateIdx > upCandidateIdx, 'Expected candidate teardown after Stage 1');
			assert.ok(tagFarinIdx > rmCandidateIdx, 'Expected :candidate -> :farin retag after teardown');
			assert.ok(upWebIdx > tagFarinIdx, 'Expected 3fp-web cutover after retagging :farin');

			writeFileSync(join(authorDir, 'version.txt'), 'v2-stage1-broken\n');
			git(authorDir, ['add', 'version.txt'], gitEnv);
			git(authorDir, ['commit', '-m', 'Ship broken stage 1 commit'], gitEnv);
			const c2 = git(authorDir, ['rev-parse', 'HEAD'], gitEnv);
			git(authorDir, ['push', 'origin', `${c2}:refs/heads/main`], gitEnv);

			writeFileSync(dockerLogFile, '');
			const abortedDeploy = runDeploy('refs/heads/main', c2, {
				FARIN_TEST_STAGE1_HEADERS_FAIL: '1'
			});
			assert.equal(abortedDeploy.status, 1);
			assert.match(
				abortedDeploy.stderr,
				/Candidate route and ingress verification failed; aborting before cutover\./
			);
			assert.equal(readFileSync(stateFile, 'utf8'), `${c1}\n`);
			assert.equal(git(checkoutDir, ['rev-parse', 'HEAD'], gitEnv), c1);
			const abortedDockerLog = readFileSync(dockerLogFile, 'utf8');
			assert.match(abortedDockerLog, /--profile candidate rm -f -s web-candidate/);
			assert.match(abortedDockerLog, /image rm 3fp-road-id:candidate/);
			assert.doesNotMatch(abortedDockerLog, /up -d --no-deps web\b/);
		}
	);
});

test('CI workflow opens a main-red issue on main failures and closes it after a successful deploy', () => {
	const ciYaml = readFileSync(ciWorkflowPath, 'utf8');
	const jobsYaml = ciYaml.slice(ciYaml.indexOf('\njobs:\n') + '\njobs:\n'.length);
	/** @type {Map<string, string>} */
	const jobSections = new Map();
	for (const match of jobsYaml.matchAll(/^ {2}([a-z0-9-]+):\n((?: {4}.*\n|\n)*)/gm)) {
		jobSections.set(match[1], match[2]);
	}

	const notifySection = jobSections.get('notify-failure');
	assert.ok(notifySection, 'Expected notify-failure job in .github/workflows/ci.yml');
	assert.match(
		notifySection,
		/^ {4}if: always\(\) && github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && \(contains\(needs\.\*\.result, 'failure'\) \|\| contains\(needs\.\*\.result, 'cancelled'\)\)\s*$/m
	);
	assert.match(
		notifySection,
		/^ {4}needs: \[verify, build, tests, attest-release, deploy-farin\]\s*$/m
	);
	assert.match(
		notifySection,
		/failed_jobs="\$\(jq -r 'to_entries \| map\(select\(\.value\.result == "failure" or \.value\.result == "cancelled"\) \| if \.value\.result == "cancelled" then "\\\(\.key\) \(cancelled\)" else \.key end\) \| join\(", "\)' <<<"\$NEEDS_JSON"\)"/
	);
	assert.match(notifySection, /gh issue create --label main-red --title 'main is failing'/);
	assert.match(notifySection, /gh issue comment "\$issue_number"/);
	assert.match(notifySection, /\[ "\$main_sha" != "\$COMMIT_SHA" \]/);

	const resolveSection = jobSections.get('resolve-main-red');
	assert.ok(resolveSection, 'Expected resolve-main-red job in .github/workflows/ci.yml');
	assert.match(
		resolveSection,
		/^ {4}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && needs\.deploy-farin\.result == 'success'\s*$/m
	);
	assert.match(resolveSection, /^ {4}needs: \[deploy-farin\]\s*$/m);
	assert.match(resolveSection, /gh issue close "\$issue_number"/);
	assert.match(resolveSection, /\[ "\$main_sha" != "\$COMMIT_SHA" \]/);

	for (const [jobName, section] of [
		['notify-failure', notifySection],
		['resolve-main-red', resolveSection]
	]) {
		assert.match(
			section,
			/^ {4}permissions:\n {6}contents: read\n {6}issues: write\s*$/m,
			`Expected ${jobName} to scope issues: write to the job`
		);
		assert.doesNotMatch(section, /\buses:/, `Expected ${jobName} to use only gh in run steps`);
		assert.doesNotMatch(section, /\bsecrets\./, `Expected ${jobName} to omit repository secrets`);
		assert.doesNotMatch(section, /^\s+environment\s*:/m);
	}
	assert.doesNotMatch(ciYaml.slice(0, ciYaml.indexOf('\njobs:\n')), /issues:/);
	assert.equal(ciYaml.match(/^ {6}issues: write\s*$/gm)?.length, 2);
});

// The installed /usr/local/sbin/deploy-3fp-release only refreshes when an operator runs
// install-deployer.sh, so gatekeeper-stage edits must bump `readonly gatekeeper_revision`
// (making a stale installed copy fail fast) and be re-pinned here.
const GATEKEEPER_PIN = {
	revision: 1,
	sha256: '10c8ca409ac5ac2f0345de2de867e05b0d472f2f45e52d85715c889c3109740f'
};

test('gatekeeper-stage code changes bump gatekeeper_revision and update the pin', () => {
	const script = readFileSync(deployScriptPath, 'utf8');
	const gatekeeperFunctions = [
		'validate_deploy_ref_and_commit',
		'validate_deploy_inputs',
		'acquire_deploy_lock',
		'cleanup_manifest_file',
		'sha256_stdin',
		'verify_release_manifest_attestation',
		'verify_gatekeeper_is_current',
		'run_gatekeeper'
	];
	const gatekeeperConstants = [
		'repository_url',
		'repository_path',
		'state_directory',
		'state_file',
		'lock_wait_seconds',
		'attestation_repo',
		'attestation_signer_workflow',
		'manifest_schema',
		'manifest_bundle_limit'
	];
	const parts = gatekeeperConstants.map((name) => {
		const match = script.match(new RegExp(`^readonly ${name}=.*$`, 'm'));
		assert.ok(match, `Expected readonly ${name} in deploy-release.sh`);
		return match[0];
	});
	for (const name of gatekeeperFunctions) {
		const match = script.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm'));
		assert.ok(match, `Expected function ${name} in deploy-release.sh`);
		parts.push(match[0]);
	}
	const dispatch = script.match(/^if \[\[ \$# -eq 0 \]\]; then\n[\s\S]*$/m);
	assert.ok(dispatch, 'Expected gatekeeper dispatch block in deploy-release.sh');
	parts.push(dispatch[0]);
	const sha256 = createHash('sha256').update(parts.join('\n')).digest('hex');

	const revision = script.match(/^readonly gatekeeper_revision=(\d+)$/m);
	assert.ok(revision, 'Expected readonly gatekeeper_revision=<integer> in deploy-release.sh');
	assert.ok(
		Number(revision[1]) === GATEKEEPER_PIN.revision && sha256 === GATEKEEPER_PIN.sha256,
		`Gatekeeper-stage code changed. Bump readonly gatekeeper_revision in ops/farin/deploy-release.sh and set GATEKEEPER_PIN to { revision: <new revision>, sha256: '${sha256}' }. ` +
			'Before squash-merging, run install-deployer.sh --refresh-script with the PR file on Farin.'
	);
});
