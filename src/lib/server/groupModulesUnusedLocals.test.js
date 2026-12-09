import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

test('scoped group modules report zero TS6133 unused-local diagnostics', () => {
	const repoRoot = path.resolve(import.meta.dirname, '../../..');
	const tsconfigPath = path.join(repoRoot, 'tsconfig.json');
	const scopedModules = [
		'src/lib/server/groupNewsPublic.js',
		'src/lib/server/groupNewsCore.js',
		'src/lib/server/groupNewsArchive.js',
		'src/lib/server/groupNews.js',
		'src/lib/groups/groupNewsArchiveView.js',
		'src/lib/server/groupSearch.js',
		'src/lib/server/groupOwnerInvites.js',
		'src/lib/groups/ownerInviteHint.js',
		'src/lib/groups/contactLinks.js',
		'src/lib/server/hostGroupDirectory.js',
		'src/routes/admin/groups/outreach/+page.server.js',
		'src/lib/server/groupPresencePublish.js',
		'src/lib/groups/presenceStudio.js',
		'src/lib/groups/groupContext.js',
		'src/lib/server/groupSites.js',
		'src/lib/server/groupSnapshots.js',
		'src/lib/server/social/ai.js',
		'src/lib/server/social/auth.js',
		'src/lib/server/social/comments.js',
		'src/lib/server/social/crypto.js',
		'src/lib/server/social/db.js',
		'src/lib/server/social/media.js',
		'src/lib/server/social/meta/client.js',
		'src/lib/server/social/meta/comments.js',
		'src/lib/server/social/meta/normalize.js',
		'src/lib/server/social/meta/oauth.js',
		'src/lib/server/social/meta/permissions.js',
		'src/lib/server/social/meta/publish.js',
		'src/lib/server/social/meta/tokens.js',
		'src/lib/server/social/permissions.js',
		'src/lib/server/social/postRoutes.js',
		'src/lib/server/social/publish.js',
		'src/lib/server/social/scheduler.js',
		'src/lib/server/social/types.js'
	];

	const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
	assert.equal(configFile.error, undefined, 'Expected tsconfig.json to parse without errors');

	const rawConfig = existsSync(path.join(repoRoot, '.svelte-kit/tsconfig.json'))
		? configFile.config
		: { ...configFile.config, extends: undefined };
	const parsedConfig = ts.parseJsonConfigFileContent(
		rawConfig,
		ts.sys,
		repoRoot,
		{
			allowJs: true,
			checkJs: true,
			noUnusedLocals: true,
			noEmit: true
		},
		tsconfigPath
	);

	const resolvedModules = scopedModules.map((relativePath) => path.join(repoRoot, relativePath));
	const virtualProbePath = path.join(
		repoRoot,
		'src/lib/server/__ts6133_group_unused_local_probe__.js'
	);
	const virtualProbeSource =
		'function unusedLocalProbe() {\n\treturn 1;\n}\nexport const ok = 1;\n';

	const baseHost = ts.createCompilerHost(parsedConfig.options, true);
	/** @type {ts.CompilerHost} */
	const host = {
		...baseHost,
		fileExists(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return true;
			return baseHost.fileExists(fileName);
		},
		readFile(fileName) {
			if (path.resolve(fileName) === virtualProbePath) return virtualProbeSource;
			return baseHost.readFile(fileName);
		},
		getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
			if (path.resolve(fileName) === virtualProbePath) {
				return ts.createSourceFile(
					fileName,
					virtualProbeSource,
					languageVersion,
					true,
					ts.ScriptKind.JS
				);
			}
			return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
		}
	};

	const program = ts.createProgram({
		rootNames: [...resolvedModules, virtualProbePath],
		options: parsedConfig.options,
		host
	});

	const probeFile = program.getSourceFile(virtualProbePath);
	assert.ok(probeFile, 'Expected virtual probe source file in TypeScript program');
	const probeTs6133 = program
		.getSemanticDiagnostics(probeFile)
		.filter((diagnostic) => diagnostic.code === 6133);
	assert.equal(probeTs6133.length, 1, 'Expected TS6133 harness to detect unused local function');

	/** @type {string[]} */
	const unusedLocalDiagnostics = [];
	for (const relativePath of scopedModules) {
		const absolutePath = path.join(repoRoot, relativePath);
		const sourceFile = program.getSourceFile(absolutePath);
		assert.ok(sourceFile, `Expected ${relativePath} to be loaded by TypeScript`);

		for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
			if (diagnostic.code !== 6133) continue;
			const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
			const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
			unusedLocalDiagnostics.push(
				`${relativePath}:${position.line + 1}:${position.character + 1} TS6133: ${message}`
			);
		}
	}

	assert.deepEqual(unusedLocalDiagnostics, []);
});

test('group social and presence views omit removed unused icon imports', () => {
	const repoRoot = path.resolve(import.meta.dirname, '../../..');
	const removedImportsByFile = [
		{
			relativePath: 'src/lib/components/groups/GroupSocialManager.svelte',
			symbols: ['IconCornerDownRight', 'IconPlay', 'IconMoreVertical']
		},
		{
			relativePath: 'src/routes/groups/[slug]/manage/presence/+page.svelte',
			symbols: ['BrandDiscord', 'BrandMastodon']
		}
	];

	for (const { relativePath, symbols } of removedImportsByFile) {
		const source = readFileSync(path.join(repoRoot, relativePath), 'utf8');
		for (const symbol of symbols) {
			assert.doesNotMatch(
				source,
				new RegExp(`\\bimport\\s+${symbol}\\b`),
				`Expected ${relativePath} not to reintroduce unused import ${symbol}`
			);
		}
	}
});
