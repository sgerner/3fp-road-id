import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const WCAG_AA_NORMAL_TEXT = 4.5;

/**
 * @typedef {{ l: number, a: number, b: number }} OklabColor
 * @typedef {{ r: number, g: number, b: number }} SrgbColor
 */

/**
 * @param {string} relativePath
 */
function readRepoFile(relativePath) {
	return readFileSync(resolve(ROOT_DIR, relativePath), 'utf8');
}

/**
 * @param {number} value
 */
function clamp01(value) {
	return Math.min(1, Math.max(0, value));
}

/**
 * @param {string} css
 * @param {string} tokenName
 * @returns {OklabColor}
 */
function readOklchToken(css, tokenName) {
	const escaped = tokenName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const match = css.match(
		new RegExp(`${escaped}:\\s*oklch\\(([\\d.]+)%\\s+([\\d.]+)\\s+(none|[\\d.]+deg)\\);`)
	);
	assert.ok(match, `Expected OKLCH token ${tokenName} in src/3fp.css`);

	const l = Number.parseFloat(match[1]) / 100;
	const c = Number.parseFloat(match[2]);
	const hRad = match[3] === 'none' ? 0 : (Number.parseFloat(match[3]) * Math.PI) / 180;

	return {
		l,
		a: c * Math.cos(hRad),
		b: c * Math.sin(hRad)
	};
}

/**
 * @param {OklabColor} fg
 * @param {number} fgWeight
 * @param {OklabColor} bg
 * @returns {OklabColor}
 */
function mixOklab(fg, fgWeight, bg) {
	const bgWeight = 1 - fgWeight;
	return {
		l: fg.l * fgWeight + bg.l * bgWeight,
		a: fg.a * fgWeight + bg.a * bgWeight,
		b: fg.b * fgWeight + bg.b * bgWeight
	};
}

/**
 * @param {number} channel
 */
function linearToSrgb(channel) {
	const clamped = clamp01(channel);
	return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

/**
 * @param {number} channel
 */
function srgbToLinear(channel) {
	const clamped = clamp01(channel);
	return clamped <= 0.04045 ? clamped / 12.92 : ((clamped + 0.055) / 1.055) ** 2.4;
}

/**
 * @param {OklabColor} oklab
 * @returns {SrgbColor}
 */
function oklabToSrgb(oklab) {
	const lPrime = oklab.l + 0.3963377774 * oklab.a + 0.2158037573 * oklab.b;
	const mPrime = oklab.l - 0.1055613458 * oklab.a - 0.0638541728 * oklab.b;
	const sPrime = oklab.l - 0.0894841775 * oklab.a - 1.291485548 * oklab.b;

	const l = lPrime ** 3;
	const m = mPrime ** 3;
	const s = sPrime ** 3;

	return {
		r: linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
		g: linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
		b: linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
	};
}

/**
 * @param {SrgbColor} fg
 * @param {number} alpha
 * @param {SrgbColor} bg
 * @returns {SrgbColor}
 */
function compositeSrgb(fg, alpha, bg) {
	const invAlpha = 1 - alpha;
	return {
		r: fg.r * alpha + bg.r * invAlpha,
		g: fg.g * alpha + bg.g * invAlpha,
		b: fg.b * alpha + bg.b * invAlpha
	};
}

/**
 * @param {SrgbColor} color
 */
function relativeLuminance(color) {
	return (
		0.2126 * srgbToLinear(color.r) + 0.7152 * srgbToLinear(color.g) + 0.0722 * srgbToLinear(color.b)
	);
}

/**
 * @param {SrgbColor} fg
 * @param {SrgbColor} bg
 */
function contrastRatio(fg, bg) {
	const l1 = relativeLuminance(fg);
	const l2 = relativeLuminance(bg);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

test('root layout uses dark surface ink tokens in light mode for header brand, hovered profile items, and active theme label', () => {
	const layout = readRepoFile('src/routes/+layout.svelte');

	const brandIdx = layout.indexOf('3 Feet Please\n');
	assert.ok(brandIdx >= 0, 'Expected header brand text in src/routes/+layout.svelte');
	const brandSnippet = layout.slice(Math.max(0, brandIdx - 120), brandIdx + 40);
	assert.match(
		brandSnippet,
		/<p class="text-surface-950-50 m-0 truncate text-lg font-bold tracking-wide">/,
		'Header brand text must use text-surface-950-50'
	);
	assert.doesNotMatch(
		brandSnippet,
		/text-primary-950-50/,
		'Header brand text must not use low-contrast text-primary-950-50'
	);

	const themeIdx = layout.indexOf('id="profile-menu-theme-label"');
	assert.ok(themeIdx >= 0, 'Expected Color theme menu item in src/routes/+layout.svelte');
	const themeSnippet = layout.slice(themeIdx, themeIdx + 260);
	assert.match(
		themeSnippet,
		/<span class="flex items-center gap-1 text-xs">\s*<span class="profile-menu-theme-value font-semibold"\s*>\{activeThemeLabel\}<\/span\s*>/s,
		'Active theme label must use .profile-menu-theme-value without opacity-80'
	);
	assert.doesNotMatch(
		themeSnippet,
		/opacity-80|text-primary-600-400/,
		'Active theme label must not use opacity-80 or text-primary-600-400'
	);

	assert.match(
		layout,
		/\.profile-menu-item:hover\s*\{\s*background:\s*color-mix\(in oklab,\s*var\(--color-primary-500\)\s+14%,\s*transparent\);\s*color:\s*light-dark\(var\(--color-surface-950\),\s*var\(--color-primary-300\)\);\s*\}/s,
		'.profile-menu-item:hover must use --color-surface-950 in light mode and --color-primary-300 in dark mode'
	);
	assert.match(
		layout,
		/\.profile-menu-theme-value\s*\{\s*color:\s*light-dark\(var\(--color-surface-900\),\s*var\(--color-primary-400\)\);\s*\}/s,
		'.profile-menu-theme-value must use --color-surface-900 in light mode and --color-primary-400 in dark mode'
	);
});

test('mobile and desktop login forms use WCAG AA feedback and helper text tokens', () => {
	const layout = readRepoFile('src/routes/+layout.svelte');

	const mobileStart = layout.indexOf('id="login-dialog-title-mobile"');
	const desktopStart = layout.indexOf('id="login-dialog-title-desktop"');
	assert.ok(mobileStart >= 0, 'Expected mobile login dialog in src/routes/+layout.svelte');
	assert.ok(
		desktopStart > mobileStart,
		'Expected desktop login popover in src/routes/+layout.svelte'
	);

	const desktopEnd = layout.indexOf('</form>', desktopStart);
	assert.ok(desktopEnd > desktopStart, 'Expected closing </form> for desktop login popover');

	const forms = [
		{ label: 'Mobile login dialog', snippet: layout.slice(mobileStart, desktopStart) },
		{ label: 'Desktop login popover', snippet: layout.slice(desktopStart, desktopEnd) }
	];

	for (const { label, snippet } of forms) {
		assert.match(
			snippet,
			/role="alert"\s+class="[^"]*\btext-error-800\b[^"]*\bdark:text-error-400\b[^"]*"/,
			`${label} error alert must use text-error-800 dark:text-error-400`
		);
		assert.match(
			snippet,
			/role="status"[^>]*class="[^"]*\btext-success-900\b[^"]*\bdark:text-success-400\b[^"]*"/s,
			`${label} status message must use text-success-900 dark:text-success-400`
		);
		assert.match(
			snippet,
			/class="[^"]*\btext-surface-700-300\b[^"]*"[^>]*>\s*Use the same form to log in or create an account\./s,
			`${label} helper note must use text-surface-700-300`
		);
		assert.doesNotMatch(
			snippet,
			/text-error-600-400|text-success-600-400|text-surface-600-400/,
			`${label} must not use failing 600-400 contrast tokens`
		);
	}
});

test('3fp theme tokens meet WCAG 2.1 AA (>= 4.5:1) contrast in both light and dark modes for root layout elements', () => {
	const css = readRepoFile('src/3fp.css');

	const primary300 = readOklchToken(css, '--color-primary-300');
	const primary400 = readOklchToken(css, '--color-primary-400');
	const primary500 = readOklchToken(css, '--color-primary-500');
	const error400 = readOklchToken(css, '--color-error-400');
	const error800 = readOklchToken(css, '--color-error-800');
	const success400 = readOklchToken(css, '--color-success-400');
	const success900 = readOklchToken(css, '--color-success-900');
	const surface50 = readOklchToken(css, '--color-surface-50');
	const surface100 = readOklchToken(css, '--color-surface-100');
	const surface300 = readOklchToken(css, '--color-surface-300');
	const surface700 = readOklchToken(css, '--color-surface-700');
	const surface900 = readOklchToken(css, '--color-surface-900');
	const surface950 = readOklchToken(css, '--color-surface-950');

	const primary300Srgb = oklabToSrgb(primary300);
	const primary400Srgb = oklabToSrgb(primary400);
	const primary500Srgb = oklabToSrgb(primary500);
	const error400Srgb = oklabToSrgb(error400);
	const error800Srgb = oklabToSrgb(error800);
	const success400Srgb = oklabToSrgb(success400);
	const success900Srgb = oklabToSrgb(success900);
	const surface50Srgb = oklabToSrgb(surface50);
	const surface100Srgb = oklabToSrgb(surface100);
	const surface300Srgb = oklabToSrgb(surface300);
	const surface700Srgb = oklabToSrgb(surface700);
	const surface900Srgb = oklabToSrgb(surface900);
	const surface950Srgb = oklabToSrgb(surface950);

	const headerLightLeftStop = oklabToSrgb(mixOklab(primary500, 0.28, surface50));
	const headerDarkLeftStop = oklabToSrgb(mixOklab(primary500, 0.28, surface950));
	const menuHoverLightBg = compositeSrgb(primary500Srgb, 0.14, surface100Srgb);
	const menuHoverDarkBg = compositeSrgb(primary500Srgb, 0.14, surface900Srgb);

	/** @type {Array<{ label: string, ratio: number }>} */
	const checks = [
		{
			label: 'Header brand text (light mode)',
			ratio: contrastRatio(surface950Srgb, headerLightLeftStop)
		},
		{
			label: 'Header brand text (dark mode)',
			ratio: contrastRatio(surface50Srgb, headerDarkLeftStop)
		},
		{
			label: 'Hovered profile menu item (light mode)',
			ratio: contrastRatio(surface950Srgb, menuHoverLightBg)
		},
		{
			label: 'Hovered profile menu item (dark mode)',
			ratio: contrastRatio(primary300Srgb, menuHoverDarkBg)
		},
		{
			label: 'Active color theme label resting (light mode)',
			ratio: contrastRatio(surface900Srgb, surface100Srgb)
		},
		{
			label: 'Active color theme label hovered (light mode)',
			ratio: contrastRatio(surface900Srgb, menuHoverLightBg)
		},
		{
			label: 'Active color theme label resting (dark mode)',
			ratio: contrastRatio(primary400Srgb, surface900Srgb)
		},
		{
			label: 'Active color theme label hovered (dark mode)',
			ratio: contrastRatio(primary400Srgb, menuHoverDarkBg)
		},
		{
			label: 'Login error alert (light mode)',
			ratio: contrastRatio(error800Srgb, surface100Srgb)
		},
		{
			label: 'Login error alert (dark mode)',
			ratio: contrastRatio(error400Srgb, surface900Srgb)
		},
		{
			label: 'Login status message (light mode)',
			ratio: contrastRatio(success900Srgb, surface100Srgb)
		},
		{
			label: 'Login status message (dark mode)',
			ratio: contrastRatio(success400Srgb, surface900Srgb)
		},
		{
			label: 'Login helper note (light mode)',
			ratio: contrastRatio(surface700Srgb, surface100Srgb)
		},
		{
			label: 'Login helper note (dark mode)',
			ratio: contrastRatio(surface300Srgb, surface900Srgb)
		}
	];

	for (const check of checks) {
		assert.ok(
			check.ratio >= WCAG_AA_NORMAL_TEXT,
			`${check.label} contrast ${check.ratio.toFixed(2)}:1 must be >= ${WCAG_AA_NORMAL_TEXT}:1`
		);
	}
});
