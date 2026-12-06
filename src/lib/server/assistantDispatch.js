import { json } from '@sveltejs/kit';
import {
	normalizeReportTopicLabel,
	rideDraftFingerprint,
	summarizeRideDraft,
	summarizeVolunteerDraft,
	volunteerDraftFingerprint
} from '#lib/ai/assistantHelpers.js';
import { normalizeAssistantHref } from '#lib/ai/assistantMessage.js';
import { resolveLearnSectionHref } from '#lib/learn/sectionTargets.js';
import { isStaticLearnCatalogFallbackId } from '#lib/server/learnCatalog.js';

export const MAX_ASSISTANT_ENVELOPE_BYTES = 128 * 1024;

const MODE_MAX_BYTES = Object.freeze({
	discover: 64 * 1024,
	'learn-library': 48 * 1024,
	'learn-article': 48 * 1024,
	'learn-write': 48 * 1024,
	'safety-report': 16 * 1024,
	'ride-write': 128 * 1024,
	'volunteer-write': 128 * 1024,
	'group-site-write': 128 * 1024
});

function cleanString(value, maxLength = 500) {
	if (typeof value !== 'string') return '';
	return value.trim().slice(0, maxLength);
}

function splitPathAndQuery(rawPathname) {
	const raw = typeof rawPathname === 'string' ? rawPathname.trim() : '';
	if (!raw) return { pathname: '/', search: '' };
	const hashIndex = raw.indexOf('#');
	const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
	const queryIndex = withoutHash.indexOf('?');
	if (queryIndex < 0) {
		return { pathname: withoutHash || '/', search: '' };
	}
	return {
		pathname: withoutHash.slice(0, queryIndex) || '/',
		search: withoutHash.slice(queryIndex)
	};
}

function safeDecodeSegment(segment) {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

function inferLearnArticleSlug(pathname) {
	const match = /^\/learn\/([^/]+)\/?$/i.exec(pathname);
	if (!match) return '';
	const slug = safeDecodeSegment(match[1]).trim();
	if (!slug) return '';
	const reserved = new Set(['new', 'category', 'safer-cycling-better-messages']);
	if (reserved.has(slug.toLowerCase())) return '';
	return slug.slice(0, 180);
}

function inferLearnCategorySlug(pathname) {
	const match = /^\/learn\/category\/([^/]+)\/?$/i.exec(pathname);
	if (!match) return '';
	const slug = safeDecodeSegment(match[1]).trim().toLowerCase();
	if (!slug || slug === 'all') return '';
	return slug.slice(0, 120);
}

function inferGroupSiteSlug(pathname) {
	const match = /^\/groups\/([^/]+)\/manage\/(?:site|presence)\/?$/i.exec(pathname);
	if (!match) return '';
	return safeDecodeSegment(match[1]).trim().slice(0, 140);
}

/**
 * @param {Record<string, any>} [payload]
 * @returns {{
 *   mode: string,
 *   pathname: string,
 *   categorySlug?: string,
 *   categoryName?: string,
 *   articleSlug?: string,
 *   articleId?: string,
 *   groupSlug?: string
 * }}
 */
function resolveAssistantDispatch(payload = {}) {
	const rawMode = cleanString(payload?.mode, 40).toLowerCase();
	const { pathname, search } = splitPathAndQuery(payload?.pathname);
	const viewingRevision =
		payload?.viewingRevision === true || /(?:^\?|&)revision=[^&]+/i.test(search);
	const explicitArticleSlug = cleanString(payload?.articleSlug, 180);
	const explicitArticleId = cleanString(payload?.articleId, 80);
	const explicitGroupSlug = cleanString(payload?.groupSlug, 140);
	const rawCategorySlug = cleanString(payload?.categorySlug, 120).toLowerCase();
	const explicitCategorySlug = rawCategorySlug && rawCategorySlug !== 'all' ? rawCategorySlug : '';
	const rawCategoryName = cleanString(payload?.categoryName, 120);
	const explicitCategoryName =
		rawCategoryName && rawCategoryName.toLowerCase() !== 'all' ? rawCategoryName : '';

	if (rawMode === 'discover') {
		return { mode: 'discover', pathname };
	}
	if (rawMode === 'learn-library') {
		const categorySlug = explicitCategorySlug || inferLearnCategorySlug(pathname);
		return {
			mode: 'learn-library',
			pathname,
			...(categorySlug ? { categorySlug } : {}),
			...(explicitCategoryName ? { categoryName: explicitCategoryName } : {})
		};
	}
	if (rawMode === 'learn-article') {
		if (viewingRevision && !explicitArticleId && !explicitArticleSlug) {
			return { mode: 'discover', pathname };
		}
		return {
			mode: 'learn-article',
			pathname,
			articleSlug: explicitArticleSlug || inferLearnArticleSlug(pathname),
			articleId: explicitArticleId
		};
	}
	if (rawMode === 'safety-report') {
		return { mode: 'safety-report', pathname };
	}
	if (rawMode === 'learn-write') {
		return {
			mode: 'learn-write',
			pathname,
			articleId: explicitArticleId
		};
	}
	if (rawMode === 'ride-write') {
		return { mode: 'ride-write', pathname };
	}
	if (rawMode === 'volunteer-write') {
		return { mode: 'volunteer-write', pathname };
	}
	if (rawMode === 'group-site-write') {
		return {
			mode: 'group-site-write',
			pathname,
			groupSlug: explicitGroupSlug || inferGroupSiteSlug(pathname)
		};
	}

	// Infer contextual mode from pathname when mode is omitted or 'auto'
	if (!rawMode || rawMode === 'auto') {
		if (/^\/learn\/safer-cycling-better-messages\/?$/i.test(pathname)) {
			return { mode: 'safety-report', pathname };
		}
		if (/^\/learn\/new\/?$/i.test(pathname) || /^\/learn\/[^/]+\/edit\/?$/i.test(pathname)) {
			return {
				mode: 'learn-write',
				pathname,
				articleId: explicitArticleId
			};
		}
		if (/^\/learn\/?$/i.test(pathname) || /^\/learn\/category\/[^/]+\/?$/i.test(pathname)) {
			const categorySlug = explicitCategorySlug || inferLearnCategorySlug(pathname);
			return {
				mode: 'learn-library',
				pathname,
				...(categorySlug ? { categorySlug } : {}),
				...(explicitCategoryName ? { categoryName: explicitCategoryName } : {})
			};
		}
		const articleSlug = explicitArticleSlug || inferLearnArticleSlug(pathname);
		if (articleSlug && !viewingRevision) {
			return {
				mode: 'learn-article',
				pathname,
				articleSlug,
				articleId: explicitArticleId
			};
		}
		if (/^\/ride\/new\/?$/i.test(pathname) || /^\/ride\/[^/]+\/manage\/?$/i.test(pathname)) {
			return { mode: 'ride-write', pathname };
		}
		if (
			/^\/volunteer\/new\/?$/i.test(pathname) ||
			/^\/volunteer\/[^/]+\/edit\/?$/i.test(pathname)
		) {
			return { mode: 'volunteer-write', pathname };
		}
		const groupSlug = explicitGroupSlug || inferGroupSiteSlug(pathname);
		if (groupSlug && /^\/groups\/[^/]+\/manage\/(?:site|presence)\/?$/i.test(pathname)) {
			return {
				mode: 'group-site-write',
				pathname,
				groupSlug
			};
		}
	}

	return { mode: 'discover', pathname };
}

function sanitizeDispatchMessages(
	rawMessages,
	{ maxMessages = 20, maxChars = 4000, mode = '' } = {}
) {
	if (!Array.isArray(rawMessages)) return [];
	const targetMode = cleanString(mode, 40).toLowerCase();
	const normalized = rawMessages
		.filter((entry) => {
			if (!entry || typeof entry !== 'object' || entry.synthetic === true) return false;
			if (targetMode) {
				const entryMode = cleanString(entry.mode, 40).toLowerCase();
				if (entryMode && entryMode !== targetMode) return false;
			}
			return true;
		})
		.map((entry) => {
			const role = entry.role === 'assistant' ? 'assistant' : entry.role === 'user' ? 'user' : null;
			const content = typeof entry.content === 'string' ? entry.content.trim() : '';
			if (!role || !content) return null;
			return { role, content: content.slice(0, maxChars) };
		})
		.filter(
			/**
			 * @param {{ role: string, content: string } | null} entry
			 * @returns {entry is { role: string, content: string }}
			 */
			(entry) => Boolean(entry)
		);

	// Drop any leading synthetic greeting before the first user turn
	const firstUserIndex = normalized.findIndex((entry) => entry.role === 'user');
	const trimmed = firstUserIndex < 0 ? [] : normalized.slice(firstUserIndex);
	return trimmed.slice(-maxMessages);
}

function extractLatestUserTurn(messages) {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === 'user' && messages[index]?.content) {
			return messages[index].content;
		}
	}
	return '';
}

function buildSafetyReportDispatchBody(messages, rawTopic = '') {
	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i]?.role === 'user') {
			lastUserIdx = i;
			break;
		}
	}
	const rawQuestion = lastUserIdx >= 0 ? messages[lastUserIdx].content.trim().slice(0, 1200) : '';
	const topicLabel = normalizeReportTopicLabel(rawTopic);
	const topicSuffix = topicLabel ? `\nReport topic: ${topicLabel}` : '';
	const question =
		rawQuestion && topicSuffix && rawQuestion.length + topicSuffix.length <= 1200
			? `${rawQuestion}${topicSuffix}`
			: rawQuestion;

	const prior = lastUserIdx > 0 ? messages.slice(0, lastUserIdx) : [];
	const recent = prior.slice(-6);
	let remaining = 6000;
	const history = recent
		.slice()
		.reverse()
		.map((turn) => {
			const content = turn.content.slice(0, Math.min(2000, remaining));
			remaining -= content.length;
			return { role: turn.role, content };
		})
		.reverse()
		.filter((turn) => turn.content.length > 0);

	return { question, history };
}

/**
 * @param {any} event
 * @param {string} targetPath
 * @param {any} bodyPayload
 * @param {Record<string, any> | null} [extraParams]
 */
function createDelegatedEvent(event, targetPath, bodyPayload, extraParams = null) {
	const headers = new Headers(event.request?.headers || {});
	headers.set('content-type', 'application/json');
	headers.delete('content-length');

	const baseOrigin = event.url?.origin || 'http://localhost';
	const targetUrl = new URL(targetPath, baseOrigin);
	const subRequest = new Request(targetUrl.toString(), {
		method: 'POST',
		headers,
		body: JSON.stringify(bodyPayload)
	});

	return {
		...event,
		url: targetUrl,
		params: extraParams ? { ...(event.params || {}), ...extraParams } : event.params || {},
		request: subRequest
	};
}

/**
 * @param {Response | null | undefined} response
 * @returns {Record<string, string>}
 */
function copySafeHeaders(response) {
	/** @type {Record<string, string>} */
	const headers = {};
	for (const key of ['cache-control', 'retry-after']) {
		const val = response?.headers?.get?.(key);
		if (val) headers[key] = val;
	}
	return headers;
}

/**
 * @param {Response | null | undefined} response
 */
function buildUpstreamErrorInit(response) {
	const rawStatus = typeof response?.status === 'number' ? response.status : 503;
	const status = rawStatus === 502 ? 503 : rawStatus;
	return {
		status,
		headers: {
			'cache-control': 'no-store',
			...copySafeHeaders(response)
		}
	};
}

export async function dispatchContextualAssistantRequest({
	event,
	payload,
	byteLength = 0,
	handlers
}) {
	const target = resolveAssistantDispatch(payload);
	const maxBytes = MODE_MAX_BYTES[target.mode] ?? MODE_MAX_BYTES.discover;
	if (byteLength > maxBytes) {
		return json({ error: 'Request body is too large.' }, { status: 413 });
	}

	if (target.mode === 'discover') {
		return null;
	}

	const messages = sanitizeDispatchMessages(payload?.messages, {
		maxMessages: 20,
		maxChars: target.mode === 'discover' ? 1500 : 2500,
		mode: target.mode
	});
	const latestUserMessage =
		extractLatestUserTurn(messages) || cleanString(payload?.prompt || payload?.question, 1200);

	if (target.mode === 'learn-library') {
		if (!latestUserMessage) {
			return json({ error: 'Describe what you are looking for.' }, { status: 400 });
		}
		const subEvent = createDelegatedEvent(event, '/api/learn/ai', {
			action: 'navigate',
			question: latestUserMessage.slice(0, 700),
			...(target.categorySlug ? { categorySlug: target.categorySlug } : {}),
			...(target.categoryName ? { categoryName: target.categoryName } : {})
		});
		const response = await handlers.learnAi(subEvent);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			return json(
				{ error: data.error || 'The library guide is unavailable right now.', mode: target.mode },
				buildUpstreamErrorInit(response)
			);
		}
		const recommendations = Array.isArray(data.articles)
			? data.articles
					.filter((article) => article?.slug && article?.title)
					.map((article) => {
						const rawId = article.id ? String(article.id) : '';
						const persistedArticleId =
							rawId && !isStaticLearnCatalogFallbackId(rawId) ? rawId : null;
						const rawCategoryLabel = article.category_name
							? String(article.category_name)
							: 'Learn field guide';
						const categoryLabel =
							article.cross_category_supplement === true
								? `Related from ${rawCategoryLabel}`
								: rawCategoryLabel;
						const matchedHeading =
							typeof article.matched_heading === 'string' ? article.matched_heading.trim() : '';
						const subtitle =
							matchedHeading && matchedHeading.toLowerCase() !== 'overview'
								? `${categoryLabel} · ${matchedHeading}`
								: categoryLabel;
						const matchedSnippet =
							typeof article.matched_snippet === 'string' ? article.matched_snippet.trim() : '';
						const summary = article.summary ? String(article.summary) : null;
						const fallbackUrl = `/learn/${encodeURIComponent(String(article.slug))}`;
						const candidateHref =
							typeof article.matched_href === 'string' && article.matched_href.trim()
								? article.matched_href.trim()
								: resolveLearnSectionHref(article, matchedHeading);
						const resolvedUrl = normalizeAssistantHref(candidateHref) || fallbackUrl;
						return {
							id: persistedArticleId || String(article.slug),
							articleId: persistedArticleId,
							type: 'article',
							title: String(article.title),
							subtitle,
							summary,
							reason: matchedSnippet || summary || 'Relevant article in the Learn library.',
							url: resolvedUrl
						};
					})
			: [];
		return json(
			{
				mode: 'learn-library',
				reply: String(data.answer || 'Here are relevant articles from the Learn library.'),
				recommendations,
				navigationTarget: null,
				followUpQuestion: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	if (target.mode === 'learn-article') {
		if (!latestUserMessage) {
			return json({ error: 'Add a question first.' }, { status: 400 });
		}
		if (!target.articleSlug && !target.articleId) {
			return json({ error: 'Choose an article to ask about.' }, { status: 400 });
		}
		const subEvent = createDelegatedEvent(event, '/api/learn/ai', {
			action: 'ask',
			question: latestUserMessage.slice(0, 700),
			...(target.articleId ? { articleId: target.articleId } : {}),
			...(target.articleSlug ? { articleSlug: target.articleSlug } : {})
		});
		const response = await handlers.learnAi(subEvent);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			return json(
				{
					error: data.error || 'The article assistant is unavailable right now.',
					mode: target.mode
				},
				buildUpstreamErrorInit(response)
			);
		}
		return json(
			{
				mode: 'learn-article',
				reply: String(data.answer || '').trim(),
				article: data.article || null,
				recommendations: [],
				navigationTarget: null,
				followUpQuestion: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	if (target.mode === 'safety-report') {
		const reportBody = buildSafetyReportDispatchBody(messages, payload?.topic);
		const subEvent = createDelegatedEvent(
			event,
			'/api/learn/safety-report/ask',
			reportBody.question ? reportBody : { question: latestUserMessage, history: [] }
		);
		const response = await handlers.safetyReportAsk(subEvent);
		const data = await response.json().catch(() => ({}));
		const relatedSections = Array.isArray(data.sections) ? data.sections : [];
		if (!response.ok) {
			return json(
				{
					error: data.error || 'The report assistant could not answer right now.',
					mode: 'safety-report',
					reportEvidence: {
						nextSteps: [],
						sections: relatedSections,
						sources: []
					}
				},
				buildUpstreamErrorInit(response)
			);
		}
		return json(
			{
				mode: 'safety-report',
				reply: String(data.answer || '').trim(),
				reportEvidence: {
					nextSteps: Array.isArray(data.nextSteps) ? data.nextSteps : [],
					sections: relatedSections,
					sources: Array.isArray(data.sources) ? data.sources : []
				},
				recommendations: [],
				navigationTarget: null,
				followUpQuestion: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	if (target.mode === 'learn-write') {
		const editorContext =
			payload?.editorContext && typeof payload.editorContext === 'object'
				? payload.editorContext
				: {};
		const rawAction = cleanString(payload?.learnAction, 24).toLowerCase();
		let action =
			rawAction === 'takeaways' || rawAction === 'ask' || rawAction === 'write' ? rawAction : '';
		if (!action) {
			if (
				/\b(?:preview|generate|find|create)\s+(?:key\s+)?takeaways?\b|^takeaways\b/i.test(
					latestUserMessage
				)
			) {
				action = 'takeaways';
			} else {
				action = 'write';
			}
		}

		const articleId = target.articleId || cleanString(editorContext.articleId, 80);
		const content =
			typeof editorContext.bodyMarkdown === 'string' ? editorContext.bodyMarkdown : '';
		const title = cleanString(editorContext.title, 300);
		const summary = cleanString(editorContext.summary, 500);

		const learnBody = {
			action,
			...(articleId ? { articleId } : {}),
			...(action === 'ask' ? { question: latestUserMessage.slice(0, 700) } : {}),
			...(action === 'write' ? { prompt: latestUserMessage.slice(0, 1200), content, title } : {}),
			...(action === 'takeaways' ? { content, title, summary } : {})
		};

		const subEvent = createDelegatedEvent(event, '/api/learn/ai', learnBody);
		const response = await handlers.learnAi(subEvent);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			return json(
				{
					error: data.error || 'The writing assistant could not complete that request.',
					mode: 'learn-write'
				},
				buildUpstreamErrorInit(response)
			);
		}

		if (action === 'ask') {
			return json(
				{
					mode: 'learn-write',
					reply: String(data.answer || '').trim(),
					recommendations: [],
					navigationTarget: null,
					followUpQuestion: null
				},
				{ status: 200, headers: copySafeHeaders(response) }
			);
		}

		if (action === 'takeaways') {
			const takeaways = Array.isArray(data.takeaways)
				? data.takeaways.map((item) => String(item || '').trim()).filter(Boolean)
				: [];
			const takeawaySummary = String(data.summary || '').trim();
			return json(
				{
					mode: 'learn-write',
					reply:
						'Here is a preview of the key takeaways and reader summary for your current draft. Saving the article refreshes published takeaways, or you can apply the summary below.',
					proposal: {
						kind: 'learn-takeaways',
						takeaways,
						summary: takeawaySummary,
						baseSummary:
							typeof editorContext.baseSummary === 'string' ? editorContext.baseSummary : summary
					},
					recommendations: [],
					navigationTarget: null,
					followUpQuestion: null
				},
				{ status: 200, headers: copySafeHeaders(response) }
			);
		}

		const draftText = String(data.draft ?? data.suggestion ?? '').trim();
		return json(
			{
				mode: 'learn-write',
				reply:
					'I prepared a draft suggestion from your current article. Review the preview below before applying it—you can undo after applying.',
				proposal: {
					kind: 'learn-draft',
					draft: draftText,
					baseMarkdown:
						typeof editorContext.baseMarkdown === 'string' ? editorContext.baseMarkdown : content
				},
				recommendations: [],
				navigationTarget: null,
				followUpQuestion: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	if (target.mode === 'ride-write') {
		if (!messages.length) {
			return json({ error: 'messages array required' }, { status: 400 });
		}
		const editorContext =
			payload?.editorContext && typeof payload.editorContext === 'object'
				? payload.editorContext
				: {};
		const ridePayload =
			editorContext.payload && typeof editorContext.payload === 'object'
				? editorContext.payload
				: editorContext;
		const baseFingerprint =
			typeof editorContext.fingerprint === 'string' && editorContext.fingerprint
				? editorContext.fingerprint
				: rideDraftFingerprint(ridePayload);

		const subEvent = createDelegatedEvent(event, '/api/ai/ride-writer', {
			messages,
			context: ridePayload
		});
		const response = await handlers.rideWriter(subEvent);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			return json(
				{
					error: data.error || 'Unable to generate ride draft right now.',
					mode: 'ride-write'
				},
				buildUpstreamErrorInit(response)
			);
		}
		const followUpQuestions = Array.isArray(data.follow_up_questions)
			? data.follow_up_questions.filter((q) => typeof q === 'string' && q.trim())
			: [];
		return json(
			{
				mode: 'ride-write',
				reply: String(
					data.reply || 'Review the proposed ride updates below and apply when ready.'
				).trim(),
				followUpQuestions,
				followUpQuestion: followUpQuestions.length
					? followUpQuestions.map((q) => `• ${q}`).join('\n')
					: null,
				proposal: data.draft
					? {
							kind: 'ride-draft',
							draft: data.draft,
							summary: summarizeRideDraft(ridePayload, data.draft),
							baseFingerprint
						}
					: null,
				recommendations: [],
				navigationTarget: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	if (target.mode === 'volunteer-write') {
		if (!messages.length) {
			return json({ error: 'messages array required' }, { status: 400 });
		}
		const editorContext =
			payload?.editorContext && typeof payload.editorContext === 'object'
				? payload.editorContext
				: {};
		const contextSnapshot =
			editorContext.context && typeof editorContext.context === 'object'
				? editorContext.context
				: editorContext;
		const baseFingerprint =
			typeof editorContext.fingerprint === 'string' && editorContext.fingerprint
				? editorContext.fingerprint
				: volunteerDraftFingerprint(contextSnapshot);

		const subEvent = createDelegatedEvent(event, '/api/ai/volunteer-event-writer', {
			messages,
			context: contextSnapshot,
			event_type_options: Array.isArray(editorContext.eventTypeOptions)
				? editorContext.eventTypeOptions
				: Array.isArray(contextSnapshot.event_type_options)
					? contextSnapshot.event_type_options
					: [],
			opportunity_type_options: Array.isArray(editorContext.opportunityTypeOptions)
				? editorContext.opportunityTypeOptions
				: Array.isArray(contextSnapshot.opportunity_type_options)
					? contextSnapshot.opportunity_type_options
					: [],
			email_merge_tags: Array.isArray(editorContext.emailMergeTags)
				? editorContext.emailMergeTags
				: Array.isArray(contextSnapshot.email_merge_tags)
					? contextSnapshot.email_merge_tags
					: [],
			goal:
				typeof editorContext.goal === 'string' && editorContext.goal
					? editorContext.goal
					: 'Help the host configure a volunteer event with metadata, opportunities, shifts, custom questions, and communications'
		});
		const response = await handlers.volunteerEventWriter(subEvent);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			return json(
				{
					error: data.error || 'Unable to generate an event draft right now.',
					mode: 'volunteer-write'
				},
				buildUpstreamErrorInit(response)
			);
		}
		const followUpQuestions = Array.isArray(data.follow_up_questions)
			? data.follow_up_questions.filter((q) => typeof q === 'string' && q.trim())
			: [];
		return json(
			{
				mode: 'volunteer-write',
				reply: String(
					data.reply || 'Review the proposed volunteer event updates below and apply when ready.'
				).trim(),
				followUpQuestions,
				followUpQuestion: followUpQuestions.length
					? followUpQuestions.map((q) => `• ${q}`).join('\n')
					: null,
				proposal: data.draft
					? {
							kind: 'volunteer-draft',
							draft: data.draft,
							summary: summarizeVolunteerDraft(contextSnapshot, data.draft),
							baseFingerprint
						}
					: null,
				recommendations: [],
				navigationTarget: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	if (target.mode === 'group-site-write') {
		if (!target.groupSlug) {
			return json({ error: 'Group slug is required.' }, { status: 400 });
		}
		const editorContext =
			payload?.editorContext && typeof payload.editorContext === 'object'
				? payload.editorContext
				: {};
		const currentConfig =
			editorContext.currentConfig && typeof editorContext.currentConfig === 'object'
				? editorContext.currentConfig
				: payload?.currentConfig && typeof payload.currentConfig === 'object'
					? payload.currentConfig
					: {};
		const baseFingerprint =
			typeof editorContext.baseFingerprint === 'string' ? editorContext.baseFingerprint : '';

		const subEvent = createDelegatedEvent(
			event,
			`/api/groups/${encodeURIComponent(target.groupSlug)}/site/ai-draft-chat`,
			{
				messages,
				currentConfig
			},
			{ slug: target.groupSlug }
		);
		const response = await handlers.groupSiteDraftChat(subEvent);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			return json(
				{
					error: data.error || 'The design assistant is unavailable right now.',
					mode: 'group-site-write'
				},
				buildUpstreamErrorInit(response)
			);
		}
		return json(
			{
				mode: 'group-site-write',
				reply: String(data.reply || 'Tell me what you would like to refine next.').trim(),
				proposal:
					data.generated && data.config
						? {
								kind: 'group-site-draft',
								config: data.config,
								source: String(data.source || 'ai'),
								generationPrompt: String(data.generationPrompt || ''),
								summary: Array.isArray(data.summary) ? data.summary.filter(Boolean) : [],
								baseFingerprint
							}
						: null,
				recommendations: [],
				navigationTarget: null,
				followUpQuestion: null
			},
			{ status: 200, headers: copySafeHeaders(response) }
		);
	}

	return null;
}
