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
 * @param {string} source
 * @param {string} needle
 * @param {number} [before]
 * @param {number} [after]
 */
function sliceAround(source, needle, before = 200, after = 200) {
	const idx = source.indexOf(needle);
	assert.ok(idx >= 0, `Expected to find ${JSON.stringify(needle)}`);
	return source.slice(Math.max(0, idx - before), idx + after);
}

test('src/3fp.css lighter tertiary-300 and surface-300 tokens meet WCAG 2.1 AA (>= 4.5:1) on bg-surface-900', () => {
	const tokens = parseThemeLinearRgb(readRepoFile('src/3fp.css'));

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	const surface900 = color('surface-900');
	const tertiary300Ratio = contrastRatio(color('tertiary-300'), surface900);
	const surface300Ratio = contrastRatio(color('surface-300'), surface900);
	const tertiary500Ratio = contrastRatio(color('tertiary-500'), surface900);
	const surface400Ratio = contrastRatio(color('surface-400'), surface900);

	assert.ok(
		tertiary300Ratio >= 4.5,
		`Expected --color-tertiary-300 on --color-surface-900 to be >= 4.5:1, got ${tertiary300Ratio.toFixed(2)}:1`
	);
	assert.ok(
		surface300Ratio >= 4.5,
		`Expected --color-surface-300 on --color-surface-900 to be >= 4.5:1, got ${surface300Ratio.toFixed(2)}:1`
	);
	assert.ok(
		tertiary500Ratio < 4.5,
		`Expected --color-tertiary-500 on --color-surface-900 to remain below 4.5:1, got ${tertiary500Ratio.toFixed(2)}:1`
	);
	assert.ok(
		surface400Ratio < 4.5,
		`Expected --color-surface-400 on --color-surface-900 to remain below 4.5:1, got ${surface400Ratio.toFixed(2)}:1`
	);
});

test('Learn hero stat labels use text-tertiary-300 on bg-surface-900 while keeping border-t-tertiary-500', () => {
	const learnPage = readRepoFile('src/routes/learn/+page.svelte');
	const guidesBlock = sliceAround(learnPage, '<span>Guides</span>', 320, 40);
	const topicsBlock = sliceAround(learnPage, '<span>Topics</span>', 320, 40);
	const cardHeaderBlock = sliceAround(learnPage, '<span>Guides</span>', 600, 40);

	assert.match(cardHeaderBlock, /\bbg-surface-900\b/);
	assert.match(cardHeaderBlock, /\bborder-t-tertiary-500\b/);

	assert.match(guidesBlock, /\btext-tertiary-300\b/);
	assert.doesNotMatch(guidesBlock, /\btext-tertiary-500\b/);

	assert.match(topicsBlock, /\btext-tertiary-300\b/);
	assert.doesNotMatch(topicsBlock, /\btext-tertiary-500\b/);
});

test('Learn category search status uses text-tertiary-300 inside the bg-surface-900 sticky toolbar', () => {
	const categoryPage = readRepoFile('src/routes/learn/category/[slug]/+page.svelte');
	const statusBlock = sliceAround(categoryPage, '{searchStatusText}', 160, 60);
	const toolbarBlock = sliceAround(categoryPage, '{searchStatusText}', 1400, 60);

	assert.match(toolbarBlock, /\bbg-surface-900\b/);
	assert.match(statusBlock, /\btext-tertiary-300\b/);
	assert.doesNotMatch(statusBlock, /\btext-tertiary-500\b/);
});

test('Merch mission eyebrow uses text-tertiary-300 inside the bg-surface-900 section while keeping border-t-tertiary-500', () => {
	const merchPage = readRepoFile('src/routes/merch/+page.svelte');
	const missionBlock = sliceAround(merchPage, 'Every order counts', 260, 40);

	assert.match(missionBlock, /\bbg-surface-900\b/);
	assert.match(missionBlock, /\bborder-t-tertiary-500\b/);
	assert.match(missionBlock, /\btext-tertiary-300\b/);
	assert.doesNotMatch(missionBlock, /\btext-tertiary-500\b/);
});

test('LearnMediaUploader alt-text character counter uses text-surface-300 inside the bg-surface-900 panel', () => {
	const uploader = readRepoFile('src/lib/components/learn/LearnMediaUploader.svelte');
	const counterBlock = sliceAround(
		uploader,
		'previewAsset.altText.length}/{LEARN_ALT_TEXT_MAX_LENGTH}',
		160,
		80
	);
	const panelBlock = sliceAround(uploader, 'Image alt text', 320, 260);

	assert.match(panelBlock, /\bbg-surface-900\b/);
	assert.match(counterBlock, /\btext-surface-300\b/);
	assert.doesNotMatch(counterBlock, /\btext-surface-400\b/);
});
