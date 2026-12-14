import { afterEach, expect, it, vi } from 'vitest';
import { rankPassageChoices } from './passage-inference.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['A', 1],
  ['B', null],
] as const)('checks Ollama’s choice in both orders when the second response is %s', async (second, expected) => {
  const generate = vi.fn()
    .mockResolvedValueOnce(Response.json({ response: '{"match":"B"}' }))
    .mockResolvedValueOnce(Response.json({ response: JSON.stringify({ match: second }) }));
  vi.stubGlobal('fetch', generate);
  const signal = new AbortController().signal;
  await expect(rankPassageChoices(
    { ollamaUrl: 'http://ollama.test', ollamaModel: 'qwen3:4b-instruct' },
    'The test transcript', ['First passage', 'Second passage'], signal,
  )).resolves.toBe(expected);
  expect(JSON.parse(generate.mock.calls[0][1].body).prompt).toContain('A. First passage');
  expect(JSON.parse(generate.mock.calls[1][1].body).prompt).toContain('A. Second passage');
});
