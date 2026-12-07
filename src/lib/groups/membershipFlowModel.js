export const DEFAULT_MEMBERSHIP_POLICY_MARKDOWN = `By joining, you agree to this membership policy.

Cancellation:
- You can cancel anytime.
- Cancellation takes effect at the end of your current billing cycle.

Refunds:
- Payments are non-refundable unless required by law.

Questions:
- Contact group organizers through the group page.`;

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeWhitespace(value) {
	return String(value || '')
		.replace(/\r\n/g, '\n')
		.replace(/[ \t]+/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const NORMALIZED_DEFAULT_POLICY_MARKDOWN = normalizeWhitespace(DEFAULT_MEMBERSHIP_POLICY_MARKDOWN);

/**
 * @param {unknown} value
 * @returns {string}
 */
export function safeExternalHttpUrl(value) {
	const trimmed = String(value || '').trim();
	if (!trimmed) return '';
	const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
		return parsed.toString();
	} catch {
		return '';
	}
}

/**
 * Normalizes a URL into a comparable host + path token (lowercase, no protocol, no www., no trailing slash).
 *
 * @param {unknown} value
 * @returns {{ host: string; hostAndPath: string }}
 */
function normalizeUrlComparison(value) {
	const safe = safeExternalHttpUrl(value);
	if (!safe) return { host: '', hostAndPath: '' };
	try {
		const parsed = new URL(safe);
		const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
		const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
		const search = parsed.search ? parsed.search.toLowerCase() : '';
		return {
			host,
			hostAndPath: `${host}${path}${search}`
		};
	} catch {
		return { host: '', hostAndPath: '' };
	}
}

/**
 * Formats a clean display host (e.g. "bikeeastbay.org") for an external club website.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatExternalWebsiteHost(value) {
	const { host, hostAndPath } = normalizeUrlComparison(value);
	if (!host) return '';
	if (!hostAndPath || hostAndPath === host) return host;
	return hostAndPath.length <= 48 ? hostAndPath : host;
}

/**
 * Escapes regex metacharacters in a literal string.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether a single sentence or line is a generic "Visit <url>..." boilerplate prompt
 * referencing the same external website domain.
 *
 * @param {string} text
 * @param {{ host: string; hostAndPath: string }} target
 * @returns {boolean}
 */
function isRedundantVisitSentence(text, target) {
	const cleaned = text.trim();
	if (!cleaned) return true;
	if (!target.host) return false;

	const lower = cleaned.toLowerCase();
	const mentionsDomain =
		lower.includes(target.host) || (target.hostAndPath && lower.includes(target.hostAndPath));
	if (!mentionsDomain) return false;

	// Strip the URL / domain occurrence(s) and check if the remaining text is generic visit boilerplate.
	const hostPattern = new RegExp(
		`(?:https?:\\/\\/)?(?:www\\.)?${escapeRegExp(target.host)}(?:\\/[^\\s,.;:!?)]*)?`,
		'gi'
	);
	const withoutUrl = cleaned
		.replace(hostPattern, ' ')
		.replace(/[\s.,;:!?()[\]"'–—-]+/g, ' ')
		.trim()
		.toLowerCase();

	if (!withoutUrl) return true;

	// Exact or near-exact matches for the seeded directory "Visit <url> for membership and participation details."
	// and common short variants like "Visit <url> to join", "See <url> for details", "Join at <url>".
	const boilerplatePattern =
		/^(?:please\s+)?(?:visit|see|check|go\s+to|join(?:\s+us)?(?:\s+at|\s+on|\s+via)?|sign\s+up(?:\s+at|\s+on)?|renew(?:\s+at|\s+on)?|more\s+info(?:rmation)?(?:\s+at|\s+on)?|website|official\s+website|club\s+website)(?:\s+(?:our|the|their|official|club)?\s*(?:website|site|page))?(?:\s+(?:for|to)\s+(?:membership|participation|joining|join|renew|more\s+info(?:rmation)?|details|and|or|\s)+)?$/i;

	if (boilerplatePattern.test(withoutUrl)) {
		return true;
	}

	return false;
}

/**
 * Deduplicates `joinInstructions` against `externalWebsiteUrl` so public handoff views
 * render at most one Visit prompt for the external club URL while preserving custom instructions.
 *
 * @param {{
 *   joinInstructions?: unknown;
 *   externalWebsiteUrl?: unknown;
 *   isClaimed?: boolean;
 * }} [options]
 */
export function normalizeExternalHandoffContent({
	joinInstructions = '',
	externalWebsiteUrl = '',
	isClaimed = false
} = {}) {
	const safeWebsiteUrl = safeExternalHttpUrl(externalWebsiteUrl);
	const target = normalizeUrlComparison(safeWebsiteUrl);
	const displayHost = formatExternalWebsiteHost(safeWebsiteUrl);
	const rawInstructions = String(joinInstructions || '')
		.replace(/\r\n/g, '\n')
		.trim();

	let uniqueInstructions = rawInstructions;
	if (rawInstructions && target.host) {
		const paragraphs = rawInstructions
			.split(/\n+/)
			.map((paragraph) => {
				const trimmed = paragraph.trim();
				if (!trimmed) return '';
				if (isRedundantVisitSentence(trimmed, target)) return '';

				// Also filter out trailing or standalone redundant Visit sentences inside a multi-sentence paragraph.
				const sentences = trimmed.split(/(?<=[.!?])\s+/);
				if (sentences.length > 1) {
					const kept = sentences.filter((sentence) => !isRedundantVisitSentence(sentence, target));
					return kept.join(' ').trim();
				}
				return trimmed;
			})
			.filter(Boolean);

		uniqueInstructions = paragraphs.join('\n\n').trim();
	}

	const summaryCopy = !isClaimed
		? safeWebsiteUrl
			? "Online memberships aren't managed on 3 Feet Please because this club profile hasn't been claimed yet. Join or renew directly on the official club website."
			: uniqueInstructions
				? "Online memberships aren't managed on 3 Feet Please because this club profile hasn't been claimed yet."
				: "Online memberships aren't managed on 3 Feet Please because this club profile hasn't been claimed yet. View the group profile for verified club details."
		: safeWebsiteUrl
			? "Online membership tiers haven't been published on 3 Feet Please yet. Join or renew directly on the official club website."
			: "Online membership tiers haven't been published on 3 Feet Please yet.";

	return {
		externalWebsiteUrl: safeWebsiteUrl,
		displayHost,
		uniqueInstructions,
		summaryCopy,
		hasExternalDestination: Boolean(safeWebsiteUrl || uniqueInstructions)
	};
}

/**
 * Returns true if a tier is a fixed $0 (non-custom) tier.
 *
 * @param {Record<string, any> | null | undefined} tier
 * @returns {boolean}
 */
export function isFreeFixedMembershipTier(tier) {
	if (!tier || typeof tier !== 'object') return false;
	if (tier.allow_custom_amount === true) return false;
	const monthlyAmount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
	const annualAmount = Number(tier.annual_amount_cents ?? 0);
	const oneTimeAmount = Number(tier.amount_cents ?? 0);
	return (
		(!Number.isFinite(monthlyAmount) || monthlyAmount <= 0) &&
		(!Number.isFinite(annualAmount) || annualAmount <= 0) &&
		(!Number.isFinite(oneTimeAmount) || oneTimeAmount <= 0)
	);
}

/**
 * Normalizes legacy contribution_mode values ('required_fee' -> 'paid').
 *
 * @param {unknown} value
 * @returns {'paid' | 'donation'}
 */
export function normalizeProgramContributionMode(value) {
	const raw = String(value || '')
		.trim()
		.toLowerCase();
	if (raw === 'paid' || raw === 'required_fee') return 'paid';
	return 'donation';
}

/**
 * Returns true when a program has at least one active tier and every active tier is fixed $0
 * (not paid mode and no custom-amount or positive-price tiers).
 *
 * @param {Record<string, any> | null | undefined} program
 * @param {Array<Record<string, any>> | null | undefined} tiers
 * @returns {boolean}
 */
export function isFreeOnlyMembershipProgram(program, tiers) {
	if (!program || typeof program !== 'object') return false;
	if (normalizeProgramContributionMode(program.contribution_mode) === 'paid') return false;
	const activeTiers = (Array.isArray(tiers) ? tiers : []).filter(
		(tier) => tier && typeof tier === 'object' && tier.is_active !== false
	);
	if (activeTiers.length === 0) return false;
	return activeTiers.every((tier) => isFreeFixedMembershipTier(tier));
}

/**
 * Derives shared flow-mode flags across public membership pages, server auto-follow loaders,
 * and partner microsite join hubs.
 *
 * @param {{
 *   program?: Record<string, any> | null;
 *   tiers?: Array<Record<string, any>> | null;
 *   isClaimed?: boolean;
 * }} [options]
 */
export function deriveMembershipFlowModel({ program = null, tiers = [], isClaimed = true } = {}) {
	const activeTiers = (Array.isArray(tiers) ? tiers : []).filter(
		(tier) => tier && typeof tier === 'object' && tier.is_active !== false
	);
	const contributionMode = normalizeProgramContributionMode(program?.contribution_mode);
	const isPrivate = program?.access_mode === 'private_request';
	const hasJoinableProgram = Boolean(
		isClaimed && program && program.enabled !== false && activeTiers.length > 0
	);
	const singleTier = activeTiers.length === 1 ? activeTiers[0] : null;
	const isSingleFreeTier = Boolean(
		hasJoinableProgram &&
		singleTier &&
		contributionMode !== 'paid' &&
		isFreeFixedMembershipTier(singleTier)
	);
	const isSingleFreePublicFlow = Boolean(isSingleFreeTier && !isPrivate);
	const canAutoFollowSingleFreeTier = Boolean(
		program?.enabled === true &&
		singleTier &&
		activeTiers.length === 1 &&
		contributionMode !== 'paid' &&
		!isPrivate &&
		isFreeFixedMembershipTier(singleTier)
	);
	const isFreeOnlyProgram = isFreeOnlyMembershipProgram(program, activeTiers);

	const singleTierSupportsIntervalSwitch = Boolean(
		singleTier &&
		singleTier.billing_type !== 'one_time' &&
		(singleTier.allow_custom_amount === true ||
			(Number(singleTier.monthly_amount_cents ?? singleTier.amount_cents ?? 0) > 0 &&
				Number(singleTier.annual_amount_cents ?? 0) > 0))
	);
	const shouldShowChangeTier = Boolean(
		hasJoinableProgram &&
		(activeTiers.length > 1 ||
			singleTier?.allow_custom_amount === true ||
			singleTierSupportsIntervalSwitch)
	);

	return {
		hasJoinableProgram,
		contributionMode,
		isPrivate,
		singleTier,
		isSingleFreeTier,
		isSingleFreePublicFlow,
		canAutoFollowSingleFreeTier,
		isFreeOnlyProgram,
		shouldShowTierSelection: hasJoinableProgram && !isSingleFreeTier,
		shouldShowSelectionSummary: hasJoinableProgram && !isSingleFreeTier,
		shouldShowChangeTier
	};
}

/**
 * Resolves the membership policy markdown to render on public membership and microsite join pages.
 * Suppresses unmodified `DEFAULT_MEMBERSHIP_POLICY_MARKDOWN` (which contains billing-cycle and
 * non-refundable clauses) on free-only programs, while always preserving custom organizer-authored
 * policy markdown whenever `policy_version > 1` or the text differs from the default template.
 *
 * @param {Record<string, any> | null | undefined} program
 * @param {Array<Record<string, any>> | null | undefined} tiers
 * @returns {string}
 */
export function resolveEffectiveMembershipPolicyMarkdown(program, tiers) {
	const raw = String(program?.policy_markdown || '').trim();
	if (!raw) return '';

	const isFreeOnly = isFreeOnlyMembershipProgram(program, tiers);
	if (!isFreeOnly) return raw;

	const policyVersion = Number(program?.policy_version ?? 1);
	if (Number.isFinite(policyVersion) && policyVersion > 1) {
		return raw;
	}

	if (normalizeWhitespace(raw) === NORMALIZED_DEFAULT_POLICY_MARKDOWN) {
		return '';
	}

	return raw;
}
