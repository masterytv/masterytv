import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_OPENAI_MODEL, getOpenAIModel, openAIChatParams, stripBoldMarkers } from './openai-model';

describe('getOpenAIModel', () => {
  const saved = process.env.OPENAI_MODEL;
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = saved;
  });

  it('defaults to gpt-6-luna', () => {
    delete process.env.OPENAI_MODEL;
    expect(getOpenAIModel()).toBe(DEFAULT_OPENAI_MODEL);
    expect(DEFAULT_OPENAI_MODEL).toBe('gpt-6-luna');
  });

  it('honours a non-blank OPENAI_MODEL override', () => {
    process.env.OPENAI_MODEL = '  gpt-6.1-terra ';
    expect(getOpenAIModel()).toBe('gpt-6.1-terra');
    process.env.OPENAI_MODEL = '   ';
    expect(getOpenAIModel()).toBe(DEFAULT_OPENAI_MODEL);
  });
});

describe('openAIChatParams', () => {
  it('never sends max_tokens; sends max_completion_tokens + reasoning_effort', () => {
    const p = openAIChatParams({ model: 'gpt-6-luna', reasoningEffort: 'low', maxTokens: 500 });
    expect(p).toEqual({ model: 'gpt-6-luna', max_completion_tokens: 500, reasoning_effort: 'low' });
    expect(p).not.toHaveProperty('max_tokens');
  });

  it('keeps temperature only at reasoning_effort "none"', () => {
    expect(openAIChatParams({ model: 'gpt-6-luna', reasoningEffort: 'none', temperature: 0.7 }).temperature).toBe(0.7);
    expect(openAIChatParams({ model: 'gpt-6-luna', reasoningEffort: 'low', temperature: 0.7 })).not.toHaveProperty('temperature');
  });

  it('drops reasoning_effort and keeps temperature for a gpt-4o rollback', () => {
    expect(openAIChatParams({ model: 'gpt-4o', reasoningEffort: 'low', temperature: 0.7 })).toEqual({
      model: 'gpt-4o',
      temperature: 0.7,
    });
  });
});

describe('stripBoldMarkers', () => {
  it('unwraps a string that is bold end to end, deep in JSON', () => {
    expect(stripBoldMarkers({ tldr: '**You build systems.**', list: ['**a**'] })).toEqual({
      tldr: 'You build systems.',
      list: ['a'],
    });
  });

  it('leaves inline markdown bold alone', () => {
    const md = 'Your **steady** side and your **restless** side.';
    expect(stripBoldMarkers(md)).toBe(md);
    expect(stripBoldMarkers('**a** and **b**')).toBe('**a** and **b**');
  });

  it('passes non-strings through', () => {
    expect(stripBoldMarkers({ n: 3, b: true, z: null })).toEqual({ n: 3, b: true, z: null });
  });
});
