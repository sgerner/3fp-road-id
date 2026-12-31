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
		/--color-([a-z]+-\d+):\s*oklch\(\s*([\d.]+)%\s+([\d.]+)\s+(none|[\d.]+(?:deg)?)\s*\);/g;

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

/**
 * @param {string} source
 * @param {string} needle
 * @param {number} before
 * @param {number} after
 */
function sliceAround(source, needle, before = 200, after = 260) {
	const idx = source.indexOf(needle);
	assert.ok(idx >= 0, `Expected to find ${JSON.stringify(needle)}`);
	return source.slice(Math.max(0, idx - before), idx + after);
}

test('src/3fp.css theme tokens meet WCAG 2.1 AA contrast for all light/dark replacement pairs', () => {
	const tokens = parseThemeLinearRgb(readRepoFile('src/3fp.css'));
	const white = /** @type {[number, number, number]} */ ([1, 1, 1]);

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	const lightSurfaceCard = color('surface-100');
	const darkSurfaceCard = color('surface-900');
	const lightPrimaryTonal = color('primary-50');
	const darkPrimaryTonal = color('primary-950');
	const lightSuccessTonal = color('success-50');
	const darkSuccessTonal = color('success-950');

	/** @type {Array<{ label: string, fg: [number, number, number], bg: [number, number, number], min: number }>} */
	const pairs = [
		// Public financial report summary cards & notes
		{
			label: 'Net position total (light)',
			fg: color('surface-950'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{ label: 'Net position total (dark)', fg: color('primary-500'), bg: darkSurfaceCard, min: 4.5 },
		{
			label: 'Net position wallet icon (light)',
			fg: color('primary-950'),
			bg: lightPrimaryTonal,
			min: 3.0
		},
		{
			label: 'Net position wallet icon (dark)',
			fg: color('primary-500'),
			bg: darkPrimaryTonal,
			min: 3.0
		},
		{ label: 'Money in label (light)', fg: color('success-900'), bg: lightSuccessTonal, min: 4.5 },
		{ label: 'Money in label (dark)', fg: color('success-300'), bg: darkSuccessTonal, min: 4.5 },
		{
			label: 'Money in total & icon (light)',
			fg: color('success-900'),
			bg: lightSuccessTonal,
			min: 4.5
		},
		{
			label: 'Money in total & icon (dark)',
			fg: color('success-400'),
			bg: darkSuccessTonal,
			min: 4.5
		},
		{
			label: 'Money out label/total/icon (light)',
			fg: color('error-800'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Money out label/total/icon (dark)',
			fg: color('error-400'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: "Publisher's Notes icon (light)",
			fg: color('primary-950'),
			bg: lightSurfaceCard,
			min: 3.0
		},
		{
			label: "Publisher's Notes icon (dark)",
			fg: color('primary-500'),
			bg: darkSurfaceCard,
			min: 3.0
		},
		{
			label: 'Report Unavailable alert heading & icon (light)',
			fg: color('error-800'),
			bg: compositeOver(color('error-500'), color('surface-50'), 0.1),
			min: 4.5
		},
		{
			label: 'Report Unavailable alert heading & icon (dark)',
			fg: color('error-400'),
			bg: compositeOver(color('error-500'), color('surface-950'), 0.1),
			min: 4.5
		},

		// Accounting links, bank feed amounts, and summary/empty-state icons
		{
			label: 'Accounting link (light)',
			fg: color('secondary-700'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{ label: 'Accounting link (dark)', fg: color('primary-500'), bg: darkSurfaceCard, min: 4.5 },
		{
			label: 'Bank feed positive amount (light)',
			fg: color('success-900'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Bank feed positive amount (dark)',
			fg: color('success-400'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Bank feed negative amount (light)',
			fg: color('error-800'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Bank feed negative amount (dark)',
			fg: color('error-400'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting Net position icon tile (light)',
			fg: color('primary-950'),
			bg: compositeOver(color('primary-500'), lightSurfaceCard, 0.1),
			min: 3.0
		},
		{
			label: 'Accounting Net position icon tile (dark)',
			fg: color('primary-500'),
			bg: compositeOver(color('primary-500'), darkSurfaceCard, 0.2),
			min: 3.0
		},
		{
			label: 'Accounting Money in icon tile (light)',
			fg: color('success-900'),
			bg: compositeOver(color('success-500'), lightSurfaceCard, 0.1),
			min: 3.0
		},
		{
			label: 'Accounting Money in icon tile (dark)',
			fg: color('success-400'),
			bg: compositeOver(color('success-500'), darkSurfaceCard, 0.2),
			min: 3.0
		},
		{
			label: 'Accounting Money out icon tile (light)',
			fg: color('warning-900'),
			bg: compositeOver(color('warning-500'), lightSurfaceCard, 0.1),
			min: 3.0
		},
		{
			label: 'Accounting Money out icon tile (dark)',
			fg: color('warning-400'),
			bg: compositeOver(color('warning-500'), darkSurfaceCard, 0.2),
			min: 3.0
		},

		// HostOrganizationSelector inactive status legend & active state panels
		{
			label: 'HostOrganizationSelector legend & status text (light surface-100)',
			fg: color('surface-700'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector legend & status text (light surface-50)',
			fg: color('surface-700'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector legend & status text (dark surface-900)',
			fg: color('surface-300'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector active panel org name (light surface-100)',
			fg: color('surface-950'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector active panel org name (dark surface-900)',
			fg: color('surface-50'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector active panel body & note label (light surface-100)',
			fg: color('surface-800'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector active panel body & note label (dark surface-900)',
			fg: color('surface-200'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector secondary button text (light surface-100)',
			fg: color('surface-900'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector secondary button text (dark surface-900)',
			fg: color('surface-100'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector secondary button border (light surface-100)',
			fg: color('surface-600'),
			bg: lightSurfaceCard,
			min: 3.0
		},
		{
			label: 'HostOrganizationSelector secondary button border (dark surface-900)',
			fg: color('surface-400'),
			bg: darkSurfaceCard,
			min: 3.0
		},
		{
			label: 'HostOrganizationSelector Cancel request hover text & border (light surface-100)',
			fg: color('error-800'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector Cancel request hover text (dark surface-900)',
			fg: color('error-400'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector Cancel request hover border (dark surface-900)',
			fg: color('error-500'),
			bg: darkSurfaceCard,
			min: 3.0
		},
		{
			label: 'HostOrganizationSelector secondary action hover (light surface-100)',
			fg: color('secondary-700'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'HostOrganizationSelector secondary action hover (dark surface-900)',
			fg: color('primary-500'),
			bg: darkSurfaceCard,
			min: 4.5
		},

		// Membership Change Tier heading inside dark .active-membership-card
		{ label: 'Change Tier heading on dark card', fg: white, bg: darkSurfaceCard, min: 4.5 },

		// GroupEmailCanvas focus & selected rings on #ffffff preview card
		{
			label: 'GroupEmailCanvas focus-visible ring on #ffffff',
			fg: color('surface-950'),
			bg: white,
			min: 3.0
		},
		{
			label: 'GroupEmailCanvas selected ring on #ffffff',
			fg: color('secondary-600'),
			bg: white,
			min: 3.0
		},

		// Volunteer builder status alerts, saved checkmark, schedule label, and metadata helper text
		{
			label: 'Volunteer cloneSuccess (light surface-50)',
			fg: color('success-900'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'Volunteer cloneSuccess (dark surface-950)',
			fg: color('success-400'),
			bg: color('surface-950'),
			min: 4.5
		},
		{
			label: 'Volunteer cloneSearchError (light surface-50)',
			fg: color('warning-950'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'Volunteer cloneSearchError (dark surface-950)',
			fg: color('warning-400'),
			bg: color('surface-950'),
			min: 4.5
		},
		{
			label: 'VolunteerEventForm saved checkmark (light surface-50)',
			fg: color('success-900'),
			bg: color('surface-50'),
			min: 3.0
		},
		{
			label: 'VolunteerEventForm saved checkmark (light surface-100)',
			fg: color('success-900'),
			bg: lightSurfaceCard,
			min: 3.0
		},
		{
			label: 'VolunteerEventForm saved checkmark (dark surface-950)',
			fg: color('success-400'),
			bg: color('surface-950'),
			min: 3.0
		},
		{
			label: 'CommunicationsStep email schedule label (light surface-100)',
			fg: color('tertiary-800'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'CommunicationsStep email schedule label (dark surface-900)',
			fg: color('tertiary-200'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Volunteer muted metadata (light surface-50)',
			fg: color('surface-700'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'Volunteer muted metadata (light surface-100)',
			fg: color('surface-700'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Volunteer muted metadata even row (light secondary-500/10 on surface-50)',
			fg: color('surface-700'),
			bg: compositeOver(color('secondary-500'), color('surface-50'), 0.1),
			min: 4.5
		},
		{
			label: 'Volunteer muted metadata (dark surface-950)',
			fg: color('surface-300'),
			bg: color('surface-950'),
			min: 4.5
		},
		{
			label: 'Volunteer muted metadata (dark surface-900)',
			fg: color('surface-300'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Volunteer muted metadata even row (dark secondary-500/10 on surface-950)',
			fg: color('surface-300'),
			bg: compositeOver(color('secondary-500'), color('surface-950'), 0.1),
			min: 4.5
		}
	];

	// ManageCardHeader TONE_STYLES across both plain cards and bg-*-500/15 tiles in light & dark
	const headerTones = [
		{ name: 'primary', light: 'primary-950', dark: 'primary-500', tint: 'primary-500' },
		{ name: 'secondary', light: 'secondary-700', dark: 'secondary-300', tint: 'secondary-500' },
		{ name: 'tertiary', light: 'tertiary-700', dark: 'tertiary-400', tint: 'tertiary-500' },
		{ name: 'warning', light: 'warning-900', dark: 'warning-400', tint: 'warning-500' },
		{ name: 'success', light: 'success-900', dark: 'success-400', tint: 'success-500' },
		{ name: 'muted', light: 'surface-700', dark: 'surface-300', tint: 'surface-500' }
	];

	for (const tone of headerTones) {
		pairs.push(
			{
				label: `ManageCardHeader ${tone.name} plain (light)`,
				fg: color(tone.light),
				bg: lightSurfaceCard,
				min: 3.0
			},
			{
				label: `ManageCardHeader ${tone.name} tile (light)`,
				fg: color(tone.light),
				bg: compositeOver(color(tone.tint), lightSurfaceCard, 0.15),
				min: 3.0
			},
			{
				label: `ManageCardHeader ${tone.name} plain (dark)`,
				fg: color(tone.dark),
				bg: darkSurfaceCard,
				min: 3.0
			},
			{
				label: `ManageCardHeader ${tone.name} tile (dark)`,
				fg: color(tone.dark),
				bg: compositeOver(color(tone.tint), darkSurfaceCard, 0.15),
				min: 3.0
			}
		);
	}

	const tailwindTokens = parseThemeLinearRgb(readRepoFile('node_modules/tailwindcss/theme.css'));
	const amber900 = tailwindTokens['amber-900'];
	assert.ok(amber900, 'Missing --color-amber-900 in tailwindcss/theme.css');

	pairs.push(
		// Accounting transaction direction toggle active states
		{
			label: 'Accounting Money in active toggle (surface-950 on success-500)',
			fg: color('surface-950'),
			bg: color('success-500'),
			min: 4.5
		},
		{
			label: 'Accounting Money out active toggle (surface-950 on warning-500)',
			fg: color('surface-950'),
			bg: color('warning-500'),
			min: 4.5
		},
		// Accounting semantic card text, alert banners, and muted labels
		{
			label: 'Accounting success text on tonal card (light)',
			fg: color('success-900'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting success text on tonal card (dark)',
			fg: color('success-300'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting success banner text (light)',
			fg: color('success-900'),
			bg: compositeOver(color('success-500'), color('surface-50'), 0.1),
			min: 4.5
		},
		{
			label: 'Accounting success banner text (dark)',
			fg: color('success-300'),
			bg: compositeOver(color('success-500'), color('surface-950'), 0.1),
			min: 4.5
		},
		{
			label: 'Accounting warning text on tonal card (light)',
			fg: amber900,
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting warning text on tonal card (dark)',
			fg: color('warning-300'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting warning banner text (light)',
			fg: amber900,
			bg: compositeOver(color('warning-500'), color('surface-50'), 0.1),
			min: 4.5
		},
		{
			label: 'Accounting warning banner text (dark)',
			fg: color('warning-300'),
			bg: compositeOver(color('warning-500'), color('surface-950'), 0.1),
			min: 4.5
		},
		{
			label: 'Accounting error text on tonal card (light)',
			fg: color('error-800'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting error text on tonal card (dark)',
			fg: color('error-300'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting muted label on tonal card (light)',
			fg: color('surface-700'),
			bg: lightSurfaceCard,
			min: 4.5
		},
		{
			label: 'Accounting muted label on tonal card (dark)',
			fg: color('surface-300'),
			bg: darkSurfaceCard,
			min: 4.5
		},
		// Newsletter studio subject field
		{
			label: 'Newsletter subject input text (light surface-50)',
			fg: color('surface-950'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'Newsletter subject input text (dark surface-950)',
			fg: color('surface-50'),
			bg: color('surface-950'),
			min: 4.5
		},
		{
			label: 'Newsletter subject label & counter (light surface-50)',
			fg: color('surface-700'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'Newsletter subject label & counter (dark surface-950)',
			fg: color('surface-300'),
			bg: color('surface-950'),
			min: 4.5
		},
		{
			label: 'Newsletter subject placeholder (light surface-50)',
			fg: color('surface-600'),
			bg: color('surface-50'),
			min: 4.5
		},
		{
			label: 'Newsletter subject placeholder (dark surface-950)',
			fg: color('surface-400'),
			bg: color('surface-950'),
			min: 4.5
		}
	);

	for (const pair of pairs) {
		const ratio = contrastRatio(pair.fg, pair.bg);
		assert.ok(
			ratio >= pair.min,
			`${pair.label} contrast ${ratio.toFixed(2)}:1 is below required ${pair.min}:1`
		);
	}
});

test('public financial report page uses light-safe contrast pairs on summary cards and notes header', () => {
	const reportPage = readRepoFile('src/routes/groups/[slug]/reports/[reportSlug]/+page.svelte');

	const netPosition = sliceAround(reportPage, 'Net position', 40, 520);
	assert.match(netPosition, /text-surface-950\b[^"]*dark:text-primary-500/);
	assert.match(netPosition, /<IconWallet[^>]*text-primary-950\b[^"]*dark:text-primary-500/);
	assert.doesNotMatch(netPosition, /(?<!dark:)text-primary-500\b/);

	const moneyIn = sliceAround(reportPage, 'Money in', 120, 420);
	assert.match(moneyIn, /text-success-900\b[^"]*dark:text-success-300/);
	assert.match(moneyIn, /text-success-900\b[^"]*dark:text-success-400/);
	assert.match(moneyIn, /<IconTrendingUp[^>]*text-success-900\b[^"]*dark:text-success-400/);
	assert.doesNotMatch(moneyIn, /text-success-600-400|(?<!dark:)text-success-500\b/);

	const moneyOut = sliceAround(reportPage, 'Money out', 120, 420);
	assert.match(moneyOut, /text-error-800\b[^"]*dark:text-error-400/);
	assert.match(moneyOut, /<IconTrendingDown[^>]*text-error-800\b[^"]*dark:text-error-400/);
	assert.doesNotMatch(moneyOut, /(?<!dark:)text-error-500\b/);

	const notesHeader = sliceAround(reportPage, "Publisher's Notes", 220, 120);
	assert.match(notesHeader, /text-primary-950\b[^"]*dark:text-primary-500/);
	assert.doesNotMatch(notesHeader, /(?<!dark:)text-primary-500\b/);

	const reportUnavailable = sliceAround(reportPage, 'Report Unavailable', 180, 120);
	assert.match(reportUnavailable, /<IconAlertCircle[^>]*text-error-800\b[^"]*dark:text-error-400/);
	assert.match(
		reportUnavailable,
		/<h1[^>]*text-error-800\b[^"]*dark:text-error-400[^>]*>Report Unavailable<\/h1>/
	);
	assert.doesNotMatch(reportUnavailable, /(?<!dark:)text-error-500\b/);

	const backLink = sliceAround(reportPage, 'Back to {data.group.name}', 260, 40);
	assert.match(backLink, /<a\b[^>]*class="[^"]*\bmin-h-11\b[^"]*"/);

	const positionHeadings = sliceAround(reportPage, 'each positionCards as card', 40, 320);
	assert.match(positionHeadings, /<h2[^>]*text-surface-950\b[^"]*dark:text-primary-500/);
	assert.doesNotMatch(positionHeadings, /(?<!dark:)text-primary-500\b/);

	const spendingHeading = sliceAround(reportPage, 'Spending by Category', 220, 60);
	assert.match(spendingHeading, /<h2[^>]*text-error-800\b[^"]*dark:text-error-400/);
	assert.doesNotMatch(spendingHeading, /(?<!dark:)text-error-500\b/);
});

test('accounting page and ManageCardHeader use light-safe contrast tokens for links, amounts, and icons', () => {
	const accounting = readRepoFile('src/routes/groups/[slug]/manage/accounting/+page.svelte');
	const cardHeader = readRepoFile('src/lib/components/groups/ManageCardHeader.svelte');

	const stripePricing = sliceAround(accounting, 'View Stripe pricing', 220, 80);
	assert.match(stripePricing, /text-secondary-700\b[^"]*dark:text-primary-500/);
	assert.doesNotMatch(stripePricing, /(?<!dark:)text-primary-500\b/);

	const publicLink = sliceAround(accounting, '<span>Public link</span>', 260, 80);
	assert.match(publicLink, /text-secondary-700\b[^"]*dark:text-primary-500/);
	assert.doesNotMatch(publicLink, /(?<!dark:)text-primary-500\b/);

	const bankAmount = sliceAround(accounting, "item.amount_cents >= 0 ? '+' : ''", 240, 80);
	assert.match(bankAmount, /'text-success-900 dark:text-success-400'/);
	assert.match(bankAmount, /'text-error-800 dark:text-error-400'/);
	assert.doesNotMatch(bankAmount, /'text-success-500'|'text-error-500'/);

	const summaryIcons = sliceAround(accounting, '<IconBanknote class="h-6 w-6" />', 220, 1750);
	assert.match(summaryIcons, /text-primary-950\b[^"]*dark:text-primary-500/);
	assert.match(summaryIcons, /text-success-900\b[^"]*dark:text-success-400/);
	assert.match(summaryIcons, /text-warning-900\b[^"]*dark:text-warning-400/);
	assert.doesNotMatch(
		summaryIcons,
		/(?<!dark:)text-primary-500\b|(?<!dark:)text-success-500\b|(?<!dark:)text-warning-500\b/
	);

	const caughtUpSmall = sliceAround(accounting, 'No transaction items need review.', 320, 40);
	assert.match(caughtUpSmall, /text-success-900\b[^"]*dark:text-success-400/);
	assert.doesNotMatch(caughtUpSmall, /(?<!dark:)text-success-500\b/);

	const caughtUpLarge = sliceAround(accounting, 'No bank feeds need review.', 320, 40);
	assert.match(caughtUpLarge, /text-success-900\b[^"]*dark:text-success-400/);
	assert.doesNotMatch(caughtUpLarge, /(?<!dark:)text-success-500\b/);

	assert.match(
		cardHeader,
		/primary:\s*\{\s*tile:\s*'bg-primary-500\/15 text-primary-950 dark:text-primary-500',\s*plain:\s*'text-primary-950 dark:text-primary-500'/s
	);
	assert.match(
		cardHeader,
		/secondary:\s*\{\s*tile:\s*'bg-secondary-500\/15 text-secondary-700 dark:text-secondary-300',\s*plain:\s*'text-secondary-700 dark:text-secondary-300'/s
	);
	assert.match(
		cardHeader,
		/tertiary:\s*\{\s*tile:\s*'bg-tertiary-500\/15 text-tertiary-700 dark:text-tertiary-400',\s*plain:\s*'text-tertiary-700 dark:text-tertiary-400'/s
	);
	assert.match(
		cardHeader,
		/warning:\s*\{\s*tile:\s*'bg-warning-500\/15 text-warning-900 dark:text-warning-400',\s*plain:\s*'text-warning-900 dark:text-warning-400'/s
	);
	assert.match(
		cardHeader,
		/success:\s*\{\s*tile:\s*'bg-success-500\/15 text-success-900 dark:text-success-400',\s*plain:\s*'text-success-900 dark:text-success-400'/s
	);
	assert.match(
		cardHeader,
		/muted:\s*\{\s*tile:\s*'bg-surface-500\/15 text-surface-700 dark:text-surface-300',\s*plain:\s*'text-surface-700 dark:text-surface-300'/s
	);
});

test('HostOrganizationSelector, membership Change Tier heading, and GroupEmailCanvas use accessible contrast tokens', () => {
	const hostSelector = readRepoFile('src/lib/components/groups/HostOrganizationSelector.svelte');
	const membership = readRepoFile('src/routes/groups/[slug]/membership/+page.svelte');
	const emailCanvas = readRepoFile('src/lib/components/groups/GroupEmailCanvas.svelte');

	const legend = sliceAround(hostSelector, 'statusLegendItems as item', 80, 420);
	assert.match(legend, /text-surface-700-300/);
	assert.doesNotMatch(legend, /\btext-surface-300\b/);

	// Active state panels (pending, selected/unclaimed/staged/attached, sponsorship note, declined)
	const activePanelsStart = hostSelector.indexOf(
		"{#if activeSponsorshipRequest?.status === 'pending'}"
	);
	const activePanelsEnd = hostSelector.indexOf('<ConfirmDialog');
	assert.ok(activePanelsStart >= 0 && activePanelsEnd > activePanelsStart);
	const activePanels = hostSelector.slice(activePanelsStart, activePanelsEnd);

	// Adaptive dividers and text across all active state panels
	assert.match(activePanels, /\bborder-surface-300-700\b/);
	assert.match(activePanels, /\btext-surface-950-50\b/);
	assert.match(activePanels, /\btext-surface-900-100\b/);
	assert.match(activePanels, /\btext-surface-800-200\b/);
	assert.match(activePanels, /\btext-surface-700-300\b/);
	assert.doesNotMatch(activePanels, /\bborder-surface-800\b/);

	// Secondary buttons use adaptive borders, text, and light/dark hover pairs
	const cancelRequestBtn = sliceAround(activePanels, 'Cancel request', 560, 80);
	assert.match(cancelRequestBtn, /\bborder-surface-600-400\b/);
	assert.match(cancelRequestBtn, /\btext-surface-900-100\b/);
	assert.match(cancelRequestBtn, /\bhover:border-error-800\b/);
	assert.match(cancelRequestBtn, /\bhover:text-error-800\b/);
	assert.match(cancelRequestBtn, /\bdark:hover:border-error-500\b/);
	assert.match(cancelRequestBtn, /\bdark:hover:text-error-400\b/);
	assert.doesNotMatch(
		cancelRequestBtn,
		/(?<!dark:)hover:border-error-500\b|(?<!dark:)hover:text-error-400\b/
	);

	const hostIndependentlyBtn = sliceAround(activePanels, 'Host independently', 480, 60);
	assert.match(hostIndependentlyBtn, /\bborder-surface-600-400\b/);
	assert.match(hostIndependentlyBtn, /\btext-surface-900-100\b/);
	assert.match(hostIndependentlyBtn, /\bhover:border-secondary-700\b/);
	assert.match(hostIndependentlyBtn, /\bhover:text-secondary-700\b/);
	assert.match(hostIndependentlyBtn, /\bdark:hover:border-primary-500\b/);
	assert.match(hostIndependentlyBtn, /\bdark:hover:text-primary-500\b/);
	assert.doesNotMatch(
		hostIndependentlyBtn,
		/(?<!dark:)hover:border-primary-500\b|(?<!dark:)hover:text-primary-500\b/
	);

	const cancelStagingBtn = sliceAround(activePanels, 'onclick={cancelStaging}', 420, 80);
	assert.match(cancelStagingBtn, /\bborder-surface-600-400\b/);
	assert.match(cancelStagingBtn, /\btext-surface-800-200\b/);
	assert.match(cancelStagingBtn, /\bhover:border-secondary-700\b/);
	assert.match(cancelStagingBtn, /\bhover:text-secondary-700\b/);
	assert.match(cancelStagingBtn, /\bdark:hover:border-primary-500\b/);
	assert.match(cancelStagingBtn, /\bdark:hover:text-primary-500\b/);
	assert.doesNotMatch(
		cancelStagingBtn,
		/(?<!dark:)hover:border-primary-500\b|(?<!dark:)hover:text-primary-500\b/
	);

	// Sponsorship note textarea keeps its dark-background high-contrast tokens
	const noteTextarea = sliceAround(activePanels, '<textarea', 40, 560);
	assert.match(noteTextarea, /\bbg-surface-950\b/);
	assert.match(noteTextarea, /\btext-surface-50\b/);

	// Reject unadapted text-surface-50/100/200/300 outside the dark-background textarea
	const activePanelsWithoutDarkTextarea = activePanels.replace(
		/<textarea[\s\S]*?<\/textarea>/g,
		''
	);
	assert.doesNotMatch(
		activePanelsWithoutDarkTextarea,
		/(?<!-)\btext-surface-(?:50|100|200|300)\b(?!-)/
	);

	// Dark-background combobox bar, listbox, and empty status banner remain intact
	const comboboxBar = sliceAround(hostSelector, 'bind:this={comboboxBarEl}', 40, 2600);
	assert.match(comboboxBar, /\bbg-surface-950\b/);
	assert.match(comboboxBar, /role="listbox"/);
	const emptyStatusBanner = sliceAround(hostSelector, 'comboboxAria.showEmptyStatus', 40, 240);
	assert.match(emptyStatusBanner, /\bbg-surface-950\b/);
	assert.match(emptyStatusBanner, /\btext-surface-300\b/);

	const changeTier = sliceAround(membership, 'change-tiers-section', 40, 200);
	assert.match(changeTier, /<h3 class="h3 change-tiers-title">Change Tier<\/h3>/);
	assert.match(membership, /\.change-tiers-title\s*\{[^}]*color:\s*white;/s);

	const blockButton = sliceAround(emailCanvas, 'data-email-block-id={block.id}', 680, 80);
	assert.match(blockButton, /focus-visible:ring-surface-950/);
	assert.match(blockButton, /focus-visible:outline-surface-950/);
	assert.match(blockButton, /ring-secondary-600/);
	assert.doesNotMatch(
		blockButton,
		/focus-visible:ring-primary-500|focus-visible:outline-primary-500|(?<!hover:)ring-primary-500(?!\/)/
	);
});

test('volunteer builder status alerts, saved checkmark, schedule label, and helper text use WCAG AA tokens', () => {
	const volunteerNew = readRepoFile('src/routes/volunteer/new/+page.svelte');
	const eventForm = readRepoFile('src/lib/components/volunteer/VolunteerEventForm.svelte');
	const commsStep = readRepoFile('src/lib/components/volunteer/CommunicationsStep.svelte');
	const hostNotifications = readRepoFile(
		'src/lib/components/volunteer/HostNotificationSettings.svelte'
	);

	const cloneSuccessBlock = sliceAround(volunteerNew, '{#if cloneSuccess}', 40, 220);
	assert.match(cloneSuccessBlock, /text-success-900\b[^"]*dark:text-success-400/);
	assert.doesNotMatch(cloneSuccessBlock, /\btext-success-600-400\b/);

	const cloneSearchPanel = sliceAround(volunteerNew, 'id="volunteer-clone-search-panel"', 40, 1800);
	assert.match(cloneSearchPanel, /\bbg-surface-50-950\b/);
	const cloneSearchErrorBlock = sliceAround(volunteerNew, '{#if cloneSearchError}', 40, 220);
	assert.match(cloneSearchErrorBlock, /text-warning-950\b[^"]*dark:text-warning-400/);
	assert.doesNotMatch(cloneSearchErrorBlock, /\btext-warning-600-400\b/);

	const savedCheckmarkBlock = sliceAround(eventForm, 'All changes saved', 180, 60);
	assert.match(savedCheckmarkBlock, /<IconCheck[^>]*text-success-900\b[^"]*dark:text-success-400/);
	assert.doesNotMatch(savedCheckmarkBlock, /\btext-success-600-400\b/);

	const scheduleLabelBlock = sliceAround(commsStep, 'Not scheduled', 200, 120);
	assert.match(scheduleLabelBlock, /\btext-tertiary-800-200\b/);
	assert.doesNotMatch(scheduleLabelBlock, /\btext-tertiary-500\b/);

	const sentHistoryBlock = sliceAround(commsStep, 'No body content provided.', 1800, 300);
	assert.match(sentHistoryBlock, /\btext-surface-700-300\b/);
	assert.doesNotMatch(sentHistoryBlock, /\btext-surface-500\b/);

	const mergeFallbackBlock = sliceAround(commsStep, 'Preview coming soon.', 120, 60);
	assert.match(mergeFallbackBlock, /\btext-surface-700-300\b/);
	assert.doesNotMatch(mergeFallbackBlock, /\btext-surface-500\b/);

	const autoSendHelperBlock = sliceAround(
		commsStep,
		'This email sends automatically relative to the event start.',
		140,
		80
	);
	assert.match(autoSendHelperBlock, /\btext-surface-700-300\b/);
	assert.doesNotMatch(autoSendHelperBlock, /\btext-surface-500\b/);
	assert.doesNotMatch(commsStep, /\btext-surface-500\b/);

	const hostSavingBlock = sliceAround(hostNotifications, 'Saving…', 100, 40);
	assert.match(hostSavingBlock, /\btext-surface-700-300\b/);
	assert.doesNotMatch(hostNotifications, /\btext-surface-500\b/);
});

test('accounting page uses WCAG AA tokens, toggle ARIA semantics, and coarse-pointer .btn classes', () => {
	const accounting = readRepoFile('src/routes/groups/[slug]/manage/accounting/+page.svelte');

	// Transaction direction toggle semantics and high-contrast active text
	const flowToggle = sliceAround(accounting, 'aria-label="Transaction direction"', 60, 950);
	assert.match(flowToggle, /role="group"/);
	assert.match(flowToggle, /aria-pressed=\{moneyFlow === 'income'\}/);
	assert.match(flowToggle, /aria-pressed=\{moneyFlow === 'expense'\}/);
	assert.match(flowToggle, /preset-filled-success-500 text-surface-950/);
	assert.match(flowToggle, /preset-filled-warning-500 text-surface-950/);
	assert.doesNotMatch(flowToggle, /\btext-white\b/);

	// No remaining low-contrast semantic text tokens across accounting/+page.svelte
	assert.doesNotMatch(accounting, /\btext-primary-600-300\b/);
	assert.doesNotMatch(accounting, /\btext-success-700-300\b/);
	assert.doesNotMatch(accounting, /\btext-success-600\b/);
	assert.doesNotMatch(accounting, /\btext-warning-700-300\b/);
	assert.doesNotMatch(accounting, /\btext-error-500\b/);
	assert.doesNotMatch(accounting, /\btext-surface-500\b/);

	// surface-400 is reserved for decorative empty-state icons
	for (const line of accounting.split('\n').filter((l) => /\btext-surface-400\b/.test(l))) {
		assert.match(line, /<Icon\w+\b/);
	}

	// Replacement tokens present
	assert.match(accounting, /\btext-secondary-700 dark:text-primary-500\b/);
	assert.match(accounting, /\btext-success-900 dark:text-success-300\b/);
	assert.match(accounting, /\btext-amber-900 dark:text-warning-300\b/);
	assert.match(accounting, /\btext-error-800 dark:text-error-300\b/);
	assert.match(accounting, /\btext-surface-700-300\b/);

	// Coarse-pointer touch target classes on account group edit and Add receipt buttons
	const editGroupButton = sliceAround(accounting, 'Edit ${group.displayGroup} label', 460, 120);
	assert.match(editGroupButton, /\bbtn-icon\b/);
	assert.match(editGroupButton, /\bh-9\b/);
	assert.match(editGroupButton, /\bw-9\b/);
	assert.doesNotMatch(editGroupButton, /\bmin-h-9\b|\bmin-w-9\b/);

	const addReceiptButton = sliceAround(
		accounting,
		"receiptUploadEntryId === entry.id ? 'Cancel receipt' : 'Add receipt'",
		640,
		80
	);
	assert.match(addReceiptButton, /\bbtn\b[^"]*\bbtn-sm\b/);
	assert.match(addReceiptButton, /\btext-secondary-700 dark:text-primary-500\b/);
});

test('newsletter studio subject field uses adaptive contrast tokens instead of hardcoded dark fill and opacity dimming', () => {
	const emailPage = readRepoFile('src/routes/groups/[slug]/manage/email/+page.svelte');
	const subjectField = sliceAround(emailPage, 'class="email-subject-field', 40, 820);

	assert.match(subjectField, /\bbg-surface-50-950\b/);
	assert.match(subjectField, /\btext-surface-950-50\b/);
	assert.match(subjectField, /\bborder-surface-600-400\b/);
	assert.match(subjectField, /\bfocus-within:border-surface-950\b/);
	assert.match(subjectField, /\bdark:focus-within:border-primary-500\b/);
	assert.match(subjectField, /\btext-surface-700-300\b/);
	assert.match(subjectField, /\bplaceholder:text-surface-600-400\b/);
	assert.match(subjectField, /\bbg-surface-300-700\b/);

	assert.doesNotMatch(subjectField, /\bbg-surface-950\/70\b/);
	assert.doesNotMatch(subjectField, /\bopacity-75\b/);
	assert.doesNotMatch(subjectField, /\bopacity-50\b/);
});

test('Shared Assets All-view bucket headers use adaptive contrast tokens', () => {
	const assetsPage = readRepoFile('src/routes/groups/[slug]/assets/+page.svelte');
	const bucketHeader = sliceAround(assetsPage, 'id={`bucket-heading-${bucket.slug}`}', 420, 260);

	assert.match(bucketHeader, /\bborder-surface-200-800\b/);
	assert.match(bucketHeader, /\btext-surface-950-50!/);
	assert.match(bucketHeader, /\btext-tertiary-800-200\b/);

	assert.doesNotMatch(bucketHeader, /\bborder-surface-800\b/);
	assert.doesNotMatch(bucketHeader, /\btext-surface-50!/);
	assert.doesNotMatch(bucketHeader, /\btext-tertiary-500\b/);
});

test('FileUploadTrigger, ResponsiveTableScroll, and CoverMediaField adopt adaptive --control-border-focus outlines', () => {
	const themeCss = readRepoFile('src/3fp.css');
	const tokens = parseThemeLinearRgb(themeCss);
	const white = /** @type {[number, number, number]} */ ([1, 1, 1]);

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	assert.match(
		themeCss,
		/--control-border-focus:\s*light-dark\(\s*var\(--color-surface-950\),\s*var\(--color-primary-500\)\s*\);/
	);

	// Verify WCAG 2.1 SC 1.4.11 (>= 3.0:1) for adaptive focus outlines across light, dark, and dark-panel surfaces
	const focusPairs = [
		{
			label: 'Adaptive focus ring on light surface-50',
			fg: color('surface-950'),
			bg: color('surface-50')
		},
		{
			label: 'Adaptive focus ring on light surface-100',
			fg: color('surface-950'),
			bg: color('surface-100')
		},
		{
			label: 'Adaptive focus ring on dark surface-950',
			fg: color('primary-500'),
			bg: color('surface-950')
		},
		{
			label: 'Adaptive focus ring on dark surface-900',
			fg: color('primary-500'),
			bg: color('surface-900')
		},
		{
			label: 'CoverMediaField photo-overlay dark halo over white image',
			fg: color('surface-950'),
			bg: white
		}
	];
	for (const pair of focusPairs) {
		const ratio = contrastRatio(pair.fg, pair.bg);
		assert.ok(ratio >= 3.0, `${pair.label} contrast ${ratio.toFixed(2)}:1 is below required 3.0:1`);
	}

	const fileUploadTrigger = readRepoFile('src/lib/components/ui/FileUploadTrigger.svelte');
	assert.match(fileUploadTrigger, /focus-visible:outline-\[color:var\(--control-border-focus\)\]/);
	assert.match(
		fileUploadTrigger,
		/button:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(\s*--control-border-focus,\s*light-dark\(\s*var\(--color-surface-950\),\s*var\(--color-primary-500\)\s*\)\s*\);/s
	);
	assert.doesNotMatch(fileUploadTrigger, /\bfocus-visible:outline-primary-500\b/);
	assert.doesNotMatch(fileUploadTrigger, /outline:\s*2px\s+solid\s+var\(--color-primary-500\)/);

	const responsiveTableScroll = readRepoFile('src/lib/components/ui/ResponsiveTableScroll.svelte');
	const tableFocusMatch = responsiveTableScroll.match(
		/\.responsive-table-scroll:focus-visible\s*\{([^}]*)\}/s
	);
	assert.ok(
		tableFocusMatch,
		'Expected .responsive-table-scroll:focus-visible rule in ResponsiveTableScroll.svelte'
	);
	assert.match(
		tableFocusMatch[1],
		/outline:\s*2px\s+solid\s+var\(\s*--control-border-focus,\s*light-dark\(\s*var\(--color-surface-950\),\s*var\(--color-primary-500\)\s*\)\s*\);/s
	);
	assert.doesNotMatch(responsiveTableScroll, /outline:\s*2px\s+solid\s+var\(--color-primary-500\)/);

	const coverMediaField = readRepoFile('src/lib/components/ai/CoverMediaField.svelte');
	const coverFocusMatches = coverMediaField.match(
		/focus-visible:outline-\[color:var\(--control-border-focus\)\]/g
	);
	assert.equal(
		coverFocusMatches?.length,
		4,
		'Expected studio button, both remove buttons, and alt-text input in CoverMediaField.svelte to use --control-border-focus'
	);
	assert.doesNotMatch(coverMediaField, /\bfocus-visible:outline-primary-500\b/);
	assert.doesNotMatch(coverMediaField, /outline:\s*2px\s+solid\s+var\(--color-primary-500\)/);
	assert.match(
		coverMediaField,
		/\.cover-media-field\s*\{[^}]*--control-border-focus:\s*var\(--color-primary-500\);/s
	);
	assert.match(
		coverMediaField,
		/\.cover-media-preview-actions\s+button:focus-visible\s*\{[^}]*box-shadow:\s*0\s+0\s+0\s+\d+px\s+var\(--color-surface-950\);/s
	);
});

test('RideEditor inline email success and occurrence error feedback use 900-100 tokens meeting WCAG AA contrast', () => {
	const rideEditor = readRepoFile('src/lib/components/ride/RideEditor.svelte');
	const themeCss = readRepoFile('src/3fp.css');
	const tokens = parseThemeLinearRgb(themeCss);

	/**
	 * @param {string} name
	 */
	const color = (name) => {
		const value = tokens[name];
		assert.ok(value, `Missing color token --color-${name} in src/3fp.css`);
		return value;
	};

	const emailSuccessSnippet = sliceAround(rideEditor, '{organizerEmailSuccess}', 120, 40);
	assert.match(emailSuccessSnippet, /\btext-success-900-100\b/);
	assert.match(emailSuccessSnippet, /\brole="status"/);
	assert.doesNotMatch(emailSuccessSnippet, /\btext-success-700-300\b/);

	const occurrenceErrorSnippet = sliceAround(rideEditor, '{occurrenceSaveError}', 120, 40);
	assert.match(occurrenceErrorSnippet, /\btext-error-900-100\b/);
	assert.match(occurrenceErrorSnippet, /\brole="alert"/);
	assert.doesNotMatch(occurrenceErrorSnippet, /\btext-error-700-300\b/);

	assert.doesNotMatch(rideEditor, /\btext-success-700-300\b/);
	assert.doesNotMatch(rideEditor, /\btext-error-700-300\b/);

	const contrastPairs = [
		{
			label: 'success-900 on light surface-50',
			fg: color('success-900'),
			bg: color('surface-50')
		},
		{
			label: 'success-900 on light surface-100',
			fg: color('success-900'),
			bg: color('surface-100')
		},
		{
			label: 'success-100 on dark surface-800',
			fg: color('success-100'),
			bg: color('surface-800')
		},
		{
			label: 'success-100 on dark surface-900',
			fg: color('success-100'),
			bg: color('surface-900')
		},
		{
			label: 'error-900 on light surface-50',
			fg: color('error-900'),
			bg: color('surface-50')
		},
		{
			label: 'error-900 on light surface-100',
			fg: color('error-900'),
			bg: color('surface-100')
		},
		{
			label: 'error-100 on dark surface-800',
			fg: color('error-100'),
			bg: color('surface-800')
		},
		{
			label: 'error-100 on dark surface-900',
			fg: color('error-100'),
			bg: color('surface-900')
		}
	];

	for (const pair of contrastPairs) {
		const ratio = contrastRatio(pair.fg, pair.bg);
		assert.ok(ratio >= 4.5, `${pair.label} contrast ${ratio.toFixed(2)}:1 is below required 4.5:1`);
	}
});
