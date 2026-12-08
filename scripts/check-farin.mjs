import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requiredShellScripts = [
	'ops/farin/deploy-release.sh',
	'ops/farin/install-deployer.sh',
	'ops/farin/test-deployer.sh',
	'ops/farin/verify-farin-ingress.sh',
	'ops/farin/verify-host-headers.sh'
];

export const SHELLCHECK_INSTALL_MESSAGE = [
	'shellcheck is required to lint Farin shell scripts, but it was not found on PATH.',
	'Install shellcheck and re-run the check:',
	'  macOS (Homebrew): brew install shellcheck',
	'  Ubuntu/Debian:    sudo apt-get update && sudo apt-get install -y shellcheck',
	'  Fedora/RHEL:      sudo dnf install -y ShellCheck'
].join('\n');

export class ShellcheckMissingError extends Error {
	/** @param {string} [message] */
	constructor(message = SHELLCHECK_INSTALL_MESSAGE) {
		super(message);
		this.name = 'ShellcheckMissingError';
	}
}

/**
 * @param {string} dirPath
 * @param {string} [prefix]
 * @returns {string[]}
 */
export function collectShellScripts(dirPath, prefix = 'ops/farin') {
	/** @type {string[]} */
	const scripts = [];
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const relPath = posix.join(prefix, entry.name);
		const fullPath = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			scripts.push(...collectShellScripts(fullPath, relPath));
		} else if (entry.isFile() && entry.name.endsWith('.sh')) {
			scripts.push(relPath);
		}
	}
	return scripts.sort();
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function ensureShellcheckAvailable(env = process.env) {
	const probe = spawnSync('shellcheck', ['--version'], { env, encoding: 'utf8' });
	if (probe.error || probe.status !== 0) {
		throw new ShellcheckMissingError();
	}
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveBashBinary(env = process.env) {
	const probe = spawnSync('bash', ['--version'], { env, encoding: 'utf8' });
	if (!probe.error && probe.status === 0) return 'bash';
	if (existsSync('/usr/bin/bash')) return '/usr/bin/bash';
	return '/bin/bash';
}

/**
 * @param {unknown} rawEnv
 * @returns {Record<string, string>}
 */
function normalizeComposeEnvironment(rawEnv) {
	/** @type {Record<string, string>} */
	const result = {};
	if (Array.isArray(rawEnv)) {
		for (const entry of rawEnv) {
			if (typeof entry !== 'string') continue;
			const eqIdx = entry.indexOf('=');
			if (eqIdx > 0) {
				result[entry.slice(0, eqIdx)] = entry.slice(eqIdx + 1);
			}
		}
		return result;
	}
	if (rawEnv && typeof rawEnv === 'object') {
		for (const [key, value] of Object.entries(rawEnv)) {
			result[key] = value === null || value === undefined ? '' : String(value);
		}
	}
	return result;
}

/**
 * @param {{
 *   repoRoot?: string;
 *   farinDir?: string;
 *   renderScriptPath?: string;
 *   supabaseAuthOverridePath?: string;
 *   env?: NodeJS.ProcessEnv;
 *   quiet?: boolean;
 *   skipDockerBuildx?: boolean;
 * }} [options]
 */
export async function runFarinChecks(options = {}) {
	const repoRoot = options.repoRoot ?? resolve('.');
	const farinDir = options.farinDir ?? join(repoRoot, 'ops/farin');
	const env = options.env ?? process.env;
	const stdio = options.quiet ? 'pipe' : 'inherit';
	const dockerfilePath = join(farinDir, 'Dockerfile');
	const composePath = join(farinDir, 'compose.yaml');
	const caddyFragmentPath = join(farinDir, 'Caddyfile.fragment');
	const supabaseAuthRenderPath =
		options.renderScriptPath ?? join(farinDir, 'supabase-auth/render.mjs');
	const supabaseAuthOverridePath =
		options.supabaseAuthOverridePath ?? join(farinDir, 'supabase-auth/docker-compose.override.yml');

	assert.ok(existsSync(dockerfilePath), 'Missing ops/farin/Dockerfile.');
	assert.ok(existsSync(composePath), 'Missing ops/farin/compose.yaml.');
	assert.ok(existsSync(caddyFragmentPath), 'Missing ops/farin/Caddyfile.fragment.');
	assert.ok(existsSync(supabaseAuthRenderPath), 'Missing ops/farin/supabase-auth/render.mjs.');
	assert.ok(
		existsSync(supabaseAuthOverridePath),
		'Missing ops/farin/supabase-auth/docker-compose.override.yml.'
	);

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

	const envNodeProdIndex = buildStage.lines.findIndex((line) => line === 'ENV NODE_ENV=production');
	const publicEnvDigestArgIndex = buildStage.lines.findIndex(
		(line) => line === 'ARG PUBLIC_ENV_SHA256=unknown'
	);
	const secretBuildRunIndex = buildStage.lines.findIndex(
		(line) =>
			/^RUN\s+/i.test(line) &&
			line.includes('--mount=type=secret,id=production_env,target=/app/.env,required=true') &&
			line.includes('npm run build')
	);
	assert.ok(
		publicEnvDigestArgIndex > envNodeProdIndex && secretBuildRunIndex > publicEnvDigestArgIndex,
		'ops/farin/Dockerfile build stage must declare ARG PUBLIC_ENV_SHA256=unknown after ENV NODE_ENV=production and before RUN --mount=type=secret npm run build.'
	);

	const lastCopyFromBuildIndex = runtimeStage.lines.reduce(
		(lastIdx, line, idx) => (/^COPY\s+.*--from=build\b/i.test(line) ? idx : lastIdx),
		-1
	);
	assert.ok(
		lastCopyFromBuildIndex !== -1,
		'ops/farin/Dockerfile runtime stage must copy artifacts with COPY --from=build.'
	);

	const gitCommitArgIndex = runtimeStage.lines.findIndex(
		(line) => line === 'ARG GIT_COMMIT=unknown'
	);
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
		/^\s+args:\s*\n(?:.*\n)*?\s+PUBLIC_ENV_SHA256:\s*\$\{PUBLIC_ENV_SHA256:-unknown\}/m,
		'ops/farin/compose.yaml must pass PUBLIC_ENV_SHA256: ${PUBLIC_ENV_SHA256:-unknown} under build.args.'
	);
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
	assert.match(
		composeManifest,
		/^\s+env_file:\s*\n\s+-\s+\/etc\/3fp\/build\.env\s*\n\s+-\s+\/etc\/3fp\/production\.env\s*$/m,
		'ops/farin/compose.yaml must load /etc/3fp/build.env before /etc/3fp/production.env under services.web.env_file.'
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

	const shellScripts = collectShellScripts(farinDir);
	for (const requiredScript of requiredShellScripts) {
		assert.ok(shellScripts.includes(requiredScript), `Missing ${requiredScript}.`);
	}

	const bashBin = resolveBashBinary(env);
	execFileSync(bashBin, ['-n', ...shellScripts], {
		cwd: repoRoot,
		env,
		stdio
	});

	ensureShellcheckAvailable(env);
	execFileSync('shellcheck', shellScripts, {
		cwd: repoRoot,
		env,
		stdio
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

		if (!options.skipDockerBuildx) {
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
					env,
					stdio
				}
			);
		}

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
				env,
				stdio
			}
		);

		const supabaseAuthTempDir = join(tempDir, 'supabase-auth');
		const renderedTemplatesDir = join(supabaseAuthTempDir, 'auth-email-templates');
		const supabaseAuthStubPath = join(supabaseAuthTempDir, 'docker-compose.stub.yml');
		await mkdir(renderedTemplatesDir, { recursive: true });

		execFileSync(process.execPath, [supabaseAuthRenderPath, renderedTemplatesDir], {
			cwd: repoRoot,
			env,
			stdio
		});

		const renderedEntries = readdirSync(renderedTemplatesDir, { withFileTypes: true }).filter(
			(entry) => entry.isFile()
		);
		const renderedHtmlFiles = renderedEntries
			.filter((entry) => entry.name.endsWith('.html'))
			.map((entry) => entry.name)
			.sort();
		assert.ok(
			renderedHtmlFiles.length > 0,
			'ops/farin/supabase-auth/render.mjs must generate non-empty HTML templates.'
		);
		assert.equal(
			renderedEntries.length,
			renderedHtmlFiles.length,
			'ops/farin/supabase-auth/render.mjs must only emit .html template files.'
		);

		for (const fileName of renderedHtmlFiles) {
			const html = readFileSync(join(renderedTemplatesDir, fileName), 'utf8').trim();
			assert.ok(html.length > 0, `Rendered Supabase Auth template ${fileName} is empty.`);
			assert.match(
				html,
				/^<!DOCTYPE html>/i,
				`Rendered Supabase Auth template ${fileName} must start with <!DOCTYPE html>.`
			);
			assert.match(
				html,
				/<\/html>$/i,
				`Rendered Supabase Auth template ${fileName} must end with </html>.`
			);
		}

		const supabaseAuthStub = [
			'services:',
			'  auth:',
			'    image: supabase/gotrue:v2.180.0',
			''
		].join('\n');
		await writeFile(supabaseAuthStubPath, supabaseAuthStub, { mode: 0o600 });

		execFileSync(
			'docker',
			[
				'compose',
				'--project-directory',
				supabaseAuthTempDir,
				'-f',
				supabaseAuthStubPath,
				'-f',
				supabaseAuthOverridePath,
				'config',
				'--quiet'
			],
			{
				cwd: repoRoot,
				env,
				stdio
			}
		);

		const resolvedAuthConfigRaw = execFileSync(
			'docker',
			[
				'compose',
				'--project-directory',
				supabaseAuthTempDir,
				'-f',
				supabaseAuthStubPath,
				'-f',
				supabaseAuthOverridePath,
				'config',
				'--format',
				'json'
			],
			{
				cwd: repoRoot,
				env,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', stdio]
			}
		);
		const resolvedAuthConfig = JSON.parse(resolvedAuthConfigRaw);
		const authService = resolvedAuthConfig?.services?.auth;
		const templateService = resolvedAuthConfig?.services?.['auth-email-templates'];
		assert.ok(authService, 'Resolved Supabase Auth Compose config is missing services.auth.');
		assert.ok(
			templateService,
			'Resolved Supabase Auth Compose config is missing services.auth-email-templates.'
		);
		assert.equal(
			authService.depends_on?.['auth-email-templates']?.condition,
			'service_healthy',
			'services.auth must depend on auth-email-templates with condition: service_healthy.'
		);

		const commandTokens = Array.isArray(templateService.command)
			? templateService.command.map(String)
			: typeof templateService.command === 'string'
				? templateService.command.trim().split(/\s+/)
				: [];
		const listenFlagIndex = commandTokens.indexOf('--listen');
		const listenArg = listenFlagIndex >= 0 ? (commandTokens[listenFlagIndex + 1] ?? '') : '';
		const listenMatch = listenArg.match(/(?:^|:)(\d+)$/);
		assert.ok(
			listenMatch,
			'services.auth-email-templates command must specify a numeric --listen port.'
		);
		const listenPort = listenMatch[1];

		const rootFlagIndex = commandTokens.indexOf('--root');
		const rootArg = rootFlagIndex >= 0 ? (commandTokens[rootFlagIndex + 1] ?? '') : '';
		assert.ok(
			rootArg.startsWith('/'),
			'services.auth-email-templates command must specify --root.'
		);
		assert.ok(
			Array.isArray(templateService.volumes) &&
				templateService.volumes.some((vol) => vol?.target === rootArg && vol?.read_only === true),
			`services.auth-email-templates must mount a read-only volume at ${rootArg}.`
		);

		const healthcheck = templateService.healthcheck;
		assert.ok(
			healthcheck && healthcheck.disable !== true,
			'services.auth-email-templates must define an active healthcheck.'
		);
		assert.ok(
			Array.isArray(healthcheck.test) &&
				healthcheck.test.length >= 2 &&
				healthcheck.test[0] !== 'NONE',
			'services.auth-email-templates healthcheck.test must define a probe command.'
		);
		if (healthcheck.test[0] === 'CMD') {
			assert.ok(
				typeof healthcheck.test[1] === 'string' &&
					healthcheck.test[1].trim().length > 0 &&
					!/^https?:\/\//i.test(healthcheck.test[1]),
				'services.auth-email-templates CMD healthcheck must start with an executable name.'
			);
		}
		const healthcheckTokens =
			healthcheck.test[0] === 'CMD-SHELL'
				? String(healthcheck.test[1] ?? '')
						.split(/[\s'"]+/)
						.filter(Boolean)
				: healthcheck.test.slice(1).map(String);
		const healthcheckUrls = healthcheckTokens.filter((token) => /^https?:\/\//i.test(token));
		assert.ok(
			healthcheckUrls.length > 0,
			'services.auth-email-templates healthcheck.test must probe an HTTP template URL.'
		);
		for (const rawProbeUrl of healthcheckUrls) {
			let probeUrl;
			try {
				probeUrl = new URL(rawProbeUrl);
			} catch {
				assert.fail(`Invalid healthcheck URL in auth-email-templates: ${rawProbeUrl}`);
			}
			assert.equal(
				probeUrl.protocol,
				'http:',
				`auth-email-templates healthcheck URL must use http:: ${rawProbeUrl}`
			);
			assert.ok(
				probeUrl.hostname === '127.0.0.1' || probeUrl.hostname === 'localhost',
				`auth-email-templates healthcheck URL must target loopback: ${rawProbeUrl}`
			);
			assert.equal(
				probeUrl.port,
				listenPort,
				`auth-email-templates healthcheck port must match --listen :${listenPort}: ${rawProbeUrl}`
			);
			assert.ok(
				/^\/[^/]+\.html$/.test(probeUrl.pathname) && !probeUrl.search && !probeUrl.hash,
				`auth-email-templates healthcheck URL must reference a top-level .html template: ${rawProbeUrl}`
			);
			const probeFileName = probeUrl.pathname.slice(1);
			assert.ok(
				renderedHtmlFiles.includes(probeFileName),
				`auth-email-templates healthcheck target ${probeFileName} is not rendered by render.mjs.`
			);
		}

		const authEnv = normalizeComposeEnvironment(authService.environment);
		const templateEntries = Object.entries(authEnv)
			.filter(([key]) => key.startsWith('GOTRUE_MAILER_TEMPLATES_'))
			.sort(([a], [b]) => a.localeCompare(b));
		assert.ok(
			templateEntries.length > 0,
			'services.auth.environment must define GOTRUE_MAILER_TEMPLATES_* URLs.'
		);

		/** @type {string[]} */
		const composeTemplateFiles = [];
		for (const [envKey, rawUrl] of templateEntries) {
			assert.ok(rawUrl.trim().length > 0, `${envKey} must be a non-empty URL.`);
			let parsedUrl;
			try {
				parsedUrl = new URL(rawUrl);
			} catch {
				assert.fail(`Invalid URL in ${envKey}: ${rawUrl}`);
			}
			assert.equal(parsedUrl.protocol, 'http:', `${envKey} must use http:: ${rawUrl}`);
			assert.equal(
				parsedUrl.hostname,
				'auth-email-templates',
				`${envKey} must target host auth-email-templates: ${rawUrl}`
			);
			assert.equal(
				parsedUrl.port,
				listenPort,
				`${envKey} port must match auth-email-templates --listen :${listenPort}: ${rawUrl}`
			);
			assert.ok(
				/^\/[^/]+\.html$/.test(parsedUrl.pathname) && !parsedUrl.search && !parsedUrl.hash,
				`${envKey} must reference a top-level .html file: ${rawUrl}`
			);
			composeTemplateFiles.push(parsedUrl.pathname.slice(1));
		}

		const uniqueComposeTemplateFiles = [...new Set(composeTemplateFiles)].sort();
		assert.equal(
			uniqueComposeTemplateFiles.length,
			composeTemplateFiles.length,
			'GOTRUE_MAILER_TEMPLATES_* entries must map to distinct HTML filenames.'
		);
		assert.deepEqual(
			renderedHtmlFiles,
			uniqueComposeTemplateFiles,
			'Rendered Supabase Auth HTML filenames must match GOTRUE_MAILER_TEMPLATES_* URLs.'
		);

		if (!options.quiet) {
			console.log(
				'Farin shell scripts, Dockerfile, Compose manifest, and Supabase Auth assets passed validation.'
			);
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		await runFarinChecks();
	} catch (error) {
		if (error instanceof ShellcheckMissingError) {
			console.error(error.message);
			process.exit(1);
		}
		throw error;
	}
}
