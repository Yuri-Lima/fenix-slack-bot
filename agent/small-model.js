import Anthropic from '@anthropic-ai/sdk';
import { ANTHROPIC_CLIENT_OPTIONS } from '../integrations/http.js';

// The one way Fenix calls its small model (Claude Haiku) outside the agent: one call, no tools, for work that needs no
// reasoning (translating messages, reading the text in a shared image or PDF). Each call's tokens and cost come from
// smallModelTokens(), so every caller logs them the same way.

/** Fast, low-cost model; thinking stays off in every call. */
export const SMALL_MODEL = 'claude-haiku-5-5';
/** USD per million tokens for SMALL_MODEL (prompts of 100K tokens or fewer). */
const PRICE_PER_MTOK = { input: 0.1, output: 0.5 };

/** @type {Anthropic | null} */
let client = null;

/**
 * The Anthropic client for SMALL_MODEL, created once.
 * @returns {Anthropic}
 */
export function smallModel() {
  client ??= new Anthropic(ANTHROPIC_CLIENT_OPTIONS);
  return client;
}

/**
 * A call's tokens and cost, as the usage log keeps them. No prompt caching: these prompts are below the smallest
 * cacheable prompt.
 * @param {{ input_tokens: number, output_tokens: number }} usage - the response's usage
 * @returns {import('../utils/usage-store.js').ModelTokens}
 */
export function smallModelTokens({ input_tokens: input, output_tokens: output }) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: (input * PRICE_PER_MTOK.input + output * PRICE_PER_MTOK.output) / 1e6,
  };
}
