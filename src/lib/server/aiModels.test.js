import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOpenAiTextProviderClient } from './ai/openai.js';
import { createGoogleTextProviderClient, runBoundedToolLoop } from './ai/toolLoop.js';
import {
	IMAGE_GENERATION_MODEL_IDS,
	normalizeSocialImageGenerationModelId
} from '../ai/imageGenerationModels.js';
import { executeLearnJsonRequest, resolveLearnActionReasoningEffort } from './learnAiCore.js';
import { executeSafetyReportQuestionRequest } from './safetyReportAiCore.js';

test('OpenAI text requests use the Responses API and Luna xhigh reasoning', async () => {
	/** @type {any} */
	let request;
	const client = createOpenAiTextProviderClient(
		'test-key',
		/** @type {any} */ (
			async (url, options) => {
				request = { url, options };
				return {
					ok: true,
					async json() {
						return { output_text: '{"caption":"ok","optional_note":null}' };
					}
				};
			}
		)
	);

	await client.generateContent({
		model: 'gpt-6-luna',
		contents: ['First instruction', { text: 'Second instruction' }],
		config: {
			responseMimeType: 'application/json',
			responseSchema: {
				type: 'object',
				properties: {
					caption: { type: 'string' },
					optional_note: { type: 'string', nullable: true }
				}
			}
		}
	});

	const body = JSON.parse(request.options.body);
	assert.equal(request.url, 'https://api.openai.com/v1/responses');
	assert.equal(body.model, 'gpt-6-luna');
	assert.equal(body.input, 'First instruction\n\nSecond instruction');
	assert.equal(body.store, false);
	assert.deepEqual(body.reasoning, { effort: 'xhigh' });
	assert.equal(body.text.format.type, 'json_schema');
	assert.deepEqual(body.text.format.schema.required, ['caption', 'optional_note']);
	assert.equal(body.text.format.schema.additionalProperties, false);
	assert.deepEqual(body.text.format.schema.properties.optional_note.type, ['string', 'null']);
});

test('OpenAI input normalization preserves message content', async () => {
	/** @type {any} */
	let body;
	const client = createOpenAiTextProviderClient(
		'test-key',
		/** @type {any} */ (
			async (_url, options) => {
				body = JSON.parse(options.body);
				return {
					ok: true,
					async json() {
						return { output_text: 'Ok' };
					}
				};
			}
		)
	);

	await client.generateContent({
		model: 'gpt-6-luna',
		contents: [
			{ role: 'user', content: 'What should I ride?' },
			{ role: 'assistant', content: 'A short local loop.' }
		]
	});

	assert.equal(body.input, 'What should I ride?\n\nA short local loop.');
});

test('OpenAI provider extracts Responses output and sends the expected request', async () => {
	/** @type {any} */
	let request;
	const client = createOpenAiTextProviderClient(
		'test-key',
		/** @type {any} */ (
			async (url, options) => {
				request = { url, options };
				return {
					ok: true,
					async json() {
						return {
							output: [
								{ type: 'reasoning', content: [] },
								{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }
							]
						};
					}
				};
			}
		)
	);

	const response = await client.generateContent({
		model: 'gpt-6-luna',
		contents: 'Return JSON.',
		config: { responseMimeType: 'application/json' }
	});

	assert.equal(request.url, 'https://api.openai.com/v1/responses');
	assert.equal(request.options.headers.Authorization, 'Bearer test-key');
	assert.equal(JSON.parse(request.options.body).text.format.type, 'json_object');
	assert.equal(response.text, '{"ok":true}');
	assert.deepEqual(response.toolCalls, []);
});

test('retired Gemini image preview ids normalize to the stable image model', () => {
	assert.equal(
		normalizeSocialImageGenerationModelId(IMAGE_GENERATION_MODEL_IDS.GEMINI_31_FLASH_IMAGE_PREVIEW),
		IMAGE_GENERATION_MODEL_IDS.GEMINI_31_FLASH_IMAGE
	);
});

test('OpenAI provider runs bounded tool calls at low reasoning effort without empty-text errors', async () => {
	const requests = [];
	const client = createOpenAiTextProviderClient('test-key', async (_url, options) => {
		const body = JSON.parse(options.body);
		requests.push(body);
		if (requests.length === 1) {
			return {
				ok: true,
				async json() {
					return {
						output: [
							{ type: 'reasoning', content: [] },
							{
								type: 'function_call',
								call_id: 'call_route_1',
								name: 'select_route',
								arguments: '{"route_key":"roadid","reason":null}'
							}
						]
					};
				}
			};
		}
		return {
			ok: true,
			async json() {
				return {
					output: [
						{
							type: 'message',
							content: [{ type: 'output_text', text: '{"reply":"Open /roadid."}' }]
						}
					]
				};
			}
		};
	});

	const sharedTools = [
		{
			functionDeclarations: [
				{
					name: 'select_route',
					description: 'Pick a route.',
					parameters: {
						type: 'object',
						properties: {
							route_key: { type: 'string' },
							reason: { type: 'string', nullable: true }
						}
					}
				}
			]
		}
	];

	const result = await runBoundedToolLoop({
		client,
		model: { provider: 'openai', model: 'gpt-6-luna' },
		prompt: 'Set up Ride Tag',
		tools: sharedTools,
		reasoningEffort: 'low',
		responseMimeType: 'application/json',
		executeTool: async (call) => ({ selected: call.args.route_key })
	});

	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0].reasoning, { effort: 'low' });
	assert.equal(requests[0].tools[0].name, 'select_route');
	assert.deepEqual(requests[1].reasoning, { effort: 'low' });
	assert.ok(
		requests[1].input.some(
			(item) => item.type === 'function_call_output' && item.call_id === 'call_route_1'
		)
	);
	assert.equal(result.rounds, 2);
	assert.equal(result.toolCalls.length, 1);
	assert.equal(result.text, '{"reply":"Open /roadid."}');
});

test('Google provider runs bounded tool calls at LOW thinkingLevel and preserves shared tool schemas', async () => {
	const calls = [];
	const sharedTools = [
		{
			functionDeclarations: [
				{
					name: 'search_groups',
					description: 'Search groups.',
					parameters: {
						type: 'object',
						properties: {
							city: { type: 'string', nullable: true },
							state: { type: 'string', nullable: true }
						}
					}
				}
			]
		}
	];

	const googleClient = createGoogleTextProviderClient({
		models: {
			async generateContent({ model, contents, config }) {
				calls.push({ model, contents, config });
				assert.equal('reasoningEffort' in config, false);
				if (calls.length === 1) {
					// Simulate @google/genai in-place mutation on config.tools and verify sharedTools stays untouched
					config.tools[0].functionDeclarations[0].parameters.type = 'OBJECT';
					return {
						candidates: [
							{
								content: {
									role: 'model',
									parts: [
										{ thought: true, text: 'Selecting Madison search' },
										{
											functionCall: {
												id: 'gem_call_1',
												name: 'search_groups',
												args: { city: 'Madison', state: 'WI' }
											},
											thoughtSignature: 'sig-123'
										}
									]
								}
							}
						]
					};
				}
				return {
					candidates: [
						{
							content: {
								role: 'model',
								parts: [{ text: '{"reply":"Found Madison Bikes, Inc."}' }]
							}
						}
					]
				};
			}
		}
	});

	const result = await runBoundedToolLoop({
		client: googleClient,
		model: { provider: 'google', model: 'gemini-4-hydrogen' },
		prompt: 'Cycling groups in Madison, WI',
		tools: sharedTools,
		reasoningEffort: 'low',
		responseMimeType: 'application/json',
		executeTool: async (call) => ({ groups: [{ city: call.args.city, state: call.args.state }] })
	});

	assert.equal(sharedTools[0].functionDeclarations[0].parameters.type, 'object');
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0].config.thinkingConfig, { thinkingLevel: 'LOW' });
	assert.deepEqual(calls[1].config.thinkingConfig, { thinkingLevel: 'LOW' });
	assert.equal(calls[1].contents[1].parts[1].thoughtSignature, 'sig-123');
	assert.equal(calls[1].contents[2].parts[0].functionResponse.name, 'search_groups');
	assert.equal(result.rounds, 2);
	assert.equal(result.text, '{"reply":"Found Madison Bikes, Inc."}');
});

test('Learn and safety report reader requests pass low reasoning effort to OpenAI and Gemini while write uses medium', async () => {
	/** @type {any[]} */
	const openAiBodies = [];
	const openAiClient = createOpenAiTextProviderClient('test-key', async (_url, options) => {
		const parsedBody = JSON.parse(options.body);
		openAiBodies.push(parsedBody);
		const isSafetyReport = parsedBody.text?.format?.name === 'safety_report_answer';
		return {
			ok: true,
			async json() {
				return {
					output: [
						{
							type: 'message',
							content: [
								{
									type: 'output_text',
									text: isSafetyReport
										? JSON.stringify({
												answer:
													'Lateral passing distance signage performs best alongside infrastructure.',
												nextSteps: ['Pair signage with physical lane separation'],
												sourceIds: ['R42'],
												sectionIds: ['chapter-4']
											})
										: JSON.stringify({ text: 'Grounded response.' })
								}
							]
						}
					]
				};
			}
		};
	});

	// 1. learn-library / navigate reader call -> low
	await executeLearnJsonRequest({
		client: openAiClient,
		model: { provider: 'openai', model: 'gpt-6-luna' },
		prompt: 'Rewrite query',
		schema: { type: 'object', properties: { text: { type: 'string' } } },
		schemaName: 'learn_navigation_query',
		reasoningEffort: resolveLearnActionReasoningEffort('navigate')
	});

	// 2. learn-article / ask reader call -> low
	await executeLearnJsonRequest({
		client: openAiClient,
		model: { provider: 'openai', model: 'gpt-6-luna' },
		prompt: 'Answer article question',
		schema: { type: 'object', properties: { text: { type: 'string' } } },
		schemaName: 'learn_article_answer',
		reasoningEffort: resolveLearnActionReasoningEffort('ask')
	});

	// 3. safety-report reader call -> low
	const safetyResult = await executeSafetyReportQuestionRequest({
		client: openAiClient,
		model: { provider: 'openai', model: 'gpt-6-luna' },
		question: 'What works for passing?',
		history: [],
		context: {
			sections: [{ id: 'chapter-4', title: '4. Passing Encounters', plainText: 'Space matters.' }],
			sources: [{ record: 'R42', title: 'Passing study', url: 'https://example.org/r42' }]
		}
	});
	assert.equal(safetyResult.sections[0].id, 'chapter-4');

	// 4. learn-write creator call -> medium
	await executeLearnJsonRequest({
		client: openAiClient,
		model: { provider: 'openai', model: 'gpt-6-luna' },
		prompt: 'Revise article draft',
		schema: { type: 'object', properties: { text: { type: 'string' } } },
		schemaName: 'learn_writing_draft',
		reasoningEffort: resolveLearnActionReasoningEffort('write')
	});

	assert.equal(openAiBodies.length, 4);
	assert.deepEqual(openAiBodies[0].reasoning, { effort: 'low' });
	assert.deepEqual(openAiBodies[1].reasoning, { effort: 'low' });
	assert.deepEqual(openAiBodies[2].reasoning, { effort: 'low' });
	assert.deepEqual(openAiBodies[3].reasoning, { effort: 'medium' });

	// Also verify Google provider maps reader low -> LOW and writer medium -> MEDIUM
	/** @type {any[]} */
	const googleConfigs = [];
	const googleClient = createGoogleTextProviderClient({
		models: {
			async generateContent({ config }) {
				googleConfigs.push(config);
				return {
					candidates: [{ content: { role: 'model', parts: [{ text: '{"text":"Ok"}' }] } }]
				};
			}
		}
	});
	await executeLearnJsonRequest({
		client: googleClient,
		model: { provider: 'google', model: 'gemini-4-hydrogen' },
		prompt: 'Navigate',
		schema: { type: 'object', properties: { text: { type: 'string' } } },
		schemaName: 'learn_navigation_answer',
		reasoningEffort: resolveLearnActionReasoningEffort('navigate')
	});
	await executeLearnJsonRequest({
		client: googleClient,
		model: { provider: 'google', model: 'gemini-4-hydrogen' },
		prompt: 'Write',
		schema: { type: 'object', properties: { text: { type: 'string' } } },
		schemaName: 'learn_writing_draft',
		reasoningEffort: resolveLearnActionReasoningEffort('write')
	});
	assert.deepEqual(googleConfigs[0].thinkingConfig, { thinkingLevel: 'LOW' });
	assert.deepEqual(googleConfigs[1].thinkingConfig, { thinkingLevel: 'MEDIUM' });
});

test('pruned assistant and AI modules expose only active exports', async () => {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
	module.registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === '$app/env/private' || specifier === '$app/env/public') {
				return {
					shortCircuit: true,
					url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
				};
			}
			if (!context.parentURL?.includes('/node_modules/') && specifier.startsWith('#lib/')) {
				const relTarget = path.join(repoRoot, 'src/lib', specifier.slice('#lib/'.length));
				const resolvedPath =
					fs.existsSync(relTarget) && fs.statSync(relTarget).isFile()
						? relTarget
						: fs.existsSync(`${relTarget}.js`)
							? `${relTarget}.js`
							: relTarget;
				return {
					shortCircuit: true,
					url: pathToFileURL(resolvedPath).href
				};
			}
			return nextResolve(specifier, context);
		}
	});

	const [
		modelsModule,
		openAiModule,
		toolLoopModule,
		assistantCoreModule,
		assistantDispatchModule,
		assistantHelpersModule,
		assistantMessageModule
	] = await Promise.all([
		import('./ai/models.js'),
		import('./ai/openai.js'),
		import('./ai/toolLoop.js'),
		import('./assistantCore.js'),
		import('./assistantDispatch.js'),
		import('../ai/assistantHelpers.js'),
		import('../ai/assistantMessage.js')
	]);

	assert.deepEqual(Object.keys(modelsModule).sort(), [
		'AI_CAPABILITIES',
		'getAiConfigurationError',
		'getAiModel',
		'isAiModelConfigured',
		'requireAiModel'
	]);
	assert.deepEqual(Object.keys(openAiModule).sort(), ['createOpenAiTextProviderClient']);
	assert.deepEqual(Object.keys(toolLoopModule).sort(), [
		'createGoogleTextProviderClient',
		'runBoundedToolLoop'
	]);
	assert.deepEqual(Object.keys(assistantCoreModule).sort(), [
		'FOCUS_ALLOWED',
		'extractLatestUserMessage',
		'normalizeMessages',
		'normalizeObject',
		'persistLearnedAssistantContext',
		'runAssistantTurn',
		'safeSelect',
		'safeTrim',
		'uniqStrings'
	]);
	assert.deepEqual(Object.keys(assistantDispatchModule).sort(), [
		'MAX_ASSISTANT_ENVELOPE_BYTES',
		'dispatchContextualAssistantRequest'
	]);
	assert.deepEqual(Object.keys(assistantHelpersModule).sort(), [
		'buildAssistantBaseStorageKey',
		'buildAssistantLocationStorageKey',
		'buildAssistantStorageKey',
		'buildModeRequestBody',
		'buildSafetyReportPrompts',
		'getAssistantTriggerSuffix',
		'getContextualModeDefaults',
		'matchSafetyReportTemplates',
		'mergeInFlightTurnForKey',
		'normalizeAssistantActorKey',
		'normalizeAssistantMode',
		'normalizeReportTopicLabel',
		'resolveInFlightLocationHint',
		'resolveInFlightTurnCompletion',
		'rideDraftFingerprint',
		'summarizeRideDraft',
		'summarizeVolunteerDraft',
		'tokenizeReportCitations',
		'verifyAppliedFingerprint',
		'verifyBaseFingerprint',
		'volunteerDraftFingerprint'
	]);
	assert.deepEqual(Object.keys(assistantMessageModule).sort(), [
		'normalizeAssistantHref',
		'normalizeNavigationTarget',
		'renderAssistantMessageHtml'
	]);
});
