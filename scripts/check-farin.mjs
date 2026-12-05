import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';

const repoRoot = resolve('.');
const farinDir = resolve('ops/farin');
const dockerfilePath = join(farinDir, 'Dockerfile');
const composePath = join(farinDir, 'compose.yaml');
const caddyFragmentPath = join(farinDir, 'Caddyfile.fragment');
const requiredShellScripts = [
	'ops/farin/deploy-release.sh',
	'ops/farin/install-deployer.sh',
	'ops/farin/verify-farin-ingress.sh',
	'ops/farin/verify-host-headers.sh'
];

assert.ok(existsSync(dockerfilePath), 'Missing ops/farin/Dockerfile.');
assert.ok(existsSync(composePath), 'Missing ops/farin/compose.yaml.');
assert.ok(existsSync(caddyFragmentPath), 'Missing ops/farin/Caddyfile.fragment.');

const dockerfile = readFileSync(dockerfilePath, 'utf8');
const rawDockerfileLines = dockerfile.split(/\r?\n/);
assert.match(
	rawDockerfileLines[0]?.trim() ?? '',
	/^#\s*syntax=docker\/dockerfile:1\.7@sha256:[0-9a-f]{64}$/,
	'ops/farin/Dockerfile must pin # syntax=docker/dockerfile:1.7@sha256:<64-hex> on line 1.'
);

const normalizedDockerfileLines = dockerfile
	.split(/\r?\n/)
	.filter((line) => !line.trim().startsWith('#'))
	.join('\n')
	.replace(/\\\r?\n\s*/g, ' ')
	.split(/\r?\n/)
	.map((line) => line.trim())
	.filter(Boolean);

/** @type {Map<string, { image: string; digest: string; lines: string[] }>} */
const dockerfileStages = new Map();
let activeStage = '';
let fromCount = 0;
for (const line of normalizedDockerfileLines) {
	if (/^FROM\b/i.test(line)) {
		fromCount += 1;
		const pinnedFromMatch = line.match(
			/^FROM\s+([^\s@]+)@(sha256:[0-9a-f]{64})(?:\s+AS\s+(\S+))?$/i
		);
		assert.ok(
			pinnedFromMatch,
			`Every FROM instruction in ops/farin/Dockerfile must pin an @sha256:<64-hex> digest: "${line}".`
		);
		const [, image, digest, stageName = `stage_${fromCount}`] = pinnedFromMatch;
		activeStage = stageName;
		dockerfileStages.set(activeStage, { image, digest, lines: [] });
		continue;
	}
	if (activeStage) {
		dockerfileStages.get(activeStage)?.lines.push(line);
	}
}

assert.ok(fromCount >= 2, 'ops/farin/Dockerfile must declare build and runtime FROM stages.');
const buildStage = dockerfileStages.get('build');
const runtimeStage = dockerfileStages.get('runtime');
assert.ok(buildStage, 'ops/farin/Dockerfile must declare a build stage.');
assert.ok(runtimeStage, 'ops/farin/Dockerfile must declare a runtime stage.');
assert.equal(
	runtimeStage.image,
	buildStage.image,
	'ops/farin/Dockerfile build and runtime stages must use the same base image.'
);
assert.equal(
	runtimeStage.digest,
	buildStage.digest,
	'ops/farin/Dockerfile build and runtime stages must pin the same @sha256 digest.'
);

const lastCopyFromBuildIndex = runtimeStage.lines.reduce(
	(lastIdx, line, idx) => (/^COPY\s+.*--from=build\b/i.test(line) ? idx : lastIdx),
	-1
);
assert.ok(
	lastCopyFromBuildIndex !== -1,
	'ops/farin/Dockerfile runtime stage must copy artifacts with COPY --from=build.'
);

const gitCommitArgIndex = runtimeStage.lines.findIndex((line) => line === 'ARG GIT_COMMIT=unknown');
const buildCreatedArgIndex = runtimeStage.lines.findIndex(
	(line) => line === 'ARG BUILD_CREATED=unknown'
);
assert.ok(
	gitCommitArgIndex > lastCopyFromBuildIndex,
	'ops/farin/Dockerfile runtime stage must declare ARG GIT_COMMIT=unknown after COPY --from=build.'
);
assert.ok(
	buildCreatedArgIndex > lastCopyFromBuildIndex,
	'ops/farin/Dockerfile runtime stage must declare ARG BUILD_CREATED=unknown after COPY --from=build.'
);

/** @type {Map<string, { value: string; index: number }>} */
const runtimeLabels = new Map();
runtimeStage.lines.forEach((line, index) => {
	if (!/^LABEL\s+/i.test(line)) return;
	const labelBody = line.replace(/^LABEL\s+/i, '');
	for (const match of labelBody.matchAll(/([a-z0-9._-]+)=(?:"([^"]*)"|(\S+))/gi)) {
		runtimeLabels.set(match[1], { value: match[2] ?? match[3] ?? '', index });
	}
});

const canonicalBaseName = runtimeStage.image.includes('/')
	? runtimeStage.image
	: `docker.io/library/${runtimeStage.image}`;
const expectedOciLabels = {
	'org.opencontainers.image.source': 'https://github.com/sgerner/3fp-road-id',
	'org.opencontainers.image.revision': '${GIT_COMMIT}',
	'org.opencontainers.image.created': '${BUILD_CREATED}',
	'org.opencontainers.image.base.name': canonicalBaseName,
	'org.opencontainers.image.base.digest': runtimeStage.digest
};
for (const [labelKey, expectedValue] of Object.entries(expectedOciLabels)) {
	const found = runtimeLabels.get(labelKey);
	assert.ok(found, `ops/farin/Dockerfile runtime stage must declare LABEL ${labelKey}.`);
	assert.ok(
		found.index > lastCopyFromBuildIndex,
		`LABEL ${labelKey} in ops/farin/Dockerfile runtime stage must appear after COPY --from=build.`
	);
	assert.equal(
		found.value,
		expectedValue,
		`LABEL ${labelKey} in ops/farin/Dockerfile must equal "${expectedValue}".`
	);
}

const composeManifest = readFileSync(composePath, 'utf8');
assert.match(
	composeManifest,
	/^\s+args:\s*\n(?:.*\n)*?\s+GIT_COMMIT:\s*\$\{GIT_COMMIT:-unknown\}/m,
	'ops/farin/compose.yaml must pass GIT_COMMIT: ${GIT_COMMIT:-unknown} under build.args.'
);
assert.match(
	composeManifest,
	/^\s+args:\s*\n(?:.*\n)*?\s+BUILD_CREATED:\s*\$\{BUILD_CREATED:-unknown\}/m,
	'ops/farin/compose.yaml must pass BUILD_CREATED: ${BUILD_CREATED:-unknown} under build.args.'
);

const caddyFragment = readFileSync(caddyFragmentPath, 'utf8');
assert.match(
	caddyFragment,
	/^3fp\.org,\s*www\.3fp\.org\s*\{/m,
	'ops/farin/Caddyfile.fragment must declare the 3fp.org, www.3fp.org site block.'
);
assert.match(
	caddyFragment,
	/\bimport\s+access_log\b/,
	'ops/farin/Caddyfile.fragment must import access_log.'
);
assert.match(
	caddyFragment,
	/dns\s+cloudflare\s+\{env\.CLOUDFLARE_3FP_API_TOKEN\}/,
	'ops/farin/Caddyfile.fragment must configure Cloudflare DNS-01 TLS.'
);
assert.match(
	caddyFragment,
	/\breverse_proxy\s+3fp-web:3000\b/,
	'ops/farin/Caddyfile.fragment must reverse_proxy 3fp-web:3000.'
);
assert.doesNotMatch(
	caddyFragment,
	/import\s+security_headers/,
	'ops/farin/Caddyfile.fragment must omit import security_headers so SvelteKit owns security headers.'
);
assert.doesNotMatch(
	caddyFragment,
	/@widget_frame|X-Frame-Options|frame-ancestors/i,
	'ops/farin/Caddyfile.fragment must omit proxy framing matchers/headers so SvelteKit owns route framing.'
);
let braceDepth = 0;
for (const ch of caddyFragment.replace(/\{env\.[^}]+\}/g, '')) {
	if (ch === '{') braceDepth += 1;
	if (ch === '}') braceDepth -= 1;
	assert.ok(braceDepth >= 0, 'Unbalanced closing brace in ops/farin/Caddyfile.fragment.');
}
assert.equal(braceDepth, 0, 'Unbalanced braces in ops/farin/Caddyfile.fragment.');

const shellScripts = readdirSync(farinDir, { withFileTypes: true })
	.filter((entry) => entry.isFile() && entry.name.endsWith('.sh'))
	.map((entry) => posix.join('ops/farin', entry.name))
	.sort();

for (const requiredScript of requiredShellScripts) {
	assert.ok(shellScripts.includes(requiredScript), `Missing ${requiredScript}.`);
}

execFileSync('bash', ['-n', ...shellScripts], {
	cwd: repoRoot,
	stdio: 'inherit'
});

execFileSync('shellcheck', shellScripts, {
	cwd: repoRoot,
	stdio: 'inherit'
});

const tempDir = await mkdtemp(join(tmpdir(), '3fp-farin-check-'));
try {
	const secretEnvPath = join(tempDir, 'production_env');
	const runtimeEnvPath = join(tempDir, 'production.env');
	const composeOverridePath = join(tempDir, 'compose.override.yaml');

	await writeFile(secretEnvPath, '', { mode: 0o600 });
	await chmod(secretEnvPath, 0o600);
	await writeFile(runtimeEnvPath, '', { mode: 0o600 });
	await chmod(runtimeEnvPath, 0o600);

	execFileSync(
		'docker',
		[
			'buildx',
			'build',
			'--check',
			'--file',
			dockerfilePath,
			'--secret',
			`id=production_env,src=${secretEnvPath}`,
			repoRoot
		],
		{
			cwd: repoRoot,
			stdio: 'inherit'
		}
	);

	const composeOverride = [
		'services:',
		'  web:',
		'    env_file: !override',
		`      - ${JSON.stringify(runtimeEnvPath)}`,
		'secrets:',
		'  production_env:',
		`    file: ${JSON.stringify(secretEnvPath)}`,
		''
	].join('\n');
	await writeFile(composeOverridePath, composeOverride, { mode: 0o600 });

	execFileSync(
		'docker',
		[
			'compose',
			'--project-directory',
			farinDir,
			'-f',
			composePath,
			'-f',
			composeOverridePath,
			'config',
			'--quiet'
		],
		{
			cwd: repoRoot,
			stdio: 'inherit'
		}
	);

	console.log('Farin shell scripts, Dockerfile, and Compose manifest passed validation.');
} finally {
	await rm(tempDir, { recursive: true, force: true });
}
