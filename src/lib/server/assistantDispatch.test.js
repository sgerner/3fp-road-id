import test from 'node:test';
import assert from 'node:assert/strict';
import { json } from '@sveltejs/kit';
import { dispatchContextualAssistantRequest } from './assistantDispatch.js';
import {
	buildAssistantBaseStorageKey,
	buildAssistantLocationStorageKey,
	buildAssistantStorageKey,
	buildModeRequestBody,
	buildSafetyReportPrompts,
	getContextualModeDefaults,
	matchSafetyReportTemplates,
	mergeInFlightTurnForKey,
	normalizeAssistantActorKey,
	resolveInFlightLocationHint,
	resolveInFlightTurnCompletion,
	rideDraftFingerprint,
	summarizeRideDraft,
	summarizeVolunteerDraft,
	verifyAppliedFingerprint,
	verifyBaseFingerprint,
	volunteerDraftFingerprint
} from '#lib/ai/assistantHelpers.js';
import fs from 'node:fs';
import path from 'node:path';

function createMockEvent({
	pathname = '/api/ai/assistant',
	origin = 'https://3fp.org',
	headers = {}
} = {}) {
	const reqHeaders = new Headers({
		'content-type': 'application/json',
		origin,
		...headers
	});
	const url = new URL(pathname, 'https://3fp.org');
	return {
		url,
		params: {},
		cookies: {},
		locals: {},
		getClientAddress: () => '203.0.113.10',
		request: new Request(url.toString(), {
			method: 'POST',
			headers: reqHeaders,
			body: '{}'
		})
	};
}

/**
 * @param {Record<string, any>} payload
 */
async function inspectContextualDispatch(payload) {
	/** @type {any} */
	let delegated = null;
	const handlers = {
		learnAi: async (subEvent) => {
			delegated = {
				handler: 'learnAi',
				body: await subEvent.request.json(),
				params: subEvent.params
			};
			return json({ answer: 'ok', articles: [], draft: 'ok' });
		},
		safetyReportAsk: async (subEvent) => {
			delegated = {
				handler: 'safetyReportAsk',
				body: await subEvent.request.json(),
				params: subEvent.params
			};
			return json({ answer: 'ok', nextSteps: [], sections: [], sources: [] });
		},
		rideWriter: async (subEvent) => {
			delegated = {
				handler: 'rideWriter',
				body: await subEvent.request.json(),
				params: subEvent.params
			};
			return json({ reply: 'ok' });
		},
		volunteerEventWriter: async (subEvent) => {
			delegated = {
				handler: 'volunteerEventWriter',
				body: await subEvent.request.json(),
				params: subEvent.params
			};
			return json({ reply: 'ok' });
		},
		groupSiteDraftChat: async (subEvent) => {
			delegated = {
				handler: 'groupSiteDraftChat',
				body: await subEvent.request.json(),
				params: subEvent.params
			};
			return json({ reply: 'ok', generated: false });
		}
	};

	const response = await dispatchContextualAssistantRequest({
		event: createMockEvent(),
		payload: {
			messages: [{ role: 'user', content: 'Help with this page' }],
			...payload
		},
		byteLength: 200,
		handlers
	});
	if (!response) {
		return { mode: 'discover', delegated: null };
	}
	const data = await response.json();
	return { mode: data.mode, delegated };
}

test('dispatchContextualAssistantRequest infers contextual modes from pathname and respects explicit discover override', async () => {
	assert.equal((await inspectContextualDispatch({ pathname: '/learn' })).mode, 'learn-library');
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/learn/category/commuting' })).mode,
		'learn-library'
	);
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/learn/safer-cycling-better-messages' })).mode,
		'safety-report'
	);

	const articleTarget = await inspectContextualDispatch({ pathname: '/learn/safe-passing-basics' });
	assert.equal(articleTarget.mode, 'learn-article');
	assert.equal(articleTarget.delegated?.body?.articleSlug, 'safe-passing-basics');

	const lawsDirectoryTarget = await inspectContextualDispatch({
		pathname: '/learn/safe-passing-laws'
	});
	assert.equal(lawsDirectoryTarget.mode, 'learn-article');
	assert.equal(lawsDirectoryTarget.delegated?.body?.action, 'ask');
	assert.equal(lawsDirectoryTarget.delegated?.body?.articleSlug, 'safe-passing-laws');

	const lawsStateTarget = await inspectContextualDispatch({
		pathname: '/learn/safe-passing-laws?state=UT#utah'
	});
	assert.equal(lawsStateTarget.mode, 'learn-article');
	assert.equal(lawsStateTarget.delegated?.body?.articleSlug, 'safe-passing-laws');

	assert.equal(
		(await inspectContextualDispatch({ pathname: '/learn/safe-passing-laws?revision=rev-1' })).mode,
		'discover'
	);

	// Viewing an older article revision omits current-article mode
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/learn/safe-passing-basics?revision=rev-2' }))
			.mode,
		'discover'
	);
	assert.equal(
		(
			await inspectContextualDispatch({
				pathname: '/learn/safe-passing-basics',
				viewingRevision: true
			})
		).mode,
		'discover'
	);

	assert.equal((await inspectContextualDispatch({ pathname: '/learn/new' })).mode, 'learn-write');
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/learn/safe-passing-basics/edit' })).mode,
		'learn-write'
	);
	assert.equal((await inspectContextualDispatch({ pathname: '/ride/new' })).mode, 'ride-write');
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/ride/morning-coffee-roll/manage' })).mode,
		'ride-write'
	);
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/volunteer/new' })).mode,
		'volunteer-write'
	);
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/volunteer/spring-repair-clinic/edit' })).mode,
		'volunteer-write'
	);
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/volunteer/hosted' })).mode,
		'discover'
	);
	assert.equal(
		(await inspectContextualDispatch({ pathname: '/volunteer/spring-repair-clinic/manage' })).mode,
		'discover'
	);

	const groupTarget = await inspectContextualDispatch({
		pathname: '/groups/desert-spoke/manage/site?view=builder'
	});
	assert.equal(groupTarget.mode, 'group-site-write');
	assert.equal(groupTarget.delegated?.params?.slug, 'desert-spoke');

	const presenceTarget = await inspectContextualDispatch({
		pathname: '/groups/desert-spoke/manage/presence?view=quick'
	});
	assert.equal(presenceTarget.mode, 'group-site-write');
	assert.equal(presenceTarget.delegated?.params?.slug, 'desert-spoke');

	// Explicit discover override always switches to general discovery even on contextual routes
	assert.equal(
		(
			await inspectContextualDispatch({
				mode: 'discover',
				pathname: '/learn/safer-cycling-better-messages'
			})
		).mode,
		'discover'
	);
	assert.equal(
		(
			await inspectContextualDispatch({
				mode: 'discover',
				pathname: '/volunteer/new'
			})
		).mode,
		'discover'
	);
	assert.equal((await inspectContextualDispatch({ pathname: '/volunteer' })).mode, 'discover');
});

test('dispatchContextualAssistantRequest enforces exact per-mode byte limits', async () => {
	const handlers = {
		safetyReportAsk: async () => json({ answer: 'ok', nextSteps: [], sections: [], sources: [] }),
		learnAi: async () => json({ answer: 'ok', articles: [] }),
		volunteerEventWriter: async () => json({ reply: 'ok' })
	};
	const event = createMockEvent();

	const exactSafetyReport = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'safety-report',
				messages: [{ role: 'user', content: 'What works?' }]
			},
			byteLength: 16 * 1024,
			handlers
		})
	);
	assert.equal(exactSafetyReport.status, 200);

	const overSafetyReport = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'safety-report',
				messages: [{ role: 'user', content: 'What works?' }]
			},
			byteLength: 16 * 1024 + 1,
			handlers
		})
	);
	assert.equal(overSafetyReport.status, 413);

	const exactLearn = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'learn-library',
				messages: [{ role: 'user', content: 'Commuting' }]
			},
			byteLength: 48 * 1024,
			handlers
		})
	);
	assert.equal(exactLearn.status, 200);

	const overLearn = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'learn-library',
				messages: [{ role: 'user', content: 'Commuting' }]
			},
			byteLength: 48 * 1024 + 1,
			handlers
		})
	);
	assert.equal(overLearn.status, 413);

	const overDiscover = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'discover',
				messages: [{ role: 'user', content: 'Find rides' }]
			},
			byteLength: 64 * 1024 + 1,
			handlers
		})
	);
	assert.equal(overDiscover.status, 413);

	const exactVolunteerWrite = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'volunteer-write',
				messages: [{ role: 'user', content: 'Plan bike repair clinic' }]
			},
			byteLength: 128 * 1024,
			handlers
		})
	);
	assert.equal(exactVolunteerWrite.status, 200);

	const overVolunteerWrite = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event,
			payload: {
				mode: 'volunteer-write',
				messages: [{ role: 'user', content: 'Plan bike repair clinic' }]
			},
			byteLength: 128 * 1024 + 1,
			handlers
		})
	);
	assert.equal(overVolunteerWrite.status, 413);

	// Discover within 64KB returns null so /api/ai/assistant runs the discovery pipeline
	const validDiscover = await dispatchContextualAssistantRequest({
		event,
		payload: {
			mode: 'discover',
			messages: [{ role: 'user', content: 'Find rides' }]
		},
		byteLength: 64 * 1024,
		handlers
	});
	assert.equal(validDiscover, null);
});

test('dispatchContextualAssistantRequest strips synthetic greetings and bounds safety-report history', async () => {
	/** @type {any} */
	let reportBody = null;
	await dispatchContextualAssistantRequest({
		event: createMockEvent(),
		payload: {
			mode: 'safety-report',
			topic: '4. Passing Encounters: Lateral Space',
			messages: [
				{ id: 'welcome', role: 'assistant', synthetic: true, content: 'Welcome question?' },
				{ role: 'assistant', content: 'Leading orphan greeting?' },
				{ role: 'user', content: 'What does the evidence say about passing?' },
				{ role: 'assistant', content: 'Clear passing distances reduce close passes.' },
				{ role: 'user', content: 'Which studies support that?' }
			]
		},
		byteLength: 400,
		handlers: {
			safetyReportAsk: async (subEvent) => {
				reportBody = await subEvent.request.json();
				return json({ answer: 'ok', nextSteps: [], sections: [], sources: [] });
			}
		}
	});

	assert.equal(
		reportBody.question,
		'Which studies support that?\nReport topic: Passing Encounters'
	);
	assert.equal(reportBody.history.length, 2);
	assert.equal(reportBody.history[0].role, 'user');
});

test('dispatchContextualAssistantRequest delegates learn-library, learn-article, and safety-report preserving status and evidence', async () => {
	/** @type {any} */
	let capturedLearnBody = null;
	const handlers = {
		learnAi: async (subEvent) => {
			capturedLearnBody = await subEvent.request.json();
			if (capturedLearnBody.action === 'navigate') {
				return json({
					answer: 'Start with our commuting basics guide.',
					articles: [
						{
							id: 'art-1',
							slug: 'commuting-101',
							title: 'Commuting 101',
							summary: 'Everyday route and visibility tips.',
							category_name: 'Commuting'
						}
					]
				});
			}
			return json({
				answer: 'Signal early and take the lane when narrow.',
				article: { slug: 'commuting-101', title: 'Commuting 101' }
			});
		},
		safetyReportAsk: async (subEvent) => {
			const origin = subEvent.request.headers.get('origin');
			if (origin && origin !== subEvent.url.origin) {
				return json({ error: 'Invalid request origin.', sections: [] }, { status: 403 });
			}
			const body = await subEvent.request.json();
			if (body.question.includes('unavailable')) {
				return json(
					{
						error: 'The report assistant is unavailable right now.',
						sections: [{ id: 'chapter-4', title: '4. Passing Encounters' }]
					},
					{ status: 503 }
				);
			}
			return json({
				answer: 'Specific passing behaviors outperform vague slogans.',
				nextSteps: ['Test with local drivers'],
				sections: [{ id: 'chapter-4', title: '4. Passing Encounters' }],
				sources: [
					{ record: 'R42', title: 'Lateral passing distance study', url: 'https://example.org/r42' }
				]
			});
		}
	};

	const navRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				pathname: '/learn',
				messages: [{ role: 'user', content: 'How do I start commuting?' }]
			},
			byteLength: 200,
			handlers
		})
	);
	assert.equal(navRes.status, 200);
	const navData = await navRes.json();
	assert.equal(navData.mode, 'learn-library');
	assert.equal(navData.recommendations.length, 1);
	assert.equal(navData.recommendations[0].url, '/learn/commuting-101');

	const articleRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				pathname: '/learn/commuting-101',
				messages: [{ role: 'user', content: 'Explain this simply' }]
			},
			byteLength: 200,
			handlers
		})
	);
	const articleData = await articleRes.json();
	assert.equal(articleData.mode, 'learn-article');
	assert.equal(capturedLearnBody.articleSlug, 'commuting-101');
	assert.match(articleData.reply, /Signal early/);

	// Bad Origin on safety report preserves 403
	const badOriginRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent({ origin: 'https://evil.example' }),
			payload: {
				mode: 'safety-report',
				messages: [{ role: 'user', content: 'Passing?' }]
			},
			byteLength: 200,
			handlers
		})
	);
	assert.equal(badOriginRes.status, 403);

	// 503 AI_UNAVAILABLE preserves related report sections for citation navigation
	const unavailableRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				mode: 'safety-report',
				messages: [{ role: 'user', content: 'Simulate unavailable service' }]
			},
			byteLength: 200,
			handlers
		})
	);
	assert.equal(unavailableRes.status, 503);
	const unavailableData = await unavailableRes.json();
	assert.equal(unavailableData.reportEvidence.sections[0].id, 'chapter-4');

	// 200 safety report includes sections and sources
	const reportRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				mode: 'safety-report',
				topic: '4. Passing Encounters',
				messages: [{ role: 'user', content: 'What works for passing?' }]
			},
			byteLength: 200,
			handlers
		})
	);
	assert.equal(reportRes.status, 200);
	const reportData = await reportRes.json();
	assert.equal(reportData.reportEvidence.sections[0].id, 'chapter-4');
	assert.equal(reportData.reportEvidence.sources[0].record, 'R42');
});

test('dispatchContextualAssistantRequest delegates authoring modes and preserves auth/rate-limit errors', async () => {
	const handlers = {
		learnAi: async (subEvent) => {
			const body = await subEvent.request.json();
			if (!subEvent.request.headers.get('x-auth')) {
				return json({ error: 'Authentication required.' }, { status: 401 });
			}
			if (body.action === 'takeaways') {
				return json({
					summary: 'Quick pre-ride checklist for new commuters.',
					takeaways: ['Check tire pressure', 'Pack front and rear lights']
				});
			}
			return json({ draft: '# Updated Guide\n\nClear steps for new riders.' });
		},
		rideWriter: async () =>
			json({
				reply: 'Prepared your Saturday coffee ride draft.',
				follow_up_questions: ['Should riders bring lights?'],
				draft: {
					metadata: {
						title: 'Saturday Coffee Spin',
						start_location_name: 'Civic Plaza'
					},
					ride: {
						estimated_distance_miles: 16,
						is_no_drop: true
					}
				}
			}),
		volunteerEventWriter: async (subEvent) => {
			const body = await subEvent.request.json();
			return json({
				reply: 'Prepared a pop-up repair clinic draft with roles and intake questions.',
				follow_up_questions: ['Do volunteers need their own tools?'],
				draft: {
					metadata: {
						title: 'Pop-Up Bike Repair Clinic',
						event_type_slug: body.event_type_options?.[0]?.value || 'repair',
						location_name: 'Central Park Pavilion'
					},
					opportunities: [
						{
							title: 'Lead Mechanic',
							opportunity_type: 'repair',
							shifts: [{ starts_at: '2026-06-06T09:00', ends_at: '2026-06-06T12:00', capacity: 4 }]
						}
					],
					custom_questions: [
						{
							label: 'T-shirt size',
							field_type: 'select',
							is_required: false,
							options: ['S', 'M', 'L']
						}
					]
				}
			});
		},
		groupSiteDraftChat: async (subEvent) => {
			const body = await subEvent.request.json();
			return json({
				reply: `Prepared a warm homepage update for ${subEvent.params.slug}.`,
				generated: true,
				source: 'ai',
				config: { ...body.currentConfig, site_title: 'Desert Spoke Collective' },
				generationPrompt: 'Warm welcoming community feel',
				summary: ['Site title: Desert Spoke Collective']
			});
		}
	};

	// Unauthenticated learn-write returns 401
	const unauthWrite = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				mode: 'learn-write',
				messages: [{ role: 'user', content: 'Polish my draft' }],
				editorContext: { title: 'Draft', bodyMarkdown: 'Initial text' }
			},
			byteLength: 300,
			handlers
		})
	);
	assert.equal(unauthWrite.status, 401);

	// Authenticated learn-write returns preview proposal with baseMarkdown
	const authedWrite = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent({ headers: { 'x-auth': 'user-1' } }),
			payload: {
				mode: 'learn-write',
				messages: [{ role: 'user', content: 'Polish my draft' }],
				editorContext: {
					title: 'Draft',
					bodyMarkdown: 'Initial text',
					baseMarkdown: 'Initial text'
				}
			},
			byteLength: 300,
			handlers
		})
	);
	const writeData = await authedWrite.json();
	assert.equal(writeData.proposal.kind, 'learn-draft');
	assert.equal(writeData.proposal.baseMarkdown, 'Initial text');
	assert.match(writeData.proposal.draft, /Updated Guide/);

	// Takeaways preview
	const takeawaysRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent({ headers: { 'x-auth': 'user-1' } }),
			payload: {
				mode: 'learn-write',
				learnAction: 'takeaways',
				messages: [{ role: 'user', content: 'Preview takeaways' }],
				editorContext: { title: 'Draft', bodyMarkdown: 'Body', summary: 'Old summary' }
			},
			byteLength: 300,
			handlers
		})
	);
	const takeawaysData = await takeawaysRes.json();
	assert.equal(takeawaysData.proposal.kind, 'learn-takeaways');
	assert.equal(takeawaysData.proposal.baseSummary, 'Old summary');
	assert.equal(takeawaysData.proposal.takeaways.length, 2);

	// Ride writer returns preview proposal with baseFingerprint and diff summary
	const initialRide = { title: '', estimatedDistanceMiles: '' };
	const baseFp = rideDraftFingerprint(initialRide);
	const rideRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				pathname: '/ride/new',
				messages: [{ role: 'user', content: 'Saturday coffee ride, 16 miles' }],
				editorContext: { payload: initialRide, fingerprint: baseFp }
			},
			byteLength: 400,
			handlers
		})
	);
	const rideData = await rideRes.json();
	assert.equal(rideData.mode, 'ride-write');
	assert.equal(rideData.proposal.kind, 'ride-draft');
	assert.equal(rideData.proposal.baseFingerprint, baseFp);
	assert.ok(rideData.proposal.summary.some((line) => line.includes('Saturday Coffee Spin')));

	// Volunteer event writer returns volunteer-draft proposal with baseFingerprint and summary
	const initialVolunteer = {
		eventDetails: { title: '', eventTypeSlug: 'repair', status: 'draft' },
		opportunities: [],
		customQuestions: [],
		eventEmails: []
	};
	const volunteerBaseFp = volunteerDraftFingerprint(initialVolunteer);
	const volunteerRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				pathname: '/volunteer/new',
				messages: [{ role: 'user', content: 'Saturday morning bike repair clinic' }],
				editorContext: {
					context: { metadata: { title: '' }, opportunities: [] },
					fingerprint: volunteerBaseFp,
					eventTypeOptions: [{ value: 'repair', label: 'Repair Clinic' }]
				}
			},
			byteLength: 500,
			handlers
		})
	);
	const volunteerData = await volunteerRes.json();
	assert.equal(volunteerData.mode, 'volunteer-write');
	assert.equal(volunteerData.proposal.kind, 'volunteer-draft');
	assert.equal(volunteerData.proposal.baseFingerprint, volunteerBaseFp);
	assert.ok(
		volunteerData.proposal.summary.some((line) => line.includes('Pop-Up Bike Repair Clinic'))
	);
	assert.ok(volunteerData.proposal.summary.some((line) => line.includes('Lead Mechanic')));

	// Group site draft chat delegates slug param and preserves baseFingerprint
	const siteRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				pathname: '/groups/desert-spoke/manage/site',
				messages: [{ role: 'user', content: 'Make it welcoming' }],
				editorContext: {
					currentConfig: { site_title: 'Old Title' },
					baseFingerprint: 'fp-old'
				}
			},
			byteLength: 400,
			handlers
		})
	);
	const siteData = await siteRes.json();
	assert.equal(siteData.mode, 'group-site-write');
	assert.equal(siteData.proposal.kind, 'group-site-draft');
	assert.equal(siteData.proposal.baseFingerprint, 'fp-old');
	assert.match(siteData.reply, /desert-spoke/);
});

test('authoring fingerprint helpers prevent overwriting newer manual edits on apply and undo', () => {
	const initialPayload = { title: 'Morning Ride', summary: 'Easy spin', isNoDrop: true };
	const baseFp = rideDraftFingerprint(initialPayload);
	assert.equal(verifyBaseFingerprint(baseFp, baseFp).ok, true);

	const manuallyEditedFp = rideDraftFingerprint({
		...initialPayload,
		title: 'Morning Gravel Ride'
	});
	const applyCheck = verifyBaseFingerprint(manuallyEditedFp, baseFp);
	assert.equal(applyCheck.ok, false);
	assert.equal(applyCheck.conflict, true);

	const appliedFp = rideDraftFingerprint({
		...initialPayload,
		summary: 'AI updated summary'
	});
	assert.equal(verifyAppliedFingerprint(appliedFp, appliedFp).ok, true);

	const postApplyEditFp = rideDraftFingerprint({
		...initialPayload,
		summary: 'AI updated summary plus manual note'
	});
	const undoCheck = verifyAppliedFingerprint(postApplyEditFp, appliedFp);
	assert.equal(undoCheck.ok, false);
	assert.equal(undoCheck.conflict, true);

	const summaryLines = summarizeRideDraft(initialPayload, {
		metadata: { title: 'Sunrise Coffee Ride', start_location_name: 'Roastery' },
		ride: { estimated_distance_miles: 14, is_no_drop: true }
	});
	assert.ok(summaryLines.some((item) => item.includes('Sunrise Coffee Ride')));
	assert.ok(summaryLines.some((item) => item.includes('Roastery')));

	const volInitial = {
		eventDetails: { title: 'Neighborhood Clinic', status: 'published' },
		opportunities: [{ title: 'Check-In', shifts: [{ startsAt: '2026-06-06T09:00' }] }],
		customQuestions: [{ label: 'Dietary notes', optionDraft: '' }],
		eventEmails: []
	};
	const volBaseFp = volunteerDraftFingerprint(volInitial);
	const volEditedFp = volunteerDraftFingerprint({
		...volInitial,
		customQuestions: [{ label: 'Dietary notes', optionDraft: 'Vegan' }]
	});
	assert.equal(verifyBaseFingerprint(volEditedFp, volBaseFp).ok, false);
	const volSummary = summarizeVolunteerDraft(volInitial.eventDetails, {
		metadata: { title: 'Summer Bike Clinic' },
		opportunities: [{ title: 'Greeter', shifts: [{}] }]
	});
	assert.ok(volSummary.some((line) => line.includes('Summer Bike Clinic')));
});

test('mode metadata and report template matching cover standard pages and campaign topics', () => {
	for (const pathname of [
		'/',
		'/ride',
		'/groups',
		'/volunteer',
		'/learn',
		'/get-involved',
		'/merch'
	]) {
		const discovery = getContextualModeDefaults('discover', { pathname });
		assert.ok(discovery.starterPrompts.length >= 3);
	}
	const reportDefaults = getContextualModeDefaults('safety-report', {
		topic: '4. Passing Encounters: Space'
	});
	assert.ok(reportDefaults.starterPrompts[0].includes('Passing Encounters'));
	assert.ok(
		buildSafetyReportPrompts('', 'Campaign Kit and Templates').some((prompt) =>
			prompt.includes('pretest draft campaign templates')
		)
	);
	assert.ok(
		buildSafetyReportPrompts('', 'Evidence Table').some((prompt) => prompt.includes('R42'))
	);

	const mockReport = {
		campaignGallery: [
			{
				campaign: '01-give-people-space',
				page: 1,
				assetId: 'asset-pass-1',
				title: 'Give People Space Poster',
				alt: 'Poster showing safe passing',
				src: '/report/pass.webp',
				pdfUrl: '/report/pass.pdf'
			}
		]
	};
	const matched = matchSafetyReportTemplates(mockReport, 'What works for safe passing?');
	assert.equal(matched.length, 1);
	assert.equal(matched[0].assetId, 'asset-pass-1');
});

test('buildModeRequestBody and dispatchContextualAssistantRequest enforce mode boundaries across modes', async () => {
	const mixedConversation = [
		{
			id: 'welcome',
			role: 'assistant',
			mode: 'safety-report',
			synthetic: true,
			content: 'Ask about Safer Cycling, Better Messages...'
		},
		{ role: 'user', content: 'Legacy untagged discover turn' },
		{ role: 'assistant', content: 'Legacy discover reply' },
		{ role: 'user', mode: 'learn-library', content: 'Where should I start in Education?' },
		{ role: 'assistant', mode: 'learn-library', content: 'Start with Crash Response and ALERT.' },
		{ role: 'user', mode: 'safety-report', content: 'What works for safe passing?' },
		{ role: 'assistant', mode: 'safety-report', content: 'Specific lateral space cues help.' },
		{ role: 'user', mode: 'ride-write', content: 'Draft a casual Sunday coffee spin' },
		{ role: 'user', mode: 'group-site-write', content: 'Make the hero section warmer' }
	];

	const safetyBody = buildModeRequestBody({
		mode: 'safety-report',
		pathname: '/learn/safer-cycling-better-messages',
		conversationMessages: mixedConversation,
		effectiveTopic: '4. Passing Encounters'
	});
	assert.deepEqual(safetyBody.messages, [
		{ role: 'user', content: 'What works for safe passing?' },
		{ role: 'assistant', content: 'Specific lateral space cues help.' }
	]);
	assert.equal(safetyBody.topic, '4. Passing Encounters');

	const rideWriteBody = buildModeRequestBody({
		mode: 'ride-write',
		pathname: '/ride/new',
		conversationMessages: mixedConversation,
		pageConfig: { getContext: () => ({ title: 'Sunday Spin' }) }
	});
	assert.deepEqual(rideWriteBody.messages, [
		{ role: 'user', content: 'Draft a casual Sunday coffee spin' }
	]);

	const volunteerWriteBody = buildModeRequestBody({
		mode: 'volunteer-write',
		pathname: '/volunteer/new',
		conversationMessages: [
			...mixedConversation,
			{ role: 'user', mode: 'volunteer-write', content: 'Draft a repair clinic event' }
		],
		pageConfig: {
			getContext: () => ({ title: 'Repair Clinic', roles: [{ title: 'Mechanic' }] })
		}
	});
	assert.deepEqual(volunteerWriteBody.messages, [
		{ role: 'user', content: 'Draft a repair clinic event' }
	]);
	assert.deepEqual(volunteerWriteBody.editorContext, {
		title: 'Repair Clinic',
		roles: [{ title: 'Mechanic' }]
	});

	const siteWriteBody = buildModeRequestBody({
		mode: 'group-site-write',
		pathname: '/groups/desert-spoke/manage/site',
		conversationMessages: mixedConversation,
		pageConfig: {
			groupSlug: 'desert-spoke',
			getContext: () => ({ currentConfig: { site_title: 'Desert Spoke' } })
		}
	});
	assert.deepEqual(siteWriteBody.messages, [
		{ role: 'user', content: 'Make the hero section warmer' }
	]);

	const discoverBody = buildModeRequestBody({
		mode: 'discover',
		pathname: '/ride',
		conversationMessages: mixedConversation
	});
	assert.deepEqual(discoverBody.messages, [
		{ role: 'user', content: 'Legacy untagged discover turn' },
		{ role: 'assistant', content: 'Legacy discover reply' }
	]);

	// dispatchContextualAssistantRequest also enforces mode boundaries and strips leading orphan replies on the server
	/** @type {any} */
	let capturedReportDispatch = null;
	await dispatchContextualAssistantRequest({
		event: createMockEvent(),
		payload: {
			mode: 'safety-report',
			messages: [
				...mixedConversation,
				{ role: 'user', mode: 'safety-report', content: 'Which studies support that?' }
			]
		},
		byteLength: 500,
		handlers: {
			safetyReportAsk: async (subEvent) => {
				capturedReportDispatch = await subEvent.request.json();
				return json({ answer: 'ok', nextSteps: [], sections: [], sources: [] });
			}
		}
	});
	assert.equal(capturedReportDispatch.question, 'Which studies support that?');
	assert.deepEqual(capturedReportDispatch.history, [
		{ role: 'user', content: 'Legacy untagged discover turn' },
		{ role: 'assistant', content: 'Legacy discover reply' },
		{ role: 'user', content: 'What works for safe passing?' },
		{ role: 'assistant', content: 'Specific lateral space cues help.' }
	]);

	/** @type {any} */
	let capturedOrphanSiteDispatch = null;
	await dispatchContextualAssistantRequest({
		event: createMockEvent(),
		payload: {
			mode: 'group-site-write',
			groupSlug: 'desert-spoke',
			messages: [
				{ role: 'user', mode: 'discover', content: 'Find rides' },
				{ role: 'assistant', mode: 'group-site-write', content: 'Orphan assistant reply' }
			]
		},
		byteLength: 300,
		handlers: {
			groupSiteDraftChat: async (subEvent) => {
				capturedOrphanSiteDispatch = await subEvent.request.json();
				return json({ reply: 'ok', generated: false });
			}
		}
	});
	assert.deepEqual(capturedOrphanSiteDispatch.messages, []);
});

test('category scope flows from LearnNavigator defaults and pathname inference into /api/learn/ai', async () => {
	const categoryDefaults = getContextualModeDefaults('learn-library', {
		categorySlug: 'education',
		categoryName: 'Education'
	});
	assert.ok(categoryDefaults.welcome.includes('Education'));
	assert.ok(categoryDefaults.starterPrompts[0].includes('Education'));

	const libRequestBody = buildModeRequestBody({
		mode: 'learn-library',
		pathname: '/learn/category/education',
		conversationMessages: [
			{ role: 'user', mode: 'learn-library', content: 'Where should I start in Education?' }
		],
		pageConfig: { categorySlug: 'education', categoryName: 'Education' }
	});
	assert.equal(libRequestBody.categorySlug, 'education');
	assert.equal(libRequestBody.categoryName, 'Education');

	const policiesDispatch = await inspectContextualDispatch({
		pathname: '/learn/category/policies'
	});
	assert.equal(policiesDispatch.mode, 'learn-library');
	assert.equal(policiesDispatch.delegated?.body?.categorySlug, 'policies');

	const allCategoryDispatch = await inspectContextualDispatch({
		pathname: '/learn/category/all'
	});
	assert.equal(allCategoryDispatch.mode, 'learn-library');
	assert.equal(allCategoryDispatch.delegated?.body?.categorySlug, undefined);

	const nonCategoryLibraryDispatch = await inspectContextualDispatch({
		mode: 'learn-library',
		pathname: '/learn/crash-response'
	});
	assert.equal(nonCategoryLibraryDispatch.mode, 'learn-library');
	assert.equal(nonCategoryLibraryDispatch.delegated?.body?.categorySlug, undefined);

	const inferred = await inspectContextualDispatch({ pathname: '/learn/category/Education/' });
	assert.equal(inferred.mode, 'learn-library');
	assert.equal(inferred.delegated?.body?.categorySlug, 'education');

	/** @type {any} */
	let capturedLearnPayload = null;
	const res = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: createMockEvent(),
			payload: {
				pathname: '/learn/category/general',
				categoryName: 'General',
				messages: [{ role: 'user', mode: 'learn-library', content: 'Where should I start?' }]
			},
			byteLength: 240,
			handlers: {
				learnAi: async (subEvent) => {
					capturedLearnPayload = await subEvent.request.json();
					return json({
						answer:
							'Start with Story Template in General; Crash Response from Education is included as a related supplement.',
						articles: [
							{
								id: 'gen-1',
								slug: 'story-template',
								title: 'Story Template',
								category_slug: 'general',
								category_name: 'General',
								cross_category_supplement: false,
								summary: 'How to share your cycling story.'
							},
							{
								id: 'edu-1',
								slug: 'crash-response',
								title: 'Crash Response',
								category_slug: 'education',
								category_name: 'Education',
								cross_category_supplement: true,
								matched_heading: '1. Stay Safe',
								summary: 'Immediate steps after a bike crash.'
							}
						]
					});
				}
			}
		})
	);

	assert.equal(res.status, 200);
	assert.equal(capturedLearnPayload.action, 'navigate');
	assert.equal(capturedLearnPayload.categorySlug, 'general');
	assert.equal(capturedLearnPayload.categoryName, 'General');
	const data = await res.json();
	assert.equal(data.recommendations[0].subtitle, 'General');
	assert.equal(data.recommendations[1].subtitle, 'Related from Education · 1. Stay Safe');
});

test('in-flight mode-switch regression isolates originating mode turns, persistence, and UI controls', () => {
	// 1. Storage keys isolate contextual modes and actors cleanly (including pathological 'guest' userId)
	assert.equal(normalizeAssistantActorKey(null), 'guest');
	assert.equal(normalizeAssistantActorKey('user-42'), 'user:user-42');
	assert.equal(buildAssistantBaseStorageKey(null), '3fp-assistant-chat-guest');
	assert.equal(buildAssistantBaseStorageKey('guest'), '3fp-assistant-chat-user-guest');
	assert.equal(buildAssistantLocationStorageKey(null), '3fp-assistant-location-guest');
	assert.equal(buildAssistantLocationStorageKey('guest'), '3fp-assistant-location-user-guest');
	assert.equal(buildAssistantStorageKey(null, 'discover'), '3fp-assistant-chat-guest');
	assert.equal(
		buildAssistantStorageKey(null, 'safety-report'),
		'3fp-assistant-chat-guest:safety-report'
	);
	assert.equal(
		buildAssistantStorageKey('user-42', 'learn-library'),
		'3fp-assistant-chat-user-42:learn-library'
	);

	// 2. Simulate starting a request in safety-report, then switching to discover before resolution
	const guestActor = normalizeAssistantActorKey(null);
	const reportStorageKey = buildAssistantStorageKey(null, 'safety-report');
	const discoverStorageKey = buildAssistantStorageKey(null, 'discover');

	const reportWelcome = {
		id: 'welcome',
		role: 'assistant',
		synthetic: true,
		mode: 'safety-report',
		content: 'Ask about Safer Cycling, Better Messages.'
	};
	const discoverWelcome = {
		id: 'welcome',
		role: 'assistant',
		synthetic: true,
		mode: 'discover',
		content: 'Ask for rides, groups, volunteer shifts, or safety guides.'
	};
	const inFlightUserEntry = {
		id: 'user-report-1',
		role: 'user',
		synthetic: false,
		mode: 'safety-report',
		content: 'What makes a cycling safety campaign effective?'
	};
	const inFlightTurn = {
		id: inFlightUserEntry.id,
		actorKey: guestActor,
		storageKey: reportStorageKey,
		mode: 'safety-report',
		userEntry: inFlightUserEntry
	};

	// Hydrating the newly selected discover key MUST NOT merge the safety-report inFlightTurn
	const hydratedDiscover = mergeInFlightTurnForKey([discoverWelcome], [inFlightTurn], {
		actorKey: guestActor,
		storageKey: discoverStorageKey,
		mode: 'discover'
	});
	assert.equal(hydratedDiscover.merged, false);
	assert.deepEqual(hydratedDiscover.messages, [discoverWelcome]);

	// Hydrating the originating safety-report key merges the in-flight user turn if missing
	const hydratedReport = mergeInFlightTurnForKey([reportWelcome], [inFlightTurn], {
		actorKey: guestActor,
		storageKey: reportStorageKey,
		mode: 'safety-report'
	});
	assert.equal(hydratedReport.merged, true);
	assert.deepEqual(hydratedReport.messages, [reportWelcome, inFlightUserEntry]);

	// Hydrating a different user's safety-report key MUST NOT merge guest's in-flight turn
	const otherUserReportKey = buildAssistantStorageKey('user-99', 'safety-report');
	const hydratedOtherUser = mergeInFlightTurnForKey([reportWelcome], [inFlightTurn], {
		actorKey: normalizeAssistantActorKey('user-99'),
		storageKey: otherUserReportKey,
		mode: 'safety-report'
	});
	assert.equal(hydratedOtherUser.merged, false);
	assert.deepEqual(hydratedOtherUser.messages, [reportWelcome]);

	// 3. When the safety-report response resolves while viewing discover, discover messages stay untouched
	// and the completed user + assistant turn is persisted solely under the safety-report storage key
	const reportAssistantReply = {
		id: 'assistant-report-1',
		role: 'assistant',
		synthetic: false,
		mode: 'safety-report',
		content: 'Specific behavior cues paired with safer infrastructure perform best.'
	};
	const switchedCompletion = resolveInFlightTurnCompletion({
		currentMessages: [discoverWelcome],
		currentActorKey: guestActor,
		currentStorageKey: discoverStorageKey,
		currentMode: 'discover',
		storedOriginMessages: [reportWelcome, inFlightUserEntry],
		requestActorKey: guestActor,
		requestStorageKey: reportStorageKey,
		requestMode: 'safety-report',
		userEntry: inFlightUserEntry,
		assistantEntry: reportAssistantReply
	});

	assert.equal(switchedCompletion.appliesToActiveView, false);
	assert.deepEqual(switchedCompletion.nextActiveMessages, [discoverWelcome]);
	assert.equal(switchedCompletion.persistedStorageKey, reportStorageKey);
	assert.deepEqual(switchedCompletion.persistedMessages, [
		reportWelcome,
		inFlightUserEntry,
		reportAssistantReply
	]);

	// 4. When still on the originating mode and storage key, live messages and persistence both update
	const sameModeCompletion = resolveInFlightTurnCompletion({
		currentMessages: [reportWelcome, inFlightUserEntry],
		currentActorKey: guestActor,
		currentStorageKey: reportStorageKey,
		currentMode: 'safety-report',
		storedOriginMessages: [reportWelcome, inFlightUserEntry],
		requestActorKey: guestActor,
		requestStorageKey: reportStorageKey,
		requestMode: 'safety-report',
		userEntry: inFlightUserEntry,
		assistantEntry: reportAssistantReply
	});
	assert.equal(sameModeCompletion.appliesToActiveView, true);
	assert.equal(sameModeCompletion.persistedStorageKey, reportStorageKey);
	assert.deepEqual(sameModeCompletion.nextActiveMessages, [
		reportWelcome,
		inFlightUserEntry,
		reportAssistantReply
	]);

	// 5. GlobalAssistant.svelte scopes currentInFlightTurn to (actorKey, storageKey, activeMode)
	// and guards Clear while a turn is in flight for that conversation
	const globalAssistantSource = fs.readFileSync(
		path.resolve(process.cwd(), 'src/lib/components/ai/GlobalAssistant.svelte'),
		'utf8'
	);
	assert.match(
		globalAssistantSource,
		/turn\.actorKey === actorKey &&\s*turn\.storageKey === storageKey &&\s*turn\.mode === normalizeAssistantMode\(activeMode\)/
	);
	assert.match(globalAssistantSource, /function clearChat\(\)\s*\{\s*if\s*\(sending\)\s*return;/);
});

test('in-flight user-to-user and user-to-guest identity-switch regressions prevent cross-account history leakage', () => {
	const welcomeDiscover = {
		id: 'welcome',
		role: 'assistant',
		synthetic: true,
		mode: 'discover',
		content: 'Ask for rides, groups, volunteer shifts, or safety guides.'
	};

	/** @type {Map<string, string>} */
	const mockStorage = new Map();

	/**
	 * @typedef {{ id: string, role: string, synthetic: boolean, mode: string, content: string }} TestChatEntry
	 */

	/**
	 * @param {string} key
	 * @returns {TestChatEntry[]}
	 */
	function readChat(key) {
		const raw = mockStorage.get(key);
		return raw ? /** @type {TestChatEntry[]} */ (JSON.parse(raw)) : [welcomeDiscover];
	}

	/**
	 * @param {string} key
	 * @param {TestChatEntry[]} list
	 */
	function writeChat(key, list) {
		mockStorage.set(key, JSON.stringify(list));
	}

	const userAActor = normalizeAssistantActorKey('user-alpha');
	const userAKey = buildAssistantStorageKey('user-alpha', 'discover');
	const userALocationKey = buildAssistantLocationStorageKey('user-alpha');

	const userBActor = normalizeAssistantActorKey('user-beta');
	const userBKey = buildAssistantStorageKey('user-beta', 'discover');
	const userBLocationKey = buildAssistantLocationStorageKey('user-beta');

	const guestActor = normalizeAssistantActorKey(null);
	const guestKey = buildAssistantStorageKey(null, 'discover');
	const guestLocationKey = buildAssistantLocationStorageKey(null);

	// Seed User B and Guest with their own pre-existing histories and location hints
	const userBPriorTurn = {
		id: 'user-beta-prior-1',
		role: 'user',
		synthetic: false,
		mode: 'discover',
		content: 'Show rides in Flagstaff, AZ'
	};
	writeChat(userBKey, [welcomeDiscover, userBPriorTurn]);
	mockStorage.set(userBLocationKey, 'Flagstaff, AZ');
	writeChat(guestKey, [welcomeDiscover]);

	// --- Case A: User-to-User identity switch (user-alpha -> user-beta) during in-flight send ---
	const userAPrompt = {
		id: 'user-alpha-prompt-1',
		role: 'user',
		synthetic: false,
		mode: 'discover',
		content: 'Find rides near my home in Tempe, AZ'
	};
	const inFlightTurns = [
		{
			id: 'req-alpha-1',
			actorKey: userAActor,
			storageKey: userAKey,
			mode: 'discover',
			userEntry: userAPrompt
		}
	];
	// User A's send persists User A's prompt to User A's own storage key
	writeChat(userAKey, [welcomeDiscover, userAPrompt]);

	// Auth switches from user-alpha to user-beta while req-alpha-1 is still in flight
	const userBHydrated = mergeInFlightTurnForKey(readChat(userBKey), inFlightTurns, {
		actorKey: userBActor,
		storageKey: userBKey,
		mode: 'discover'
	});
	assert.equal(
		userBHydrated.merged,
		false,
		'User A in-flight prompt must NOT merge into User B history'
	);
	assert.deepEqual(userBHydrated.messages, [welcomeDiscover, userBPriorTurn]);

	// Late reply for user-alpha resolves while user-beta is the active account
	const userAReply = {
		id: 'assistant-alpha-reply-1',
		role: 'assistant',
		synthetic: false,
		mode: 'discover',
		content: 'Found 3 rides near Tempe, AZ.'
	};
	const userToUserCompletion = resolveInFlightTurnCompletion({
		currentMessages: userBHydrated.messages,
		currentActorKey: userBActor,
		currentStorageKey: userBKey,
		currentMode: 'discover',
		storedOriginMessages: readChat(userAKey),
		requestActorKey: userAActor,
		requestStorageKey: userAKey,
		requestMode: 'discover',
		userEntry: userAPrompt,
		assistantEntry: userAReply
	});
	writeChat(userToUserCompletion.persistedStorageKey, userToUserCompletion.persistedMessages);

	const userToUserLocation = resolveInFlightLocationHint({
		currentActorKey: userBActor,
		currentLocationStorageKey: userBLocationKey,
		currentLocationHint: mockStorage.get(userBLocationKey) || '',
		requestActorKey: userAActor,
		requestLocationStorageKey: userALocationKey,
		requestMode: 'discover',
		responseLocationHint: 'Tempe, AZ'
	});
	if (userToUserLocation.persistedLocationStorageKey && userToUserLocation.persistedLocationHint) {
		mockStorage.set(
			userToUserLocation.persistedLocationStorageKey,
			userToUserLocation.persistedLocationHint
		);
	}

	assert.equal(userToUserCompletion.appliesToActiveView, false);
	assert.deepEqual(userToUserCompletion.nextActiveMessages, [welcomeDiscover, userBPriorTurn]);
	assert.deepEqual(readChat(userBKey), [welcomeDiscover, userBPriorTurn]);
	assert.equal(userToUserLocation.appliesToActiveActor, false);
	assert.equal(userToUserLocation.nextActiveLocationHint, 'Flagstaff, AZ');
	assert.equal(mockStorage.get(userBLocationKey), 'Flagstaff, AZ');
	assert.deepEqual(readChat(userAKey), [welcomeDiscover, userAPrompt, userAReply]);
	assert.equal(mockStorage.get(userALocationKey), 'Tempe, AZ');

	// --- Case B: User-to-Guest identity switch (user-beta signs out -> guest) during in-flight send ---
	const userBInFlightPrompt = {
		id: 'user-beta-prompt-2',
		role: 'user',
		synthetic: false,
		mode: 'discover',
		content: 'Show private club rides in Sedona, AZ'
	};
	const betaInFlightTurns = [
		{
			id: 'req-beta-2',
			actorKey: userBActor,
			storageKey: userBKey,
			mode: 'discover',
			userEntry: userBInFlightPrompt
		}
	];
	writeChat(userBKey, [welcomeDiscover, userBPriorTurn, userBInFlightPrompt]);

	// User B signs out -> active identity becomes guest while req-beta-2 is still in flight
	const guestHydrated = mergeInFlightTurnForKey(readChat(guestKey), betaInFlightTurns, {
		actorKey: guestActor,
		storageKey: guestKey,
		mode: 'discover'
	});
	assert.equal(
		guestHydrated.merged,
		false,
		'Signed-out user in-flight prompt must NOT merge into guest history'
	);
	assert.deepEqual(guestHydrated.messages, [welcomeDiscover]);

	// Late reply for user-beta resolves while guest is active
	const userBReply = {
		id: 'assistant-beta-reply-2',
		role: 'assistant',
		synthetic: false,
		mode: 'discover',
		content: 'Here are club rides in Sedona, AZ.'
	};
	const userToGuestCompletion = resolveInFlightTurnCompletion({
		currentMessages: guestHydrated.messages,
		currentActorKey: guestActor,
		currentStorageKey: guestKey,
		currentMode: 'discover',
		storedOriginMessages: readChat(userBKey),
		requestActorKey: userBActor,
		requestStorageKey: userBKey,
		requestMode: 'discover',
		userEntry: userBInFlightPrompt,
		assistantEntry: userBReply
	});
	writeChat(userToGuestCompletion.persistedStorageKey, userToGuestCompletion.persistedMessages);

	const userToGuestLocation = resolveInFlightLocationHint({
		currentActorKey: guestActor,
		currentLocationStorageKey: guestLocationKey,
		currentLocationHint: '',
		requestActorKey: userBActor,
		requestLocationStorageKey: userBLocationKey,
		requestMode: 'discover',
		responseLocationHint: 'Sedona, AZ'
	});
	if (
		userToGuestLocation.persistedLocationStorageKey &&
		userToGuestLocation.persistedLocationHint
	) {
		mockStorage.set(
			userToGuestLocation.persistedLocationStorageKey,
			userToGuestLocation.persistedLocationHint
		);
	}

	assert.equal(userToGuestCompletion.appliesToActiveView, false);
	assert.deepEqual(userToGuestCompletion.nextActiveMessages, [welcomeDiscover]);
	assert.deepEqual(
		readChat(guestKey),
		[welcomeDiscover],
		'Guest storage must contain zero turns from signed-out user'
	);
	assert.equal(userToGuestLocation.appliesToActiveActor, false);
	assert.equal(userToGuestLocation.nextActiveLocationHint, '');
	assert.equal(
		mockStorage.has(guestLocationKey),
		false,
		'Guest location hint must remain unset after signed-out user reply resolves'
	);
	assert.deepEqual(readChat(userBKey), [
		welcomeDiscover,
		userBPriorTurn,
		userBInFlightPrompt,
		userBReply
	]);
	assert.equal(mockStorage.get(userBLocationKey), 'Sedona, AZ');
});

test('dispatchContextualAssistantRequest and AI endpoints return HTTP 503 JSON with cache-control no-store instead of 502 while preserving error text and report sections', async () => {
	const handlers = {
		learnAi: async (subEvent) => {
			const body = await subEvent.request.json();
			const status = body.question.includes('legacy-502') ? 502 : 503;
			return json(
				{ error: 'The AI request could not be completed. Please try again.' },
				{ status, headers: { 'cache-control': 'no-store' } }
			);
		},
		safetyReportAsk: async (subEvent) => {
			const body = await subEvent.request.json();
			const status = body.question.includes('legacy-502') ? 502 : 503;
			return json(
				{
					error: 'The report assistant could not answer right now. Please try again.',
					sections: [
						{ id: 'chapter-4', title: '4. Passing Encounters' },
						{ id: 'chapter-7', title: '7. Message Framing' }
					]
				},
				{ status }
			);
		}
	};

	for (const suffix of ['503', 'legacy-502']) {
		const navFailRes = /** @type {Response} */ (
			await dispatchContextualAssistantRequest({
				event: createMockEvent(),
				payload: {
					pathname: '/learn/category/stories',
					messages: [{ role: 'user', content: `Stories prompt (${suffix})` }]
				},
				byteLength: 200,
				handlers
			})
		);
		assert.equal(navFailRes.status, 503);
		assert.equal(navFailRes.headers.get('cache-control'), 'no-store');
		const navFailData = await navFailRes.json();
		assert.equal(navFailData.mode, 'learn-library');
		assert.equal(navFailData.error, 'The AI request could not be completed. Please try again.');

		const articleFailRes = /** @type {Response} */ (
			await dispatchContextualAssistantRequest({
				event: createMockEvent(),
				payload: {
					pathname: '/learn/safe-passing-laws',
					messages: [{ role: 'user', content: `Utah clearance (${suffix})` }]
				},
				byteLength: 200,
				handlers
			})
		);
		assert.equal(articleFailRes.status, 503);
		assert.equal(articleFailRes.headers.get('cache-control'), 'no-store');
		const articleFailData = await articleFailRes.json();
		assert.equal(articleFailData.mode, 'learn-article');
		assert.equal(articleFailData.error, 'The AI request could not be completed. Please try again.');

		const reportFailRes = /** @type {Response} */ (
			await dispatchContextualAssistantRequest({
				event: createMockEvent(),
				payload: {
					mode: 'safety-report',
					messages: [{ role: 'user', content: `Passing messages (${suffix})` }]
				},
				byteLength: 200,
				handlers
			})
		);
		assert.equal(reportFailRes.status, 503);
		assert.equal(reportFailRes.headers.get('cache-control'), 'no-store');
		const reportFailData = await reportFailRes.json();
		assert.equal(reportFailData.mode, 'safety-report');
		assert.equal(
			reportFailData.error,
			'The report assistant could not answer right now. Please try again.'
		);
		assert.deepEqual(reportFailData.reportEvidence.sections, [
			{ id: 'chapter-4', title: '4. Passing Encounters' },
			{ id: 'chapter-7', title: '7. Message Framing' }
		]);
	}

	const repoRoot = path.resolve(import.meta.dirname, '../../..');
	const learnAiRouteSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/api/learn/ai/+server.js'),
		'utf8'
	);
	const safetyReportRouteSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/api/learn/safety-report/ask/+server.js'),
		'utf8'
	);
	assert.doesNotMatch(learnAiRouteSource, /\b502\b/);
	assert.match(
		learnAiRouteSource,
		/return fail\('The AI request could not be completed\. Please try again\.',\s*503\);/
	);
	assert.doesNotMatch(safetyReportRouteSource, /\b502\b/);
	assert.match(
		safetyReportRouteSource,
		/return fail\(\s*'The report assistant could not answer right now\. Please try again\.',\s*503,\s*sections\s*\);/
	);
});

test('getContextualModeDefaults serves unified AI badge and open-ride prompts on /ride/[slug] while keeping /ride, /ride/new, /ride/widget, and /ride/[slug]/manage on directory or Ride Muse configs', () => {
	const openRideMeta = getContextualModeDefaults('discover', {
		pathname: '/ride/summer-night-ride',
		rideTitle: 'Summer Night Ride'
	});
	assert.equal(openRideMeta.isOpenRide, true);
	assert.equal(openRideMeta.buttonBadge, 'AI');
	assert.equal(openRideMeta.tabLabel, 'Ride guide');
	assert.equal(openRideMeta.triggerSuffix, ', open 3FP assistant (Ride guide)');
	assert.match(openRideMeta.subtitle, /Summer Night Ride/);
	assert.equal(openRideMeta.starterPrompts.length, 3);
	assert.deepEqual(openRideMeta.starterPrompts, [
		'When and where does this ride meet?',
		'How do I RSVP or register for this ride?',
		'What pace, distance, or bike setup should I expect?'
	]);

	for (const nonDetailPath of [
		'/ride',
		'/ride/',
		'/ride/new',
		'/ride/widget',
		'/ride/widget/frame',
		'/ride/summer-night-ride/manage'
	]) {
		const meta = getContextualModeDefaults('discover', { pathname: nonDetailPath });
		assert.equal(meta.isOpenRide, false, `Expected isOpenRide=false for ${nonDetailPath}`);
		assert.equal(meta.buttonBadge, 'AI', `Expected AI badge for ${nonDetailPath}`);
		assert.ok(
			!meta.starterPrompts.includes('How do I RSVP or register for this ride?'),
			`Expected directory prompts instead of open-ride prompts for ${nonDetailPath}`
		);
	}

	const rideMuseMeta = getContextualModeDefaults('ride-write', { pathname: '/ride/new' });
	assert.equal(rideMuseMeta.buttonBadge, 'AI');
	assert.equal(rideMuseMeta.tabLabel, 'Ride Muse');
	assert.equal(rideMuseMeta.triggerSuffix, ', open 3FP assistant (Ride Muse)');
});
