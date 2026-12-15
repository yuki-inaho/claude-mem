// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import {
  OpenAICompatProvider,
  resolveOpenAICompatConfig,
  type OpenAICompatConfig,
} from '../../src/services/worker/OpenAICompatProvider.js';
import { anonymousSessionId } from '../../src/services/worker/OpenAICompatibleProvider.js';
import { resetFailoverTargetCooldownsForTesting } from '../../src/services/worker/openai-compat-failover.js';
import { resetKeyPoolStateForTesting } from '../../src/shared/api-key-pool.js';
import { QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS, RATE_LIMIT_RECHECK_COOLDOWN_MS } from '../../src/shared/quota-cooldown.js';

// Ollama Cloud called directly with an API key, as a preset of the openai-compatible provider.

const OLLAMA_URL = 'https://ollama.com/v1/chat/completions';
const GO_URL = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

const ENV: Record<string, string> = {
  CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'ollama-cloud',
  CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: '',
  CLAUDE_MEM_OPENAI_COMPAT_MODEL: '',
  CLAUDE_MEM_OPENAI_COMPAT_REASONING: '',
  CLAUDE_MEM_OPENAI_COMPAT_REASONING_EFFORT: '',
  CLAUDE_MEM_OPENAI_COMPAT_EXTRA_BODY: '',
  CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fixture-ollama-key',
  CLAUDE_MEM_OPENAI_COMPAT_API_KEYS: '',
  CLAUDE_MEM_OPENAI_COMPAT_PROFILES: '',
  CLAUDE_MEM_OPENAI_COMPAT_PRIMARY_PROFILE: '',
  CLAUDE_MEM_OPENAI_COMPAT_FALLBACK_PROFILE: '',
};

interface SentRequest { url: string; headers: Record<string, string>; body: Record<string, unknown> }
interface QueryableProvider {
  getConfig(): OpenAICompatConfig;
  query(history: unknown[], config: unknown, signal?: unknown, timeoutMs?: unknown, budget?: unknown, label?: unknown): Promise<{ content: string }>;
}

describe('Ollama Cloud preset', () => {
  const saved: Record<string, string | undefined> = {};
  let sent: SentRequest[];
  let reply: (url: string) => Response;
  let fetchSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    for (const [key, value] of Object.entries(ENV)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    resetFailoverTargetCooldownsForTesting();
    resetKeyPoolStateForTesting();
    sent = [];
    reply = () => Response.json({ choices: [{ message: { content: 'ok' } }] });
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body ?? '{}')) });
      return reply(url);
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    setSystemTime();
    resetFailoverTargetCooldownsForTesting();
    resetKeyPoolStateForTesting();
    for (const key of Object.keys(ENV)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const newProvider = () => new OpenAICompatProvider({} as never, {} as never) as unknown as QueryableProvider;
  const observe = (provider: QueryableProvider, config: OpenAICompatConfig) => provider.query(
    [{ role: 'user', content: 'observe' }], config, undefined, undefined, undefined,
    { kind: 'observation', sessionId: anonymousSessionId('session-a') },
  );

  it('asks Ollama Cloud to skip thinking in the shape it understands', async () => {
    // Ollama maps reasoning_effort "none" to thinking off; `reasoning: { enabled: false }` is not a field it reads.
    await observe(newProvider(), resolveOpenAICompatConfig());
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(OLLAMA_URL);
    expect(sent[0].headers.Authorization).toBe('Bearer fixture-ollama-key');
    expect(sent[0].body.reasoning_effort).toBe('none');
    expect(sent[0].body.reasoning).toBeUndefined();
  });

  it('hands a spent plan over to OpenCode Go, and stays there until the quota window ends', async () => {
    process.env.CLAUDE_MEM_OPENAI_COMPAT_API_KEYS = 'fixture-go-key';
    process.env.CLAUDE_MEM_OPENAI_COMPAT_PROFILES = JSON.stringify({
      'ollama-cloud': { preset: 'ollama-cloud', keyIndexes: [0] },
      'opencode-go': { preset: 'opencode-go', model: 'deepseek-v4.1-flash', keyIndexes: [1] },
    });
    process.env.CLAUDE_MEM_OPENAI_COMPAT_PRIMARY_PROFILE = 'ollama-cloud';
    process.env.CLAUDE_MEM_OPENAI_COMPAT_FALLBACK_PROFILE = 'opencode-go';
    reply = (url) => url === OLLAMA_URL
      ? Response.json({ error: { message: 'you (someone) have reached your monthly usage limit, add usage credits: https://ollama.com/settings', type: 'api_error' } }, { status: 429 })
      : Response.json({ choices: [{ message: { content: 'from-go' } }] });

    const provider = newProvider();
    const start = Date.now();
    expect((await observe(provider, provider.getConfig())).content).toBe('from-go');

    // One request each, and each vendor only ever sees the key it issued.
    expect(sent.map(({ url, headers }) => [url, headers.Authorization])).toEqual([
      [OLLAMA_URL, 'Bearer fixture-ollama-key'],
      [GO_URL, 'Bearer fixture-go-key'],
    ]);
    expect(sent[1].headers['x-opencode-session']).toBe(anonymousSessionId('session-a'));
    expect(sent[1].body).toMatchObject({ model: 'deepseek-v4.1-flash', reasoning_effort: 'none' });

    // A spent plan is not a throttle: past the throttle window Ollama is still left alone.
    setSystemTime(new Date(start + RATE_LIMIT_RECHECK_COOLDOWN_MS + 60_000));
    await observe(provider, provider.getConfig());
    expect(sent.slice(2).map(({ url }) => url)).toEqual([GO_URL]);

    setSystemTime(new Date(start + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 60_000));
    expect(provider.getConfig().apiUrl).toBe(OLLAMA_URL);
  });
});
