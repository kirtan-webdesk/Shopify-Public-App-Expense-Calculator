/**
 * Provider registry. The pipeline only ever talks to the AiProvider interface
 * (see fake-provider.js), so a provider can be swapped without touching it.
 *
 * Shipped adapters: `fake` (offline, tests), `google` (Gemini) and `groq`, the
 * last two approved by WebDesk. Further providers need WebDesk approval first (see docs/ai-provider.md).
 */
import { ProviderNotAvailableError } from './errors.js';
import { createFakeProvider } from './fake-provider.js';
import { createGoogleProvider } from './google-provider.js';
import { createGroqProvider } from './groq-provider.js';

/**
 * @param {import('../config/config.js').ReviewConfig} config
 * @param {{fetchImpl?: typeof fetch}} [options] injectable for tests
 * @returns {import('./fake-provider.js').AiProvider}
 * @throws {ProviderNotAvailableError} when no adapter exists for config.ai.provider
 */
export function createProvider(config, { fetchImpl } = {}) {
  switch (config.ai.provider) {
    case 'fake':
      return createFakeProvider({ model: config.ai.model || 'fake-model' });
    case 'google':
      return createGoogleProvider({ apiKey: config.ai.apiKey, model: config.ai.model, ...(fetchImpl ? { fetchImpl } : {}) });
    case 'groq':
      return createGroqProvider({ apiKey: config.ai.apiKey, model: config.ai.model, ...(fetchImpl ? { fetchImpl } : {}) });
    default:
      throw new ProviderNotAvailableError(config.ai.provider);
  }
}
