/**
 * @typedef {{
 *   id?: string | number | null,
 *   label?: string | null,
 *   field_type?: string | null,
 *   fieldType?: string | null,
 *   opportunity_id?: string | number | null,
 *   opportunityId?: string | number | null,
 *   position?: number | string | null,
 *   is_required?: boolean | null,
 *   options?: unknown
 * }} VolunteerCustomQuestion
 */

/**
 * @typedef {{
 *   id?: string | number | null,
 *   signup_id?: string | number | null,
 *   signupId?: string | number | null,
 *   question_id?: string | number | null,
 *   questionId?: string | number | null,
 *   custom_question_id?: string | number | null,
 *   response?: unknown,
 *   answer?: unknown,
 *   value?: unknown,
 *   created_at?: string | Date | null,
 *   createdAt?: string | Date | null
 * }} VolunteerResponseRecord
 */

/**
 * @typedef {{
 *   key: string,
 *   questionId: string,
 *   label: string,
 *   value: string,
 *   opportunityId: string | null
 * }} FormattedVolunteerResponseEntry
 */

/** @type {Record<string, string>} */
const NAMED_HTML_ENTITIES = {
	nbsp: ' ',
	quot: '"',
	apos: "'",
	amp: '&',
	lt: '<',
	gt: '>',
	ndash: '–',
	mdash: '—',
	lsquo: '‘',
	rsquo: '’',
	ldquo: '“',
	rdquo: '”',
	hellip: '…',
	bull: '•',
	copy: '©',
	reg: '®',
	trade: '™'
};

/**
 * Decodes numeric (decimal and hex) and common named HTML entities in a single pass.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function decodeHtmlEntities(value) {
	if (value === null || value === undefined) return '';
	const input = String(value);
	if (!input || !input.includes('&')) return input;

	return input.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, named) => {
		if (dec !== undefined) {
			const code = Number.parseInt(dec, 10);
			if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
				try {
					return String.fromCodePoint(code);
				} catch {
					return match;
				}
			}
			return match;
		}
		if (hex !== undefined) {
			const code = Number.parseInt(hex, 16);
			if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
				try {
					return String.fromCodePoint(code);
				} catch {
					return match;
				}
			}
			return match;
		}
		if (named !== undefined) {
			const key = String(named).toLowerCase();
			if (Object.hasOwn(NAMED_HTML_ENTITIES, key)) {
				return NAMED_HTML_ENTITIES[key];
			}
		}
		return match;
	});
}

const INLINE_TAG_PATTERN =
	/<\/?(?:a|abbr|b|cite|code|del|em|i|ins|kbd|mark|q|s|samp|small|span|strong|sub|sup|time|u|var)(?:\s[^>]*)?>/gi;

/**
 * Converts rendered HTML into clean plain text with HTML tags stripped and entities decoded.
 *
 * @param {unknown} html
 * @returns {string}
 */
export function plainTextFromHtml(html) {
	if (!html) return '';
	const withoutInlineTags = String(html).replace(INLINE_TAG_PATTERN, '');
	const withoutTags = withoutInlineTags.replace(/<[^>]*>/g, ' ');
	return decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
}

/**
 * @param {VolunteerCustomQuestion | null | undefined} question
 * @returns {string}
 */
function getQuestionFieldType(question) {
	return String(question?.field_type ?? question?.fieldType ?? '')
		.trim()
		.toLowerCase();
}

/**
 * @param {VolunteerCustomQuestion | null | undefined} question
 * @returns {string | null}
 */
function getQuestionOpportunityId(question) {
	const raw = question?.opportunity_id ?? question?.opportunityId ?? null;
	if (raw === null || raw === undefined) return null;
	const trimmed = String(raw).trim();
	return trimmed || null;
}

/**
 * Sorts custom questions by ascending `position` while keeping original order for ties.
 *
 * @param {VolunteerCustomQuestion[] | null | undefined} questions
 * @returns {VolunteerCustomQuestion[]}
 */
export function sortCustomQuestions(questions) {
	if (!Array.isArray(questions) || questions.length === 0) return [];
	return questions
		.map((question, index) => ({ question, index }))
		.filter((item) =>
			Boolean(item.question && item.question.id !== undefined && item.question.id !== null)
		)
		.sort((a, b) => {
			const posA = Number(a.question?.position);
			const posB = Number(b.question?.position);
			const normA = Number.isFinite(posA) ? posA : Number.MAX_SAFE_INTEGER;
			const normB = Number.isFinite(posB) ? posB : Number.MAX_SAFE_INTEGER;
			if (normA !== normB) return normA - normB;
			return a.index - b.index;
		})
		.map((item) => item.question);
}

/**
 * Extracts the raw response value from a response row or primitive.
 *
 * @param {VolunteerResponseRecord | unknown} responseRow
 * @returns {unknown}
 */
export function extractRawResponseValue(responseRow) {
	if (!responseRow || typeof responseRow !== 'object' || Array.isArray(responseRow)) {
		return responseRow;
	}
	const record = /** @type {Record<string, unknown>} */ (responseRow);
	if ('response' in record && record.response !== undefined) return record.response;
	if ('answer' in record && record.answer !== undefined) return record.answer;
	if ('value' in record && record.value !== undefined) return record.value;
	return '';
}

/**
 * Formats a volunteer's custom question answer into user-readable text.
 * Returns empty string `''` when the response is empty/unanswered.
 *
 * @param {unknown} rawInput
 * @param {VolunteerCustomQuestion | null | undefined} [question]
 * @returns {string}
 */
export function formatVolunteerResponseValue(rawInput, question = null) {
	const raw = extractRawResponseValue(rawInput);
	if (raw === null || raw === undefined) return '';

	const fieldType = getQuestionFieldType(question);

	if (fieldType === 'checkbox' || typeof raw === 'boolean') {
		if (raw === true || raw === 'true') return 'Yes';
		if (raw === false || raw === 'false') {
			return fieldType === 'checkbox' ? 'No' : 'No';
		}
		const trimmed = String(raw).trim();
		return trimmed;
	}

	if (Array.isArray(raw)) {
		const parts = raw
			.map((entry) => (entry === null || entry === undefined ? '' : String(entry).trim()))
			.filter(Boolean);
		return parts.join(', ');
	}

	if (typeof raw === 'number') {
		return Number.isFinite(raw) ? String(raw) : '';
	}

	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return '';
		if (fieldType === 'multiselect' || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
			try {
				const parsed = JSON.parse(trimmed);
				if (Array.isArray(parsed)) {
					return parsed
						.map((entry) => (entry === null || entry === undefined ? '' : String(entry).trim()))
						.filter(Boolean)
						.join(', ');
				}
			} catch {
				// Treat as regular string when not valid JSON array.
			}
		}
		return trimmed;
	}

	if (typeof raw === 'object') {
		try {
			return JSON.stringify(raw);
		} catch {
			return '';
		}
	}

	return String(raw).trim();
}

/**
 * Resolves formatted question-and-answer entries for a volunteer or set of signups.
 *
 * @param {VolunteerResponseRecord[] | null | undefined} responses
 * @param {VolunteerCustomQuestion[] | null | undefined} customQuestions
 * @param {{
 *   opportunityTitlesById?: Map<string, string> | Record<string, string> | null,
 *   prefixOpportunityTitle?: boolean
 * }} [options]
 * @returns {FormattedVolunteerResponseEntry[]}
 */
export function resolveVolunteerResponseEntries(responses, customQuestions, options = {}) {
	if (!Array.isArray(responses) || responses.length === 0) return [];

	const orderedQuestions = sortCustomQuestions(customQuestions);
	const questionsById = new Map(
		orderedQuestions.map((question) => [String(question.id), question])
	);
	const { opportunityTitlesById = null, prefixOpportunityTitle = false } = options;

	/**
	 * @param {string | null} opportunityId
	 * @returns {string}
	 */
	const lookupOpportunityTitle = (opportunityId) => {
		if (!opportunityId || !opportunityTitlesById) return '';
		if (opportunityTitlesById instanceof Map) {
			return String(opportunityTitlesById.get(opportunityId) ?? '').trim();
		}
		return String(opportunityTitlesById[opportunityId] ?? '').trim();
	};

	/** @type {Map<string, VolunteerResponseRecord[]>} */
	const responsesByQuestionId = new Map();
	for (const row of responses) {
		if (!row || typeof row !== 'object') continue;
		const qIdRaw = row.question_id ?? row.questionId ?? row.custom_question_id ?? null;
		if (qIdRaw === null || qIdRaw === undefined) continue;
		const qId = String(qIdRaw).trim();
		if (!qId) continue;
		if (!responsesByQuestionId.has(qId)) {
			responsesByQuestionId.set(qId, []);
		}
		responsesByQuestionId.get(qId)?.push(row);
	}

	/** @type {FormattedVolunteerResponseEntry[]} */
	const entries = [];
	const handledQuestionIds = new Set();

	for (const question of orderedQuestions) {
		const qId = String(question.id);
		handledQuestionIds.add(qId);
		const matchingRows = responsesByQuestionId.get(qId);
		if (!matchingRows?.length) continue;

		const opportunityId = getQuestionOpportunityId(question);
		const baseLabel = String(question.label ?? '').trim() || 'Question';
		const roleTitle = prefixOpportunityTitle ? lookupOpportunityTitle(opportunityId) : '';
		const label = roleTitle ? `${roleTitle} — ${baseLabel}` : baseLabel;

		// Deduplicate identical formatted answers across multiple signups (e.g. event-wide questions).
		const seenValues = new Set();
		for (let idx = 0; idx < matchingRows.length; idx += 1) {
			const row = matchingRows[idx];
			const formatted = formatVolunteerResponseValue(row, question);
			if (!formatted) continue;
			if (seenValues.has(formatted)) continue;
			seenValues.add(formatted);
			entries.push({
				key: row?.id ? String(row.id) : `${qId}-${idx}`,
				questionId: qId,
				label,
				value: formatted,
				opportunityId
			});
		}
	}

	// Fallback for responses whose question metadata was not present in customQuestions
	for (const [qId, matchingRows] of responsesByQuestionId.entries()) {
		if (handledQuestionIds.has(qId)) continue;
		const question = questionsById.get(qId) ?? null;
		const seenValues = new Set();
		for (let idx = 0; idx < matchingRows.length; idx += 1) {
			const row = matchingRows[idx];
			const formatted = formatVolunteerResponseValue(row, question);
			if (!formatted) continue;
			if (seenValues.has(formatted)) continue;
			seenValues.add(formatted);
			entries.push({
				key: row?.id ? String(row.id) : `${qId}-${idx}`,
				questionId: qId,
				label: 'Response',
				value: formatted,
				opportunityId: null
			});
		}
	}

	return entries;
}

/**
 * Escapes a value as an RFC-4180 double-quoted CSV cell.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatCsvCell(value) {
	if (value === null || value === undefined) return '""';
	const str = String(value).replace(/"/g, '""');
	return `"${str}"`;
}

/**
 * Builds ordered custom question metadata and escaped CSV header cells.
 *
 * @param {VolunteerCustomQuestion[] | null | undefined} customQuestions
 * @returns {{ questions: VolunteerCustomQuestion[], headers: string[] }}
 */
export function buildVolunteerQuestionCsvColumns(customQuestions) {
	const questions = sortCustomQuestions(customQuestions);
	const headers = questions.map((question) =>
		formatCsvCell(String(question.label ?? '').trim() || 'Question')
	);
	return { questions, headers };
}

/**
 * Builds escaped CSV answer cells aligned with `orderedQuestions`.
 *
 * @param {VolunteerResponseRecord[] | null | undefined} responses
 * @param {VolunteerCustomQuestion[]} orderedQuestions
 * @returns {string[]}
 */
export function buildVolunteerQuestionCsvCells(responses, orderedQuestions) {
	if (!Array.isArray(orderedQuestions) || orderedQuestions.length === 0) return [];
	/** @type {Map<string, VolunteerResponseRecord>} */
	const responseByQuestionId = new Map();
	for (const row of responses ?? []) {
		if (!row || typeof row !== 'object') continue;
		const qIdRaw = row.question_id ?? row.questionId ?? row.custom_question_id ?? null;
		if (qIdRaw === null || qIdRaw === undefined) continue;
		responseByQuestionId.set(String(qIdRaw), row);
	}

	return orderedQuestions.map((question) => {
		const row = responseByQuestionId.get(String(question.id));
		const formatted = row ? formatVolunteerResponseValue(row, question) : '';
		return formatCsvCell(formatted);
	});
}
