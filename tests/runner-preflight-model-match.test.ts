import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { findPulledOllamaModel, normalizeOllamaModelName, runPreflight } from '../src/runner/preflight.js';

describe('normalizeOllamaModelName', () => {
  it('appends :latest to tagless names', () => {
    expect(normalizeOllamaModelName('gemma4')).toBe('gemma4:latest');
    expect(normalizeOllamaModelName('llama3')).toBe('llama3:latest');
  });

  it('keeps existing tags and digests intact', () => {
    expect(normalizeOllamaModelName('gemma4:e2b')).toBe('gemma4:e2b');
    expect(normalizeOllamaModelName('llama3:latest')).toBe('llama3:latest');
    expect(normalizeOllamaModelName('gemma4@sha256:abcdef')).toBe('gemma4@sha256:abcdef');
    expect(normalizeOllamaModelName('localhost:5000/gemma4@sha256:abcdef')).toBe('localhost:5000/gemma4@sha256:abcdef');
  });

  it('trims whitespace and fails closed on empty or trailing-colon names', () => {
    expect(normalizeOllamaModelName('  gemma4  ')).toBe('gemma4:latest');
    expect(normalizeOllamaModelName(' gemma4:e2b ')).toBe('gemma4:e2b');
    expect(normalizeOllamaModelName('')).toBe('');
    expect(normalizeOllamaModelName('   ')).toBe('');
    expect(normalizeOllamaModelName('gemma4:')).toBe('');
    expect(normalizeOllamaModelName('localhost:5000/gemma4:')).toBe('');
    expect(normalizeOllamaModelName('@sha256:abc')).toBe('');
  });

  it('does not mistake a registry port for a tag', () => {
    expect(normalizeOllamaModelName('localhost:5000/gemma4')).toBe('localhost:5000/gemma4:latest');
    expect(normalizeOllamaModelName('localhost:5000/gemma4:26b')).toBe('localhost:5000/gemma4:26b');
  });
});

describe('findPulledOllamaModel', () => {
  it('does not falsely match prefix-similar models (INFER-736 repro)', () => {
    const pulled = ['gemma4:e2b', 'qwen3.5:35b-a3b'];
    expect(findPulledOllamaModel('gemma4:26b', pulled)).toBeUndefined();
    expect(findPulledOllamaModel('qwen3:14b', pulled)).toBeUndefined();
  });

  it('matches an exact tagged name and preserves case sensitivity', () => {
    expect(findPulledOllamaModel('gemma4:e2b', ['gemma4:e2b', 'qwen3.5:35b-a3b'])).toBe('gemma4:e2b');
    expect(findPulledOllamaModel('gemma4:E2B', ['gemma4:e2b'])).toBeUndefined();
  });

  it('matches a tagless required name against a :latest entry', () => {
    expect(findPulledOllamaModel('llama3', ['llama3:latest'])).toBe('llama3:latest');
  });

  it('matches a :latest required name against a tagless entry', () => {
    expect(findPulledOllamaModel('llama3:latest', ['llama3'])).toBe('llama3');
  });

  it('does not match a tagless required name against a non-latest tag', () => {
    expect(findPulledOllamaModel('gemma4', ['gemma4:e2b'])).toBeUndefined();
  });

  it('does not match prefix-similar tags', () => {
    expect(findPulledOllamaModel('gemma4:e2b', ['gemma4:e2b-fp16'])).toBeUndefined();
    expect(findPulledOllamaModel('gemma4:e2b', ['gemma4:e2'])).toBeUndefined();
  });

  it('rejects empty, whitespace-only, or trailing-colon names fail-closed', () => {
    expect(findPulledOllamaModel('', ['', ':latest'])).toBeUndefined();
    expect(findPulledOllamaModel('   ', ['', ':latest'])).toBeUndefined();
    expect(findPulledOllamaModel(':latest', [''])).toBeUndefined();
    expect(findPulledOllamaModel('gemma4:', ['gemma4:', 'gemma4:latest'])).toBeUndefined();
  });

  it('handles registry hosts with ports', () => {
    expect(findPulledOllamaModel('localhost:5000/gemma4', ['localhost:5000/gemma4:latest'])).toBe(
      'localhost:5000/gemma4:latest',
    );
    expect(findPulledOllamaModel('localhost:5000/gemma4', ['localhost:5000/gemma4:26b'])).toBeUndefined();
    expect(findPulledOllamaModel('localhost:5000/gemma4:26b', ['localhost:5000/gemma4:26b'])).toBe(
      'localhost:5000/gemma4:26b',
    );
  });

  it('returns undefined for an empty pulled list', () => {
    expect(findPulledOllamaModel('gemma4:e2b', [])).toBeUndefined();
  });
});

describe('runPreflight Ollama model pull check integration (INFER-736)', () => {
  let server: Server;
  let prevOllamaUrl: string | undefined;
  let prevMaxLoaded: string | undefined;
  let prevNumParallel: string | undefined;

  beforeAll(async () => {
    prevOllamaUrl = process.env['OLLAMA_BASE_URL'];
    prevMaxLoaded = process.env['OLLAMA_MAX_LOADED_MODELS'];
    prevNumParallel = process.env['OLLAMA_NUM_PARALLEL'];

    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/version') {
        res.end(JSON.stringify({ version: '0.20.2' }));
      } else if (req.url === '/api/ps') {
        res.end(JSON.stringify({ models: [] }));
      } else if (req.url === '/api/tags') {
        res.end(
          JSON.stringify({
            models: [
              { name: 'gemma4:e2b' },
              { name: 'qwen3.5:35b-a3b' },
              { name: 'llama3:latest' },
            ],
          }),
        );
      } else {
        res.end(JSON.stringify({}));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    process.env['OLLAMA_BASE_URL'] = `http://127.0.0.1:${addr.port}`;
    process.env['OLLAMA_MAX_LOADED_MODELS'] = '1';
    process.env['OLLAMA_NUM_PARALLEL'] = '1';
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevOllamaUrl === undefined) delete process.env['OLLAMA_BASE_URL'];
    else process.env['OLLAMA_BASE_URL'] = prevOllamaUrl;
    if (prevMaxLoaded === undefined) delete process.env['OLLAMA_MAX_LOADED_MODELS'];
    else process.env['OLLAMA_MAX_LOADED_MODELS'] = prevMaxLoaded;
    if (prevNumParallel === undefined) delete process.env['OLLAMA_NUM_PARALLEL'];
    else process.env['OLLAMA_NUM_PARALLEL'] = prevNumParallel;
  });

  it('fails missing tags with pull hints and passes exact / :latest matches naming the pulled model', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const missingRes = await runPreflight({
        requiredModelNames: ['gemma4:26b', 'qwen3:14b'],
      });
      expect(missingRes.passed).toBe(false);
      expect(missingRes.checks).toContainEqual({
        name: 'Model pulled: gemma4:26b',
        pass: false,
        message: 'Not found in local library',
        hint: 'Pull it: ollama pull gemma4:26b',
      });
      expect(missingRes.checks).toContainEqual({
        name: 'Model pulled: qwen3:14b',
        pass: false,
        message: 'Not found in local library',
        hint: 'Pull it: ollama pull qwen3:14b',
      });

      const foundRes = await runPreflight({
        requiredModelNames: ['gemma4:e2b', 'llama3'],
      });
      expect(foundRes.passed).toBe(true);
      expect(foundRes.checks).toContainEqual({
        name: 'Model pulled: gemma4:e2b',
        pass: true,
        message: 'Found: gemma4:e2b',
        hint: undefined,
      });
      expect(foundRes.checks).toContainEqual({
        name: 'Model pulled: llama3',
        pass: true,
        message: 'Found: llama3:latest',
        hint: undefined,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
