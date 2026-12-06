import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TBAG_COLORS } from '#lib/microsites/tempeBicycleActionGroup.js';
import {
	FALLBACK_PALETTES,
	buildMicrositeThemeStyle,
	contrastRatio,
	createScale,
	createSurfaceScale,
	normalizePalette,
	readableTextColor
} from '#lib/microsites/theme.js';
import { THREE_FEET_PLEASE_COLORS } from '#lib/microsites/threeFeetPlease.js';

const HEX_PATTERN = /^#[0-9A-F]{6}$/;
const SCALE_STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
const COLOR_FAMILIES = [
	'primary',
	'secondary',
	'tertiary',
	'surface',
	'success',
	'warning',
	'error'
];

/** @type {Array<{ slug: string, palette: Record<string, string> }>} */
const SAMPLED_CLUB_PALETTES = [
	{
		slug: 'reston-bike-club',
		palette: { primary: '#F59E0B', secondary: '#0EA5E9', accent: '#FB7185', surface: '#111827' }
	},
	{
		slug: 'akron-bicycle-club',
		palette: { primary: '#1E293B', secondary: '#0284C7', accent: '#F97316', surface: '#10161F' }
	},
	{
		slug: 'cascade-bicycle-club',
		palette: { primary: '#16A34A', secondary: '#0EA5E9', accent: '#EAB308', surface: '#10161F' }
	},
	{
		slug: 'five-borough-bike-club',
		palette: { primary: '#2563EB', secondary: '#EF4444', accent: '#F59E0B', surface: '#0F172A' }
	},
	{
		slug: 'major-taylor-chicago',
		palette: { primary: '#111111', secondary: '#DC2626', accent: '#FACC15', surface: '#10161F' }
	},
	{
		slug: 'san-diego-bicycle-club',
		palette: { primary: '#06B6D4', secondary: '#1D4ED8', accent: '#F97316', surface: '#0E1726' }
	},
	{
		slug: 'atlanta-bicycle-coalition',
		palette: { primary: '#F43F5E', secondary: '#8B5CF6', accent: '#14B8A6', surface: '#160F16' }
	},
	{
		slug: 'portland-wheelmen',
		palette: { primary: '#22C55E', secondary: '#14B8A6', accent: '#F97316', surface: '#101A18' }
	},
	{
		slug: 'desert-velo-phoenix',
		palette: { primary: '#EA580C', secondary: '#0891B2', accent: '#FDE047', surface: '#1A120F' }
	},
	{
		slug: 'mile-high-cycling',
		palette: { primary: '#7C3AED', secondary: '#EC4899', accent: '#38BDF8', surface: '#141022' }
	},
	{
		slug: 'twin-cities-bicycling',
		palette: { primary: '#0D9488', secondary: '#6366F1', accent: '#FB923C', surface: '#0F1B1D' }
	},
	{
		slug: 'austin-ridge-riders',
		palette: { primary: '#CA8A04', secondary: '#15803D', accent: '#DC2626', surface: '#171510' }
	},
	{
		slug: 'grizzly-peak-cyclists',
		palette: { primary: '#FACC15', secondary: '#1E3A8A', accent: '#EF4444', surface: '#111827' }
	},
	{
		slug: 'western-wheelers',
		palette: { primary: '#B91C1C', secondary: '#1F2937', accent: '#F59E0B', surface: '#151113' }
	},
	{
		slug: 'charles-river-wheelers',
		palette: { primary: '#1D4ED8', secondary: '#38BDF8', accent: '#FDE047', surface: '#0B1324' }
	},
	{
		slug: 'narragansett-bay-wheelmen',
		palette: { primary: '#0F172A', secondary: '#0EA5E9', accent: '#F43F5E', surface: '#0A0F1C' }
	},
	{
		slug: 'cincinnati-cycle-club',
		palette: { primary: '#DC2626', secondary: '#000000', accent: '#FFFFFF', surface: '#10161F' }
	},
	{
		slug: 'florida-freewheelers',
		palette: { primary: '#38BDF8', secondary: '#FB7185', accent: '#A3E635', surface: '#0D1824' }
	},
	{
		slug: 'blue-grass-cycling',
		palette: { primary: '#1E40AF', secondary: '#60A5FA', accent: '#FBBF24', surface: '#0E1629' }
	},
	{
		slug: 'louisville-bicycle-club',
		palette: { primary: '#EF4444', secondary: '#FDE047', accent: '#3B82F6', surface: '#181113' }
	},
	{
		slug: 'crescent-city-cyclists',
		palette: { primary: '#6D28D9', secondary: '#EAB308', accent: '#10B981', surface: '#151024' }
	},
	{
		slug: 'baltimore-bicycling-club',
		palette: { primary: '#F97316', secondary: '#111827', accent: '#FACC15', surface: '#171311' }
	},
	{
		slug: 'ann-arbor-bicycle-touring',
		palette: { primary: '#15803D', secondary: '#84CC16', accent: '#06B6D4', surface: '#0F1A14' }
	},
	{
		slug: 'kansas-city-bicycle-club',
		palette: { primary: '#0284C7', secondary: '#F43F5E', accent: '#FDE047', surface: '#0E1722' }
	},
	{
		slug: 'gateway-off-road-cyclists',
		palette: { primary: '#84CC16', secondary: '#065F46', accent: '#F97316', surface: '#121910' }
	},
	{
		slug: 'bonneville-cycling-club',
		palette: { primary: '#0891B2', secondary: '#F59E0B', accent: '#EC4899', surface: '#0E1920' }
	},
	{
		slug: 'potomac-pedalers',
		palette: { primary: '#4F46E5', secondary: '#06B6D4', accent: '#F43F5E', surface: '#111326' }
	},
	{
		slug: 'richmond-area-bicycling',
		palette: { primary: '#991B1B', secondary: '#0369A1', accent: '#FBBF24', surface: '#181112' }
	},
	{
		slug: 'spokane-bicycle-club',
		palette: { primary: '#059669', secondary: '#0284C7', accent: '#F59E0B', surface: '#0E1A17' }
	},
	{
		slug: 'bombay-bicycle-club-madison',
		palette: { primary: '#DB2777', secondary: '#7C3AED', accent: '#14B8A6', surface: '#1A0F18' }
	},
	{
		slug: 'emerald-velo-eugene',
		palette: { primary: '#10B981', secondary: '#FACC15', accent: '#0EA5E9', surface: '#0D1915' }
	},
	{
		slug: 'santa-fe-century-riders',
		palette: { primary: '#D97706', secondary: '#0D9488', accent: '#BE123C', surface: '#19140E' }
	},
	{
		slug: 'raleigh-gyros',
		palette: { primary: '#BE123C', secondary: '#1E293B', accent: '#38BDF8', surface: '#180F14' }
	},
	{
		slug: 'charlotte-spokes',
		palette: { primary: '#0085CA', secondary: '#101820', accent: '#A855F7', surface: '#0D1620' }
	},
	{
		slug: 'columbus-outdoor-pursuits',
		palette: { primary: '#4D7C0F', secondary: '#0369A1', accent: '#EA580C', surface: '#12180E' }
	},
	{
		slug: 'pittsburgh-major-taylor',
		palette: { primary: '#FFB612', secondary: '#101820', accent: '#EF4444', surface: '#14130F' }
	},
	{
		slug: 'philadelphia-bicycle-club',
		palette: { primary: '#004C54', secondary: '#A5ACAF', accent: '#ACC0C6', surface: '#0B181A' }
	},
	{
		slug: 'nashville-greenways-velo',
		palette: { primary: '#A3E635', secondary: '#0F766E', accent: '#F43F5E', surface: '#111910' }
	},
	{
		slug: 'memphis-hightailers',
		palette: { primary: '#5D76A9', secondary: '#F5B112', accent: '#12173F', surface: '#101424' }
	},
	{
		slug: 'boise-greenbelt-peloton',
		palette: { primary: '#FB7185', secondary: '#0EA5E9', accent: '#84CC16', surface: '#191114' }
	},
	{
		slug: 'anchorage-midnight-sun',
		palette: { primary: '#FDE047', secondary: '#0284C7', accent: '#F97316', surface: '#0E1520' }
	},
	{
		slug: 'honolulu-tradewind-cycling',
		palette: { primary: '#2DD4BF', secondary: '#6366F1', accent: '#FB7185', surface: '#0D1B1A' }
	},
	{
		slug: 'burlington-champlain-riders',
		palette: { primary: '#14532D', secondary: '#65A30D', accent: '#F59E0B', surface: '#0D1711' }
	},
	{
		slug: 'omaha-prairie-wheelers',
		palette: { primary: '#767676', secondary: '#0E8168', accent: '#B94A3E', surface: '#141618' }
	},
	{
		slug: 'des-moines-ragbrai-crew',
		palette: { primary: '#757575', secondary: '#6B6AD8', accent: '#C25E00', surface: '#141518' }
	},
	{
		slug: 'fargo-red-river-velo',
		palette: { primary: '#FFFBEB', secondary: '#CBD5E1', accent: '#FEF08A', surface: '#F8FAFC' }
	},
	{
		slug: 'tucson-el-tour-riders',
		palette: { primary: '#000000', secondary: '#1B1464', accent: '#3B0764', surface: '#05070B' }
	},
	{
		slug: 'savannah-coastal-cyclists',
		palette: { primary: '#FFFFFF', secondary: '#E2E8F0', accent: '#94A3B8', surface: '#10161F' }
	}
];

/**
 * @param {string} styleString
 * @returns {Map<string, string>}
 */
function parseStyleVars(styleString) {
	/** @type {Map<string, string>} */
	const entries = new Map();
	for (const declaration of styleString.split(';')) {
		const trimmed = declaration.trim();
		if (!trimmed) continue;
		const colonIndex = trimmed.indexOf(':');
		if (colonIndex <= 0) continue;
		const key = trimmed.slice(0, colonIndex).trim();
		const value = trimmed.slice(colonIndex + 1).trim();
		entries.set(key, value);
	}
	return entries;
}

test('readableTextColor selects #111827 across all FALLBACK_PALETTES primaries with WCAG 2.2 G18 contrast', () => {
	assert.equal(FALLBACK_PALETTES.length, 6);

	/** @type {Record<string, [number, number]>} */
	const expectedBands = {
		'#F59E0B': [8.1, 8.4],
		'#22C55E': [7.7, 8.1],
		'#F43F5E': [4.8, 5.0],
		'#06B6D4': [7.1, 7.5],
		'#EAB308': [9.1, 9.4],
		'#F97316': [6.2, 6.5]
	};

	for (const palette of FALLBACK_PALETTES) {
		const text = readableTextColor(palette.primary);
		assert.equal(
			text,
			'#111827',
			`Expected dark #111827 foreground for fallback primary ${palette.primary}`
		);
		const ratio = contrastRatio(palette.primary, text);
		assert.ok(
			ratio >= 4.5,
			`Expected >= 4.5:1 for ${palette.primary} vs ${text}, got ${ratio.toFixed(2)}:1`
		);
		const [minExpected, maxExpected] = expectedBands[palette.primary];
		assert.ok(
			ratio >= minExpected && ratio <= maxExpected,
			`Expected ${palette.primary} contrast ${ratio.toFixed(2)}:1 within [${minExpected}, ${maxExpected}]`
		);
	}
});

test('readableTextColor falls back to #000000 or #FFFFFF (>= 4.58:1) across mid-luminance colors', () => {
	const midLuminanceSwatches = [
		'#737373',
		'#747474',
		'#757575',
		'#767676',
		'#777777',
		'#787878',
		'#7A7A7A',
		'#7D7D7D',
		'#808080',
		'#0E8168',
		'#B94A3E',
		'#6B6AD8'
	];

	let sawPureBlackOrWhiteFallback = false;
	for (const swatch of midLuminanceSwatches) {
		const foreground = readableTextColor(swatch);
		assert.match(foreground, HEX_PATTERN);
		if (foreground === '#000000' || foreground === '#FFFFFF') {
			sawPureBlackOrWhiteFallback = true;
			const fallbackRatio = contrastRatio(swatch, foreground);
			assert.ok(
				fallbackRatio >= 4.58,
				`Expected mid-luminance fallback >= 4.58:1 for ${swatch} -> ${foreground}, got ${fallbackRatio.toFixed(2)}:1`
			);
		}
		const ratio = contrastRatio(swatch, foreground);
		assert.ok(
			ratio >= 4.5,
			`Expected >= 4.5:1 for ${swatch} -> ${foreground}, got ${ratio.toFixed(2)}:1`
		);
	}
	assert.ok(
		sawPureBlackOrWhiteFallback,
		'Expected mid-luminance colors in 0.1735 < L < 0.2400 band to exercise #000000/#FFFFFF fallback'
	);
});

test('createScale, createSurfaceScale, and buildMicrositeThemeStyle enforce >= 4.5:1 contrast across fallback, tenant, and 48 club palettes', () => {
	assert.equal(SAMPLED_CLUB_PALETTES.length, 48);

	/** @type {Array<{ label: string, palette: Record<string, string> }>} */
	const allPalettes = [
		...FALLBACK_PALETTES.map((palette, index) => ({
			label: `fallback-${index + 1}`,
			palette
		})),
		{ label: 'tbag', palette: TBAG_COLORS },
		{ label: 'three-feet-please', palette: THREE_FEET_PLEASE_COLORS },
		...SAMPLED_CLUB_PALETTES.map((item) => ({
			label: item.slug,
			palette: normalizePalette(item.palette, item.slug)
		}))
	];

	const lightSurfaces = ['#F8FAFC', '#F7FAF8'];
	const darkSurfaces = ['#111827', '#10161F', '#0B2533', '#102E3A', '#102E3E'];

	for (const { label, palette } of allPalettes) {
		const styleString = buildMicrositeThemeStyle({ palette });
		const vars = parseStyleVars(styleString);

		const surface950 = vars.get('--color-surface-950');
		const surface900 = vars.get('--color-surface-900');
		assert.ok(surface950 && HEX_PATTERN.test(surface950), `${label}: valid surface-950 hex`);
		assert.ok(surface900 && HEX_PATTERN.test(surface900), `${label}: valid surface-900 hex`);

		const anchorLight = vars.get('--anchor-font-color');
		const anchorDark = vars.get('--anchor-font-color-dark');
		assert.ok(anchorLight && HEX_PATTERN.test(anchorLight), `${label}: valid --anchor-font-color`);
		assert.ok(
			anchorDark && HEX_PATTERN.test(anchorDark),
			`${label}: valid --anchor-font-color-dark`
		);
		assert.ok(
			contrastRatio(anchorLight, '#F8FAFC') >= 4.5,
			`${label}: --anchor-font-color (${anchorLight}) >= 4.5:1 on #F8FAFC`
		);
		assert.ok(
			contrastRatio(anchorDark, '#111827') >= 4.5,
			`${label}: --anchor-font-color-dark (${anchorDark}) >= 4.5:1 on #111827`
		);

		for (const family of COLOR_FAMILIES) {
			for (const step of SCALE_STEPS) {
				const color = vars.get(`--color-${family}-${step}`);
				const contrast = vars.get(`--color-${family}-contrast-${step}`);
				assert.ok(
					color && HEX_PATTERN.test(color),
					`${label}: --color-${family}-${step} must be uppercase #RRGGBB, got ${color}`
				);
				assert.ok(
					contrast && HEX_PATTERN.test(contrast),
					`${label}: --color-${family}-contrast-${step} must be uppercase #RRGGBB, got ${contrast}`
				);
				const pairRatio = contrastRatio(color, contrast);
				assert.ok(
					pairRatio >= 4.5,
					`${label}: --color-${family}-${step} (${color}) vs contrast (${contrast}) must be >= 4.5:1, got ${pairRatio.toFixed(2)}:1`
				);
			}

			for (const lightStep of [600, 700, 800]) {
				const stepHex = /** @type {string} */ (vars.get(`--color-${family}-${lightStep}`));
				for (const lightBg of lightSurfaces) {
					const ratio = contrastRatio(stepHex, lightBg);
					assert.ok(
						ratio >= 4.5,
						`${label}: --color-${family}-${lightStep} (${stepHex}) on ${lightBg} must be >= 4.5:1, got ${ratio.toFixed(2)}:1`
					);
				}
			}

			for (const darkStep of [200, 300, 400]) {
				const stepHex = /** @type {string} */ (vars.get(`--color-${family}-${darkStep}`));
				for (const darkBg of [...darkSurfaces, surface950, surface900]) {
					const ratio = contrastRatio(stepHex, darkBg);
					assert.ok(
						ratio >= 4.5,
						`${label}: --color-${family}-${darkStep} (${stepHex}) on ${darkBg} must be >= 4.5:1, got ${ratio.toFixed(2)}:1`
					);
				}
			}

			// Verify tonal pair contrast (50 vs 950) used by .preset-tonal-*
			const step50 = /** @type {string} */ (vars.get(`--color-${family}-50`));
			const step950 = /** @type {string} */ (vars.get(`--color-${family}-950`));
			const tonalRatio = contrastRatio(step50, step950);
			assert.ok(
				tonalRatio >= 7,
				`${label}: --color-${family}-50 (${step50}) vs 950 (${step950}) must be >= 7:1, got ${tonalRatio.toFixed(2)}:1`
			);
		}
	}

	// Verify monotonic contrast ordering on extreme black, citrus, and white seeds
	for (const seed of ['#000000', '#C4D32D', '#EAB308', '#FFFFFF']) {
		const scale = createScale(seed);
		const surfaceScale = createSurfaceScale(seed);
		assert.ok(contrastRatio(scale[50], '#111827') >= contrastRatio(scale[100], '#111827'));
		for (const current of [scale, surfaceScale]) {
			assert.ok(contrastRatio(current[100], '#111827') >= contrastRatio(current[200], '#111827'));
			assert.ok(contrastRatio(current[200], '#111827') >= contrastRatio(current[300], '#111827'));
			assert.ok(contrastRatio(current[300], '#111827') >= contrastRatio(current[400], '#111827'));
			assert.ok(contrastRatio(current[950], '#F8FAFC') >= contrastRatio(current[900], '#F8FAFC'));
			assert.ok(contrastRatio(current[900], '#F8FAFC') >= contrastRatio(current[800], '#F8FAFC'));
			assert.ok(contrastRatio(current[800], '#F8FAFC') >= contrastRatio(current[700], '#F8FAFC'));
			assert.ok(contrastRatio(current[700], '#F8FAFC') >= contrastRatio(current[600], '#F8FAFC'));
		}
	}
	for (const brightSeed of ['#C4D32D', '#EAB308']) {
		const scale = createScale(brightSeed);
		assert.ok(contrastRatio(scale[950], '#F8FAFC') > contrastRatio(scale[900], '#F8FAFC'));
		assert.ok(contrastRatio(scale[900], '#F8FAFC') > contrastRatio(scale[800], '#F8FAFC'));
		assert.ok(contrastRatio(scale[800], '#F8FAFC') > contrastRatio(scale[700], '#F8FAFC'));
		assert.ok(contrastRatio(scale[700], '#F8FAFC') > contrastRatio(scale[600], '#F8FAFC'));
	}
});
