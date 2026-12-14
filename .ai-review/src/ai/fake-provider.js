/**
 * Scripted provider for tests and dry runs. It never contacts a network and
 * records every request so tests can assert exactly what would have been sent.
 *
 * Each scripted step is either `{text, usage?}` (success) or an Error to throw.
 * When the script runs out, the last step repeats.
 */

/**
 * @typedef {object} ProviderRequest
 * @property {string} system
 * @property {string} user
 * @property {number} maxOutputTokens
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {object} ProviderResponse
 * @property {string} text raw model output
 * @property {{inputTokens?: number, outputTokens?: number} | null} [usage]
 * @property {string} [model]
 */

/**
 * @typedef {object} AiProvider
 * @property {string} name
 * @property {string} model
 * @property {(request: ProviderRequest) => Promise<ProviderResponse>} review
 */

/**
 * @param {{script?: (ProviderResponse | Error)[], model?: string}} [options]
 * @returns {AiProvider & {calls: ProviderRequest[]}}
 */
export function createFakeProvider({ script = [{ text: '{"findings":[]}', usage: { inputTokens: 0, outputTokens: 0 } }], model = 'fake-model' } = {}) {
  const calls = [];
  return {
    name: 'fake',
    model,
    calls,
    async review(request) {
      calls.push({ system: request.system, user: request.user, maxOutputTokens: request.maxOutputTokens });
      const step = script[Math.min(calls.length - 1, script.length - 1)];
      if (step instanceof Error) throw step;
      return { model, ...step };
    },
  };
}
