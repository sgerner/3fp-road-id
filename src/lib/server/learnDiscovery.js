import { US_STATE_OPTIONS } from '#lib/geo/usStates.js';

const STOP_WORDS = new Set([
	'a',
	'about',
	'above',
	'across',
	'after',
	'again',
	'against',
	'all',
	'also',
	'am',
	'an',
	'and',
	'another',
	'any',
	'anyone',
	'anything',
	'are',
	'around',
	'as',
	'at',
	'be',
	'because',
	'been',
	'before',
	'being',
	'between',
	'both',
	'but',
	'by',
	'can',
	'cannot',
	'could',
	'did',
	'do',
	'does',
	'doing',
	'done',
	'down',
	'during',
	'each',
	'either',
	'else',
	'even',
	'ever',
	'every',
	'find',
	'for',
	'from',
	'get',
	'getting',
	'give',
	'go',
	'going',
	'got',
	'had',
	'has',
	'have',
	'having',
	'he',
	'help',
	'her',
	'here',
	'hers',
	'him',
	'his',
	'how',
	'i',
	'if',
	'in',
	'into',
	'is',
	'it',
	'its',
	'just',
	'keep',
	'know',
	'let',
	'like',
	'look',
	'looking',
	'made',
	'make',
	'making',
	'many',
	'may',
	'me',
	'might',
	'mine',
	'more',
	'most',
	'much',
	'must',
	'my',
	'near',
	'nearby',
	'need',
	'no',
	'nor',
	'not',
	'now',
	'of',
	'off',
	'on',
	'once',
	'only',
	'or',
	'other',
	'our',
	'ours',
	'out',
	'over',
	'own',
	'please',
	'put',
	'same',
	'say',
	'see',
	'she',
	'should',
	'show',
	'since',
	'so',
	'some',
	'someone',
	'something',
	'still',
	'such',
	'take',
	'tell',
	'than',
	'that',
	'the',
	'their',
	'theirs',
	'them',
	'then',
	'there',
	'these',
	'they',
	'thing',
	'things',
	'this',
	'those',
	'through',
	'to',
	'too',
	'under',
	'until',
	'up',
	'us',
	'use',
	'using',
	'very',
	'want',
	'was',
	'way',
	'we',
	'well',
	'were',
	'what',
	'when',
	'where',
	'whether',
	'which',
	'while',
	'who',
	'whom',
	'whose',
	'why',
	'will',
	'with',
	'within',
	'without',
	'would',
	'you',
	'your',
	'yours'
]);

const VALID_US_STATE_CODES = new Set(US_STATE_OPTIONS.map((option) => option.code));
const NON_CITY_PLACEHOLDERS = new Set([
	'city',
	'your city',
	'anytown',
	'town',
	'state',
	'example',
	'sample',
	'municipality',
	'municipality name',
	'however',
	'therefore',
	'moreover',
	'furthermore',
	'nevertheless',
	'otherwise',
	'instead',
	'similarly',
	'specifically',
	'notably',
	'importantly'
]);
const STATISTICAL_LABEL_SUFFIX_PATTERN =
	/\b(?:odds\s+ratios?|relative\s+risks?|risk\s+ratios?|rate\s+ratios?|hazard\s+ratios?|prevalence\s+ratios?|standard\s+deviations?|mean\s+differences?|attributable\s+risks?|absolute\s+risks?|confidence\s+intervals?|margins?\s+of\s+error)(?:\s*\([^)]{1,24}\))?[*_"'`\s]*$/i;
const STATE_NAME_NON_SCOPE_SUFFIX =
	'(?:\\s*,?\\s*D\\.?C\\.?|\\s+(?:Area|Street|St\\.?|Avenue|Ave\\.?|Boulevard|Blvd\\.?|Road|Rd\\.?|Drive|Dr\\.?|Lane|Ln\\.?|Way|Court|Ct\\.?|Place|Pl\\.?|Parkway|Pkwy\\.?|Highway|Hwy\\.?|Circle|Cir\\.?|Terrace|Ter\\.?|Trail|Bridge|Park|Square|Elementary|Middle\\s+School|High\\s+School|University)\\b)';
const BODY_PUBLICATION_OR_ORG_SUFFIX =
	'(?:\\s+[A-Z][A-Za-z0-9\x27’-]*){0,5}\\s+(?:Manual|Handbook|Toolkit|Coalition|Association|Club)\\b';
const REFERENCE_OR_EXAMPLE_HEADING_PATTERN =
	/^(?:examples?|practical\s+examples?|exemplary\b.*|sample\b.*|resources?|additional\s+resources?|support(?:ing)?\s+materials?|guides?\s*(?:&|and)\s*tools?|case\s+study\s+template|related\s+articles?)\s*:?\s*$/i;
const INLINE_EXAMPLE_CALLOUT_LINE_PATTERN =
	/^\s*(?:[-*]\s*\*\*(?:press\s+release\s+template|media\s+advisory[^*]*|op-ed\s+framework|shareable\s+graphics|before\/after\s+visualizations)\s*:?\*\*|>\s*\*\*(?:good|bad)\s+example\s*:?\*\*|\*\*example\s+post\s*:?\*\*)/i;
const GENERAL_RESOURCE_FRAMING_PATTERN =
	/\b(?:your|our)\s+(?:city|cities|town|towns|community|communities|neighborhood|neighborhoods|locality|localities|municipality|municipalities|state)\b|\bother\s+(?:cities|towns|communities|municipalities|states)\b|\[(?:your\s+city|city(?:\/region)?|municipality(?:\s+name)?|neighborhood(?:\s+name)?|state(?:\/district)?|location)\]/i;
const ORDERED_US_STATE_NAMES = [...US_STATE_OPTIONS]
	.sort((a, b) => b.name.length - a.name.length)
	.map((option) => {
		const escapedName = option.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return {
			code: option.code,
			name: option.name,
			headerPattern: new RegExp(`\\b${escapedName}\\b(?!${STATE_NAME_NON_SCOPE_SUFFIX})`, 'i'),
			bodyPattern: new RegExp(
				`\\b${escapedName}\\b(?!${STATE_NAME_NON_SCOPE_SUFFIX}|${BODY_PUBLICATION_OR_ORG_SUFFIX})`,
				'i'
			)
		};
	});

const LEARN_EMBEDDING_DIM = 64;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}

export function tokenizeLearnText(value) {
	return safeTrim(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^a-z0-9\s-]/g, ' ')
		.split(/\s+/)
		.filter((token) => (token.length > 1 || /^\d+$/.test(token)) && !STOP_WORDS.has(token));
}

function hashToken(token) {
	let hash = 2166136261;
	for (let i = 0; i < token.length; i += 1) {
		hash ^= token.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

export function buildDeterministicEmbedding(text, dimensions = LEARN_EMBEDDING_DIM) {
	const vector = new Array(dimensions).fill(0);
	const tokens = tokenizeLearnText(text);
	if (!tokens.length) return vector;

	for (const token of tokens) {
		const hash = hashToken(token);
		const index = hash % dimensions;
		const sign = (hash & 1) === 0 ? 1 : -1;
		const weight = 1 + (token.length > 7 ? 0.25 : 0);
		vector[index] += sign * weight;
	}

	const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
	if (magnitude > 0) {
		for (let i = 0; i < vector.length; i += 1) {
			vector[i] = Number((vector[i] / magnitude).toFixed(6));
		}
	}
	return vector;
}

export function cosineSimilarity(a = [], b = []) {
	if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return 0;
	const length = Math.min(a.length, b.length);
	let dot = 0;
	let magA = 0;
	let magB = 0;
	for (let i = 0; i < length; i += 1) {
		const av = Number(a[i] || 0);
		const bv = Number(b[i] || 0);
		dot += av * bv;
		magA += av * av;
		magB += bv * bv;
	}
	if (!magA || !magB) return 0;
	return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function embeddingToVectorLiteral(embedding = []) {
	const vector = Array.isArray(embedding) ? embedding : [];
	return `[${vector.map((value) => Number(value || 0).toFixed(6)).join(',')}]`;
}

function extractTopTerms(text, limit = 12) {
	const frequencies = new Map();
	for (const token of tokenizeLearnText(text)) {
		if (!token || token.length < 3) continue;
		frequencies.set(token, (frequencies.get(token) || 0) + 1);
	}
	return Array.from(frequencies.entries())
		.sort((a, b) => {
			if (b[1] !== a[1]) return b[1] - a[1];
			return a[0].localeCompare(b[0]);
		})
		.slice(0, limit)
		.map(([term]) => term);
}

function classifyDifficulty(text) {
	const haystack = safeTrim(text).toLowerCase();
	if (/\b(beginner|starter|new rider|first time|intro)\b/.test(haystack)) return 'beginner';
	if (/\b(intermediate|moderate)\b/.test(haystack)) return 'intermediate';
	if (/\b(advanced|expert|race pace|technical)\b/.test(haystack)) return 'advanced';
	return 'all-levels';
}

function classifyRideType(text) {
	const haystack = safeTrim(text).toLowerCase();
	if (/\b(gravel)\b/.test(haystack)) return 'gravel';
	if (/\b(mtb|mountain|trail)\b/.test(haystack)) return 'mountain';
	if (/\b(commut|city ride|transportation)\b/.test(haystack)) return 'commute';
	if (/\b(family|kids|youth)\b/.test(haystack)) return 'family';
	if (/\b(road|pace line|peloton)\b/.test(haystack)) return 'road';
	return 'mixed';
}

function classifyContentType({
	title = '',
	summary = '',
	bodyMarkdown = '',
	categoryName = '',
	subcategoryName = ''
}) {
	const titleText = safeTrim(title).toLowerCase();
	const headerText = `${title} ${summary} ${categoryName} ${subcategoryName}`.toLowerCase();
	const haystack = `${headerText} ${bodyMarkdown}`.toLowerCase();

	const isExplicitSafetyOrTragedyTitle =
		/\b(crash|emergenc(?:y|ies)|cyclists?\s+safety|rider\s+safety|bike\s+safety|road\s+safety|street\s+safety|safer\s+cycling|road\s+share|ride\s+safety|safety\s+and\s+logistics|first\s+aid|traged(?:y|ies)|emotional\s+support|family\s+outreach|victim\s+resources?|ghost\s+bikes?|memorial\s*(?:&|and)?\s*vigil)\b/.test(
			titleText
		);

	if (
		!isExplicitSafetyOrTragedyTitle &&
		/\b(polic(?:y|ies)|ordinances?|resolutions?|legislations?|bills?|laws?|sarah'?s\s+law|complete\s+streets|ballot\s+measures?|candidate\s+(?:forum|interview|questionnaire))\b/.test(
			titleText
		) &&
		!/\bconflict\s+resolution\b/.test(titleText)
	) {
		return 'policy';
	}

	const hasExplicitSafetyHeader =
		isExplicitSafetyOrTragedyTitle ||
		/\b(crash\s+response|emergenc(?:y|ies)|cyclists?\s+safety|rider\s+safety|bike\s+safety|road\s+safety|street\s+safety|safer\s+cycling|road\s+share|ride\s+safety|safety\s+and\s+logistics|first\s+aid|traged(?:y|ies)|emotional\s+support|family\s+outreach|victim\s+resources?|ghost\s+bikes?|memorial\s*(?:&|and)?\s*vigil)\b/.test(
			headerText
		);
	if (hasExplicitSafetyHeader) return 'safety';

	if (
		/\b(checklists?|templates?|worksheets?|trackers?|spreadsheets?|toolkits?)\b/.test(titleText)
	) {
		return 'toolkit';
	}
	if (/\b(how\s+to|guides?|playbooks?|manuals?|tips\s+for)\b/.test(titleText)) {
		return 'guide';
	}

	const hasPolicyOrElectionHeader =
		!/\bconflict\s+resolution\b/.test(headerText) &&
		/\b(polic(?:y|ies)|ordinances?|resolutions?|legislations?|elections?|candidates?|ballots?|voters?|nonpart[ir]isan|advocacy\s+letters?|op-eds?|complete\s+streets|sarah'?s\s+law|elected\s+officials?|questionnaires?)\b/.test(
			headerText
		);

	if (
		!hasPolicyOrElectionHeader &&
		/\b(call\s+911|crash\s+response|emergency\s+protocols?|door\s+zone|dutch\s+reach|traffic\s+violence|minimum[- ]passing[- ]distance|medical\s+attention|assess\s+injur(?:y|ies))\b/.test(
			haystack
		)
	) {
		return 'safety';
	}

	if (hasPolicyOrElectionHeader) {
		return 'policy';
	}

	if (
		/\b(checklists?|templates?|worksheets?|trackers?|spreadsheets?|toolkits?)\b/.test(headerText)
	) {
		return 'toolkit';
	}
	if (/\b(stor(?:y|ies)|case\s+stud(?:y|ies)|spotlights?)\b/.test(headerText)) {
		return 'story';
	}
	if (
		/\b(how\s+to|guides?|playbooks?|manuals?|orientations?|leadership|facilitation|insurances?|conflict\s+resolution|tools\s+to\s+organize)\b/.test(
			headerText
		)
	) {
		return 'guide';
	}
	if (/\b(events?|calendars?|upcoming|meetups?|critical\s+mass)\b/.test(headerText)) {
		return 'event';
	}
	if (/\b(crash|safety|hazard|helmet|waiver|alert)\b/.test(headerText)) {
		return 'safety';
	}

	if (/\b(checklist|template|worksheet|tracker|spreadsheet)\b/.test(haystack)) return 'toolkit';
	if (/\b(story|case study|spotlight|interview)\b/.test(haystack)) return 'story';
	if (/\b(how to|guide|playbook|manual|steps?)\b/.test(haystack)) return 'guide';
	if (
		/\b(ordinances?|legislations?|city\s+council\s+resolutions?|sarah'?s\s+law)\b/.test(haystack)
	) {
		return 'policy';
	}
	if (/\b(event|calendar|upcoming|meetup)\b/.test(haystack)) return 'event';
	if (/\b(crash|safety|response|alert|waiver)\b/.test(haystack)) return 'safety';
	return 'reference';
}

function extractAudience(text) {
	const haystack = safeTrim(text).toLowerCase();
	const audience = [];
	if (/\b(beginner|new rider)\b/.test(haystack)) audience.push('beginners');
	if (/\b(youth|kid|student|school)\b/.test(haystack)) audience.push('youth');
	if (/\b(women|girls|femme)\b/.test(haystack)) audience.push('women');
	if (/\b(advocate|organizer|leader)\b/.test(haystack)) audience.push('organizers');
	if (/\b(commuter|commuting)\b/.test(haystack)) audience.push('commuters');
	if (/\b(family|parents?)\b/.test(haystack)) audience.push('families');
	return Array.from(new Set(audience));
}

function stripMarkdownLinks(text) {
	return String(text ?? '').replace(/!?\[[^\]]*\]\([^)\n]*\)/g, ' ');
}

function buildScopedBodyText(bodyMarkdown = '') {
	const sections = splitByHeadings(bodyMarkdown);
	/** @type {string[]} */
	const keptLines = [];
	for (const section of sections) {
		if (REFERENCE_OR_EXAMPLE_HEADING_PATTERN.test(safeTrim(section.heading))) {
			continue;
		}
		for (const line of section.lines) {
			if (INLINE_EXAMPLE_CALLOUT_LINE_PATTERN.test(line)) continue;
			keptLines.push(line);
		}
	}
	return stripMarkdownLinks(keptLines.join('\n'));
}

/**
 * @param {string} source
 * @returns {Array<{ city: string, state: string }>}
 */
function findValidCityStateMatches(source) {
	/** @type {Array<{ city: string, state: string }>} */
	const matches = [];
	if (!source) return matches;
	for (const cityStateMatch of source.matchAll(
		/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*,\s*([A-Z]{2})(?!\s+\d(?![0-9]{4}\b))(?!\s+systems?\b)\b/g
	)) {
		const candidateCity = cityStateMatch[1].trim();
		const candidateState = cityStateMatch[2];
		if (!VALID_US_STATE_CODES.has(candidateState)) continue;
		if (NON_CITY_PLACEHOLDERS.has(candidateCity.toLowerCase())) continue;
		const matchStart = cityStateMatch.index ?? 0;
		const prefixThroughCity = source.slice(
			Math.max(0, matchStart - 24),
			matchStart + cityStateMatch[1].length
		);
		if (
			STATISTICAL_LABEL_SUFFIX_PATTERN.test(candidateCity) ||
			STATISTICAL_LABEL_SUFFIX_PATTERN.test(prefixThroughCity)
		) {
			continue;
		}
		matches.push({ city: candidateCity, state: candidateState });
	}
	return matches;
}

/**
 * @param {string} source
 * @param {{ isHeader?: boolean }} [options]
 * @returns {string[]}
 */
function findValidStateNameMatches(source, { isHeader = false } = {}) {
	/** @type {string[]} */
	const codes = [];
	if (!source) return codes;
	for (const stateEntry of ORDERED_US_STATE_NAMES) {
		const pattern = isHeader ? stateEntry.headerPattern : stateEntry.bodyPattern;
		if (pattern.test(source)) {
			codes.push(stateEntry.code);
		}
	}
	return codes;
}

/**
 * @param {string} rawLineValue
 * @returns {{ geo_scope: 'city' | 'state', geo_city: string | null, geo_state: string } | null}
 */
function parseExplicitLocationValue(rawLineValue) {
	const cleaned = stripMarkdownLinks(rawLineValue)
		.replace(/[*_`~]/g, '')
		.trim();
	if (!cleaned || /^[[(]/.test(cleaned)) return null;
	if (/\b(?:city|state|province|country|location|tbd|your\s+city|municipality)\b/i.test(cleaned)) {
		return null;
	}
	const cityCodeMatches = findValidCityStateMatches(cleaned);
	if (cityCodeMatches.length > 0) {
		return {
			geo_scope: 'city',
			geo_city: cityCodeMatches[0].city,
			geo_state: cityCodeMatches[0].state
		};
	}
	const cityStateNameMatch = cleaned.match(
		/^([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*,\s*([A-Za-z .]+?)\s*$/
	);
	if (cityStateNameMatch) {
		const candidateCity = cityStateNameMatch[1].trim();
		const statePart = cityStateNameMatch[2].trim();
		if (!NON_CITY_PLACEHOLDERS.has(candidateCity.toLowerCase())) {
			const matchedState = ORDERED_US_STATE_NAMES.find((entry) =>
				new RegExp(`^${entry.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(statePart)
			);
			if (matchedState) {
				return {
					geo_scope: 'city',
					geo_city: candidateCity,
					geo_state: matchedState.code
				};
			}
		}
	}
	const stateCodes = findValidStateNameMatches(cleaned, { isHeader: true });
	if (stateCodes.length === 1) {
		return {
			geo_scope: 'state',
			geo_city: null,
			geo_state: stateCodes[0]
		};
	}
	return null;
}

/**
 * @param {string} bodyMarkdown
 * @returns {{ geo_scope: 'city' | 'state', geo_city: string | null, geo_state: string } | null}
 */
function extractExplicitBodyLocationHeader(bodyMarkdown) {
	for (const line of String(bodyMarkdown ?? '').split(/\r?\n/)) {
		const match = line.match(/^\s*(?:[-*]\s*)?(?:\*\*|__)?location(?:\*\*|__)?\s*:\s*(.+)$/i);
		if (!match) continue;
		const parsed = parseExplicitLocationValue(match[1]);
		if (parsed) return parsed;
	}
	return null;
}

/**
 * @param {string} text
 * @param {string} city
 */
function textMentionsPlaceName(text, city) {
	if (!text || !city) return false;
	const escaped = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`\\b${escaped}\\b`, 'i').test(text);
}

/**
 * @param {{
 *   locationHint?: string,
 *   title?: string,
 *   summary?: string,
 *   bodyMarkdown?: string
 * }} [input]
 * @returns {{ geo_scope: string, geo_city: string | null, geo_state: string | null }}
 */
function extractLocation({ locationHint = '', title = '', summary = '', bodyMarkdown = '' } = {}) {
	const fullRaw = [locationHint, title, summary, bodyMarkdown]
		.map(safeTrim)
		.filter(Boolean)
		.join(' ');
	if (!fullRaw) return { geo_scope: 'global', geo_city: null, geo_state: null };

	// 1a. Explicit locationHint or structured "Location: ..." metadata line
	if (safeTrim(locationHint)) {
		const hintParsed = parseExplicitLocationValue(locationHint);
		if (hintParsed) return hintParsed;
	}
	const explicitBodyLocation = extractExplicitBodyLocationHeader(bodyMarkdown);
	if (explicitBodyLocation) {
		return explicitBodyLocation;
	}

	const headerText = stripMarkdownLinks(`${safeTrim(title)} ${safeTrim(summary)}`).trim();
	const scopedBodyText = buildScopedBodyText(bodyMarkdown);
	const bodyCityStateMatches = findValidCityStateMatches(scopedBodyText);

	// 1b. Direct header (title / summary) scope evidence
	const headerCityStateMatches = findValidCityStateMatches(headerText);
	if (headerCityStateMatches.length > 0) {
		return {
			geo_scope: 'city',
			geo_city: headerCityStateMatches[0].city,
			geo_state: headerCityStateMatches[0].state
		};
	}

	const headerStateCodes = findValidStateNameMatches(headerText, { isHeader: true });
	if (headerStateCodes.length > 0) {
		const primaryState = headerStateCodes[0];
		const matchingBodyCity = bodyCityStateMatches.find((item) => item.state === primaryState);
		if (matchingBodyCity) {
			return {
				geo_scope: 'city',
				geo_city: matchingBodyCity.city,
				geo_state: matchingBodyCity.state
			};
		}
		return {
			geo_scope: 'state',
			geo_city: null,
			geo_state: primaryState
		};
	}

	// 1c. Body City, ST corroborated by the same city name in title or summary
	for (const match of bodyCityStateMatches) {
		if (textMentionsPlaceName(headerText, match.city)) {
			return {
				geo_scope: 'city',
				geo_city: match.city,
				geo_state: match.state
			};
		}
	}

	// 2. Scoped single-state body evidence (excluded when article uses general-resource framing or cites multiple states)
	const bodyStateCodes = findValidStateNameMatches(scopedBodyText, { isHeader: false });
	const distinctBodyStates = new Set([
		...bodyCityStateMatches.map((item) => item.state),
		...bodyStateCodes
	]);
	const hasGeneralResourceFraming = GENERAL_RESOURCE_FRAMING_PATTERN.test(
		`${safeTrim(title)}\n${safeTrim(summary)}\n${safeTrim(bodyMarkdown)}`
	);

	if (distinctBodyStates.size === 1 && !hasGeneralResourceFraming) {
		if (bodyCityStateMatches.length > 0) {
			return {
				geo_scope: 'city',
				geo_city: bodyCityStateMatches[0].city,
				geo_state: bodyCityStateMatches[0].state
			};
		}
		if (bodyStateCodes.length > 0) {
			return {
				geo_scope: 'state',
				geo_city: null,
				geo_state: bodyStateCodes[0]
			};
		}
	}

	if (/\b(local|neighborhood|community|tempe|phoenix|mesa|tucson|scottsdale)\b/i.test(fullRaw)) {
		return { geo_scope: 'metro', geo_city: null, geo_state: null };
	}

	if (/\b(usa|united states|national|federal)\b/i.test(fullRaw)) {
		return { geo_scope: 'national', geo_city: null, geo_state: null };
	}

	return { geo_scope: 'global', geo_city: null, geo_state: null };
}

function inferEvergreen(text) {
	const haystack = safeTrim(text).toLowerCase();
	if (/\b(20\d{2})\b/.test(haystack)) return false;
	if (/\b(upcoming|this month|next week|register by|deadline)\b/.test(haystack)) return false;
	return true;
}

function safeUnique(values, limit = 16) {
	const out = [];
	for (const value of values || []) {
		const cleaned = safeTrim(value).toLowerCase();
		if (!cleaned) continue;
		if (out.includes(cleaned)) continue;
		out.push(cleaned);
		if (out.length >= limit) break;
	}
	return out;
}

export function inferLearnArticleSearchSignals({
	title = '',
	summary = '',
	bodyMarkdown = '',
	categoryName = '',
	subcategoryName = '',
	locationHint = ''
}) {
	const contextText = [title, summary, categoryName, subcategoryName, bodyMarkdown].join('\n');
	const location = extractLocation({
		locationHint,
		title,
		summary,
		bodyMarkdown
	});
	const tags = safeUnique(
		[
			...extractTopTerms(`${title} ${summary}`, 6),
			...extractTopTerms(`${categoryName} ${subcategoryName}`, 4),
			...extractTopTerms(bodyMarkdown, 8)
		],
		14
	);
	const audience = extractAudience(contextText);
	const difficulty = classifyDifficulty(contextText);
	const rideType = classifyRideType(contextText);
	const contentType = classifyContentType({
		title,
		summary,
		bodyMarkdown,
		categoryName,
		subcategoryName
	});
	const isEvergreen = inferEvergreen(contextText);
	const embedding = buildDeterministicEmbedding(
		[title, summary, categoryName, subcategoryName, tags.join(' '), bodyMarkdown].join('\n')
	);

	const metadataConfidence = clamp(
		0.4 +
			(tags.length >= 5 ? 0.15 : 0) +
			(audience.length ? 0.1 : 0) +
			(location.geo_scope !== 'global' ? 0.1 : 0) +
			(contentType !== 'reference' ? 0.08 : 0),
		0.4,
		0.95
	);

	return {
		tags,
		audience,
		difficulty_level: difficulty,
		ride_type: rideType,
		geo_scope: location.geo_scope,
		geo_city: location.geo_city,
		geo_state: location.geo_state,
		content_type: contentType,
		is_evergreen: isEvergreen,
		metadata_confidence: Number(metadataConfidence.toFixed(2)),
		embedding,
		embedding_literal: embeddingToVectorLiteral(embedding)
	};
}

function splitByHeadings(markdown = '') {
	const lines = String(markdown || '').split('\n');
	const sections = [];
	/** @type {{ heading: string, lines: string[] }} */
	let current = { heading: 'Overview', lines: [] };

	for (const line of lines) {
		const headingMatch = line.match(/^#{1,3}\s+(.+)/);
		if (headingMatch) {
			if (current.lines.length) sections.push(current);
			current = { heading: safeTrim(headingMatch[1]) || 'Section', lines: [] };
			continue;
		}
		current.lines.push(line);
	}
	if (current.lines.length) sections.push(current);
	return sections;
}

/**
 * @param {{
 *   title?: string,
 *   summary?: string,
 *   bodyMarkdown?: string,
 *   categoryName?: string,
 *   signals?: Record<string, any> | null,
 *   maxChunkChars?: number
 * }} [options]
 */
export function buildLearnArticleChunks({
	title = '',
	summary = '',
	bodyMarkdown = '',
	categoryName = '',
	signals = null,
	maxChunkChars = 900
} = {}) {
	const resolvedSignals =
		signals ||
		inferLearnArticleSearchSignals({
			title,
			summary,
			bodyMarkdown,
			categoryName,
			subcategoryName: ''
		});
	const sections = splitByHeadings(bodyMarkdown);
	const chunks = [];
	let index = 0;

	for (const section of sections) {
		const raw = section.lines.join('\n').replace(/\s+/g, ' ').trim();
		if (!raw) continue;
		for (let cursor = 0; cursor < raw.length; cursor += maxChunkChars) {
			const chunkText = raw.slice(cursor, cursor + maxChunkChars).trim();
			if (!chunkText) continue;
			const chunkEmbedding = buildDeterministicEmbedding(
				`${title}\n${section.heading}\n${chunkText}\n${resolvedSignals.tags.join(' ')}`
			);
			chunks.push({
				chunk_index: index,
				heading: section.heading,
				chunk_text: chunkText,
				chunk_chars: chunkText.length,
				tags: safeUnique(
					[...resolvedSignals.tags, ...extractTopTerms(`${section.heading} ${chunkText}`, 8)],
					16
				),
				embedding: chunkEmbedding,
				embedding_literal: embeddingToVectorLiteral(chunkEmbedding)
			});
			index += 1;
		}
	}

	if (!chunks.length) {
		const fallbackText = safeTrim(summary || bodyMarkdown || title);
		if (fallbackText) {
			const fallbackEmbedding = buildDeterministicEmbedding(fallbackText);
			chunks.push({
				chunk_index: 0,
				heading: 'Overview',
				chunk_text: fallbackText,
				chunk_chars: fallbackText.length,
				tags: safeUnique(resolvedSignals.tags, 16),
				embedding: fallbackEmbedding,
				embedding_literal: embeddingToVectorLiteral(fallbackEmbedding)
			});
		}
	}

	return chunks;
}

function parseVectorColumn(raw, dimensions = LEARN_EMBEDDING_DIM) {
	if (Array.isArray(raw)) return raw.map((value) => Number(value || 0));
	const text = safeTrim(raw);
	if (!text) return new Array(dimensions).fill(0);
	const stripped = text.replace(/^\[/, '').replace(/\]$/, '');
	const values = stripped
		.split(',')
		.map((entry) => Number(entry.trim()))
		.filter((entry) => Number.isFinite(entry));
	if (values.length === dimensions) return values;
	if (values.length > dimensions) return values.slice(0, dimensions);
	return [...values, ...new Array(dimensions - values.length).fill(0)];
}

export function parseLearnEmbedding(raw) {
	return parseVectorColumn(raw, LEARN_EMBEDDING_DIM);
}

/**
 * @param {any} supabase
 * @param {{ articleId: any, chunks: any[], userId?: string | null }} options
 */
export async function syncLearnArticleChunks(supabase, { articleId, chunks, userId = null }) {
	if (!articleId || !supabase) return;
	await supabase.from('learn_article_chunks').delete().eq('article_id', articleId);
	if (!Array.isArray(chunks) || !chunks.length) return;

	const rows = chunks.map((chunk) => ({
		article_id: articleId,
		chunk_index: chunk.chunk_index,
		heading: chunk.heading,
		chunk_text: chunk.chunk_text,
		chunk_chars: chunk.chunk_chars,
		tags: chunk.tags,
		embedding: chunk.embedding_literal,
		created_by_user_id: userId || null,
		updated_by_user_id: userId || null
	}));
	const { error } = await supabase.from('learn_article_chunks').insert(rows);
	if (error) {
		console.warn('Unable to sync learn article chunks', error);
	}
}
