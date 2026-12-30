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
 * @param {number} c
 */
function linearToSrgb(c) {
	return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

/**
 * @param {number} c
 */
function srgbToLinear(c) {
	return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Composite foreground over opaque background in sRGB space and return linear sRGB.
 * @param {[number, number, number]} fg
 * @param {[number, number, number]} bg
 * @param {number} alpha
 * @returns {[number, number, number]}
 */
function compositeOver(fg, bg, alpha) {
	return [
		srgbToLinear(linearToSrgb(fg[0]) * alpha + linearToSrgb(bg[0]) * (1 - alpha)),
		srgbToLinear(linearToSrgb(fg[1]) * alpha + linearToSrgb(bg[1]) * (1 - alpha)),
		srgbToLinear(linearToSrgb(fg[2]) * alpha + linearToSrgb(bg[2]) * (1 - alpha))
	];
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

test('ShareButton focus-visible outline uses --control-border-focus with >= 3.0:1 contrast in light and dark modes', () => {
	const themeCss = readRepoFile('src/3fp.css');
	const appCss = readRepoFile('src/app.css');
	const shareButton = readRepoFile('src/lib/components/ui/ShareButton.svelte');
	const tokens = parseThemeLinearRgb(themeCss);

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	// Verify adaptive focus token and color-scheme setup
	assert.match(
		themeCss,
		/--control-border-focus:\s*light-dark\(\s*var\(--color-surface-950\),\s*var\(--color-primary-500\)\s*\);/
	);
	assert.match(appCss, /html\s*\{[^}]*color-scheme:\s*light;/s);
	assert.match(appCss, /html\.dark\s*\{[^}]*color-scheme:\s*dark;/s);

	// Verify ShareButton.svelte uses --control-border-focus on .share-destination:focus-visible
	const focusRuleMatch = shareButton.match(/\.share-destination:focus-visible\s*\{([^}]*)\}/s);
	assert.ok(focusRuleMatch, 'Expected .share-destination:focus-visible rule in ShareButton.svelte');
	const focusRuleBody = focusRuleMatch[1];

	assert.match(
		focusRuleBody,
		/outline:\s*2px\s+solid\s+var\(\s*--control-border-focus,\s*light-dark\(\s*var\(--color-surface-950\),\s*var\(--color-primary-500\)\s*\)\s*\);/s
	);
	assert.doesNotMatch(focusRuleBody, /outline:\s*2px\s+solid\s+var\(--color-primary-500\)/);

	// Verify WCAG 2.1 SC 1.4.11 (>= 3.0:1) on default and hovered share destination surfaces
	const focusPairs = [
		{
			label: 'Share destination focus outline on dialog surface (light)',
			fg: color('surface-950'),
			bg: color('surface-50')
		},
		{
			label: 'Share destination focus outline while hovered (light)',
			fg: color('surface-950'),
			bg: compositeOver(color('primary-500'), color('surface-50'), 0.1)
		},
		{
			label: 'Share destination focus outline on dialog surface (dark)',
			fg: color('primary-500'),
			bg: color('surface-950')
		},
		{
			label: 'Share destination focus outline while hovered (dark)',
			fg: color('primary-500'),
			bg: compositeOver(color('primary-500'), color('surface-950'), 0.1)
		}
	];

	for (const pair of focusPairs) {
		const ratio = contrastRatio(pair.fg, pair.bg);
		assert.ok(ratio >= 3.0, `${pair.label} contrast ${ratio.toFixed(2)}:1 is below required 3.0:1`);
	}
});

test('ShareButton preview eyebrow uses text-surface-700-300 without opacity-50 and meets >= 4.5:1 contrast', () => {
	const themeCss = readRepoFile('src/3fp.css');
	const shareButton = readRepoFile('src/lib/components/ui/ShareButton.svelte');
	const tokens = parseThemeLinearRgb(themeCss);

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	// Verify dialog uses bg-surface-50-950 and preview card eyebrow uses text-surface-700-300 without opacity-50
	assert.match(shareButton, /class="share-dialog\s+bg-surface-50-950\s+text-surface-950-50"/);

	const eyebrowMatch = shareButton.match(/<p\s+class="([^"]*)"[^>]*>\s*3 Feet Please\s*<\/p>/s);
	assert.ok(eyebrowMatch, 'Expected "3 Feet Please" eyebrow paragraph in ShareButton.svelte');
	const eyebrowClasses = eyebrowMatch[1];

	assert.match(eyebrowClasses, /\btext-surface-700-300\b/);
	assert.doesNotMatch(eyebrowClasses, /\bopacity-50\b/);

	// Verify WCAG 2.1 SC 1.4.3 (>= 4.5:1) over bg-surface-500/5 on bg-surface-50 (light) and bg-surface-950 (dark)
	const eyebrowPairs = [
		{
			label: 'Share preview eyebrow on tinted preview card (light)',
			fg: color('surface-700'),
			bg: compositeOver(color('surface-500'), color('surface-50'), 0.05)
		},
		{
			label: 'Share preview eyebrow on tinted preview card (dark)',
			fg: color('surface-300'),
			bg: compositeOver(color('surface-500'), color('surface-950'), 0.05)
		}
	];

	for (const pair of eyebrowPairs) {
		const ratio = contrastRatio(pair.fg, pair.bg);
		assert.ok(ratio >= 4.5, `${pair.label} contrast ${ratio.toFixed(2)}:1 is below required 4.5:1`);
	}
});

test('ShareButton trigger and primary buttons on bg-primary-500 heroes keep dark border with >= 3.0:1 contrast', () => {
	const themeCss = readRepoFile('src/3fp.css');
	const appCss = readRepoFile('src/app.css');
	const shareButton = readRepoFile('src/lib/components/ui/ShareButton.svelte');
	const tokens = parseThemeLinearRgb(themeCss);

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	// Verify ShareButton trigger button applies border-surface-950 alongside preset-tonal-primary and 44px touch floors
	const triggerMatch = shareButton.match(
		/<button\s+type="button"\s+class="([^"]*)"[^>]*aria-haspopup="dialog"/s
	);
	assert.ok(triggerMatch, 'Expected ShareButton trigger <button> in ShareButton.svelte');
	const triggerClasses = triggerMatch[1];
	assert.match(triggerClasses, /\bbtn\b/);
	assert.match(triggerClasses, /\bpreset-tonal-primary\b/);
	assert.match(triggerClasses, /\bborder-surface-950\b/);
	assert.match(triggerClasses, /\bmin-h-11\b/);
	assert.match(triggerClasses, /\bmin-w-11\b/);

	// Verify src/app.css pins primary buttons inside .bg-primary-500 heroes to --color-surface-950
	assert.match(
		appCss,
		/\.app-shell\s+main\s+\.bg-primary-500\s+:where\(\s*\.btn\[class\*='preset-filled-primary'\],\s*\.btn\[class\*='preset-tonal-primary'\]\s*\)\s*\{[^}]*border-color:\s*var\(--color-surface-950\);/s
	);

	// Verify WCAG 2.1 SC 1.4.11 (>= 3.0:1) between --color-surface-950 border and --color-primary-500 hero/fill
	const ratio = contrastRatio(color('surface-950'), color('primary-500'));
	assert.ok(
		ratio >= 3.0,
		`Primary-hero button border contrast ${ratio.toFixed(2)}:1 is below required 3.0:1`
	);
});
