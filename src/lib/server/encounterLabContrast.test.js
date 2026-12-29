import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return readFileSync(resolve(ROOT_DIR, relativePath), 'utf8');
}

/**
 * Parse `--color-<name>: oklch(L% C Hdeg|none);` definitions from src/3fp.css.
 * @param {string} css
 * @returns {Record<string, [number, number, number]>} linear sRGB triples in [0, 1]
 */
function parseThemeLinearRgb(css) {
	/** @type {Record<string, [number, number, number]>} */
	const tokens = {};
	const pattern =
		/--color-([a-z]+-\d+):\s*oklch\(\s*([\d.]+)%\s+([\d.]+)\s+(none|[\d.]+deg)\s*\);/g;

	for (const match of css.matchAll(pattern)) {
		const [, name, lightnessPct, chromaStr, hueStr] = match;
		const L = Number.parseFloat(lightnessPct) / 100;
		const C = Number.parseFloat(chromaStr);
		const H = hueStr === 'none' ? 0 : Number.parseFloat(hueStr);
		const hueRad = (H * Math.PI) / 180;
		const a = C * Math.cos(hueRad);
		const b = C * Math.sin(hueRad);

		const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
		const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
		const s_ = L - 0.0894841775 * a - 1.291485548 * b;

		const l = l_ ** 3;
		const m = m_ ** 3;
		const s = s_ ** 3;

		const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
		const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
		const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

		tokens[name] = [
			Math.max(0, Math.min(1, r)),
			Math.max(0, Math.min(1, g)),
			Math.max(0, Math.min(1, bl))
		];
	}

	return tokens;
}

/**
 * @param {[number, number, number]} rgb
 */
function relativeLuminance([r, g, b]) {
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * @param {[number, number, number]} c1
 * @param {[number, number, number]} c2
 */
function contrastRatio(c1, c2) {
	const l1 = relativeLuminance(c1);
	const l2 = relativeLuminance(c2);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Extract the `<style>` block from a Svelte component.
 * @param {string} source
 */
function extractStyleBlock(source) {
	const match = source.match(/<style[^>]*>([\s\S]*?)<\/style>/);
	assert.ok(match, 'Expected a <style> block in EncounterLab.svelte');
	return match[1];
}

/**
 * Extract the declaration body of a top-level CSS rule by exact selector.
 * @param {string} css
 * @param {string} selector
 */
function extractCssRule(css, selector) {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm');
	const match = css.match(pattern);
	assert.ok(match, `Expected CSS rule for selector ${JSON.stringify(selector)}`);
	return match[1];
}

/**
 * Extract a CSS property value from a rule body.
 * @param {string} ruleBody
 * @param {string} property
 */
function extractCssProperty(ruleBody, property) {
	const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern = new RegExp(`(?:^|;|\\n)\\s*${escaped}\\s*:\\s*([^;]+);`);
	const match = ruleBody.match(pattern);
	assert.ok(match, `Expected property ${JSON.stringify(property)} in CSS rule`);
	return match[1].trim();
}

/**
 * Parse custom property aliases like `--ink: var(--color-secondary-950);` from a rule body.
 * @param {string} ruleBody
 * @returns {Record<string, string>}
 */
function parseLocalVarAliases(ruleBody) {
	/** @type {Record<string, string>} */
	const aliases = {};
	const pattern = /(--[a-z0-9-]+)\s*:\s*([^;]+);/g;
	for (const match of ruleBody.matchAll(pattern)) {
		aliases[match[1]] = match[2].trim();
	}
	return aliases;
}

/**
 * Resolve a CSS token expression (e.g. `var(--ink)`, `var(--color-secondary-50)`,
 * or `2px solid var(--color-surface-300)`) to its `--color-<name>` token key.
 * @param {string} value
 * @param {Record<string, string>} localVars
 * @param {Record<string, string>} themeAliases
 */
function resolveColorTokenName(value, localVars, themeAliases) {
	let current = value;
	for (let depth = 0; depth < 8; depth += 1) {
		const varMatch = current.match(/var\(\s*(--[a-z0-9-]+)\s*\)/);
		assert.ok(varMatch, `Expected a CSS custom property var(...) in ${JSON.stringify(value)}`);
		const varName = varMatch[1];
		if (varName.startsWith('--color-')) {
			const aliasTarget = themeAliases[varName];
			if (aliasTarget) {
				current = aliasTarget;
				continue;
			}
			return varName.slice('--color-'.length);
		}
		const localTarget = localVars[varName];
		assert.ok(localTarget, `Unable to resolve local CSS variable ${varName}`);
		current = localTarget;
	}
	assert.fail(`Exceeded CSS variable resolution depth for ${JSON.stringify(value)}`);
}

/**
 * Parse `--color-<alias>: var(--color-<target>);` definitions from src/3fp.css.
 * @param {string} css
 * @returns {Record<string, string>}
 */
function parseThemeAliases(css) {
	/** @type {Record<string, string>} */
	const aliases = {};
	const pattern = /(--color-[a-z0-9-]+):\s*(var\(--color-[a-z0-9-]+\));/g;
	for (const match of css.matchAll(pattern)) {
		aliases[match[1]] = match[2];
	}
	return aliases;
}

test('EncounterLab .swipe-cue text meets WCAG 2.1 AA (>= 4.5:1) on .scene-wrap background', () => {
	const themeCss = readRepoFile('src/3fp.css');
	const encounterLab = readRepoFile('src/lib/components/safety-report/EncounterLab.svelte');
	const tokens = parseThemeLinearRgb(themeCss);
	const themeAliases = parseThemeAliases(themeCss);
	const styleCss = extractStyleBlock(encounterLab);

	const labRule = extractCssRule(styleCss, '.lab');
	const sceneWrapRule = extractCssRule(styleCss, '.scene-wrap');
	const swipeCueRule = extractCssRule(styleCss, '.swipe-cue');
	const localVars = parseLocalVarAliases(labRule);

	const sceneBgToken = resolveColorTokenName(
		extractCssProperty(sceneWrapRule, 'background'),
		localVars,
		themeAliases
	);
	const swipeCueToken = resolveColorTokenName(
		extractCssProperty(swipeCueRule, 'color'),
		localVars,
		themeAliases
	);

	assert.equal(sceneBgToken, 'secondary-800');
	assert.equal(swipeCueToken, 'secondary-50');
	assert.notEqual(
		swipeCueToken,
		'surface-50',
		'Expected .swipe-cue to stay distinct from primary white header text'
	);

	const sceneBg = tokens[sceneBgToken];
	const swipeCueFg = tokens[swipeCueToken];
	const oldSwipeCueFg = tokens['secondary-200'];
	assert.ok(sceneBg, `Missing --color-${sceneBgToken} in src/3fp.css`);
	assert.ok(swipeCueFg, `Missing --color-${swipeCueToken} in src/3fp.css`);
	assert.ok(oldSwipeCueFg, 'Missing --color-secondary-200 in src/3fp.css');

	const ratio = contrastRatio(swipeCueFg, sceneBg);
	const oldRatio = contrastRatio(oldSwipeCueFg, sceneBg);

	assert.ok(
		ratio >= 4.5,
		`Expected .swipe-cue (--color-${swipeCueToken}) on .scene-wrap (--color-${sceneBgToken}) to be >= 4.5:1, got ${ratio.toFixed(2)}:1`
	);
	assert.ok(
		oldRatio < 4.5,
		`Expected retired --color-secondary-200 on --color-secondary-800 to remain below 4.5:1, got ${oldRatio.toFixed(2)}:1`
	);
});

test('EncounterLab unselected .mode-list button border meets WCAG 2.1 AA (>= 3.0:1) against both .lab and button fill', () => {
	const themeCss = readRepoFile('src/3fp.css');
	const encounterLab = readRepoFile('src/lib/components/safety-report/EncounterLab.svelte');
	const tokens = parseThemeLinearRgb(themeCss);
	const themeAliases = parseThemeAliases(themeCss);
	const styleCss = extractStyleBlock(encounterLab);

	const labRule = extractCssRule(styleCss, '.lab');
	const modeButtonRule = extractCssRule(styleCss, '.mode-list button');
	const localVars = parseLocalVarAliases(labRule);

	const labBgToken = resolveColorTokenName(
		extractCssProperty(labRule, 'background'),
		localVars,
		themeAliases
	);
	const buttonFillToken = resolveColorTokenName(
		extractCssProperty(modeButtonRule, 'background'),
		localVars,
		themeAliases
	);
	const buttonBorderProp = extractCssProperty(modeButtonRule, 'border');
	assert.match(buttonBorderProp, /^2px\s+solid\s+/);
	const buttonBorderToken = resolveColorTokenName(buttonBorderProp, localVars, themeAliases);

	assert.equal(labBgToken, 'secondary-950');
	assert.equal(buttonFillToken, 'secondary-800');
	assert.equal(buttonBorderToken, 'surface-300');

	const labBg = tokens[labBgToken];
	const buttonFill = tokens[buttonFillToken];
	const buttonBorder = tokens[buttonBorderToken];
	const surface400 = tokens['surface-400'];
	const surface500 = tokens['surface-500'];
	assert.ok(labBg, `Missing --color-${labBgToken} in src/3fp.css`);
	assert.ok(buttonFill, `Missing --color-${buttonFillToken} in src/3fp.css`);
	assert.ok(buttonBorder, `Missing --color-${buttonBorderToken} in src/3fp.css`);
	assert.ok(surface400, 'Missing --color-surface-400 in src/3fp.css');
	assert.ok(surface500, 'Missing --color-surface-500 in src/3fp.css');

	const borderToContainer = contrastRatio(buttonBorder, labBg);
	const borderToFill = contrastRatio(buttonBorder, buttonFill);

	assert.ok(
		borderToContainer >= 3.0,
		`Expected .mode-list button border (--color-${buttonBorderToken}) vs .lab (--color-${labBgToken}) to be >= 3.0:1, got ${borderToContainer.toFixed(2)}:1`
	);
	assert.ok(
		borderToFill >= 3.0,
		`Expected .mode-list button border (--color-${buttonBorderToken}) vs fill (--color-${buttonFillToken}) to be >= 3.0:1, got ${borderToFill.toFixed(2)}:1`
	);
	assert.ok(
		contrastRatio(surface500, buttonFill) < 3.0,
		'Expected retired --color-surface-500 border vs button fill to remain below 3.0:1'
	);
	assert.ok(
		contrastRatio(surface400, buttonFill) < 3.0,
		'Expected --color-surface-400 border vs button fill to remain below 3.0:1'
	);
});
