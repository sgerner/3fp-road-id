import { isAiModelConfigured, requireAiModel } from '#lib/server/ai/models.js';
import { LEARN_AI_READER_REASONING_EFFORT } from './learnAiCore.js';
import { executeSafetyReportQuestionRequest } from './safetyReportAiCore.js';

export async function answerSafetyReportQuestion({ question, history, context }) {
	if (!isAiModelConfigured('structured_text'))
		throw Object.assign(new Error('AI unavailable'), { code: 'AI_UNAVAILABLE' });
	const { client, model } = requireAiModel('structured_text');
	return executeSafetyReportQuestionRequest({
		client,
		model,
		question,
		history,
		context,
		reasoningEffort: LEARN_AI_READER_REASONING_EFFORT,
		timeoutMs: 30_000
	});
}
