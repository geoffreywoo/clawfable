import { afterEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = [
  'AI_MODEL_POLICY',
  'OPENAI_API_KEY',
  'OPENAI_REASONING_EFFORT',
  'OPENAI_REASONING_EFFORT_IDEA_GENERATION',
  'OPENAI_REASONING_EFFORT_TWEET_WRITING',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_THINKING_LEVEL',
  'ASTRA_CREATIVE_ROLLOUT',
  'ASTRA_LEARNING_ROLLOUT',
] as const;

const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock('openai');
  vi.doUnmock('@anthropic-ai/sdk');
  vi.resetModules();
  restoreEnv();
});

async function loadDefaultRouter() {
  vi.resetModules();
  for (const key of ENV_KEYS) delete process.env[key];
  const module = await import('@/lib/ai');
  restoreEnv();
  return module;
}

function mockOpenAiResponse(request: any, response: any) {
  if (!request.stream || response?.[Symbol.asyncIterator]) return response;
  return (async function* () {
    const status = response.status || 'completed';
    yield { type: 'response.created', response: { ...response, id: response.id || 'resp-mock', status, output: [] } };
    if (['completed', 'incomplete', 'failed'].includes(status)) {
      yield { type: `response.${status}`, response: { ...response, id: response.id || 'resp-mock', status } };
    }
  })();
}

type TextCreateMock = ReturnType<typeof vi.fn<(...args: any[]) => any>>;

async function loadGeneratorWithOpenAiMock(create: TextCreateMock) {
  vi.resetModules();
  vi.doMock('openai', () => ({
    default: vi.fn(function OpenAiMock() {
      return {
        responses: { create: async (request, options) => mockOpenAiResponse(request, await create(request, options)) },
      };
    }),
  }));
  process.env.OPENAI_API_KEY = 'test-key';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  return import('@/lib/ai');
}

async function loadGeneratorWithAiMocks(
  openAiCreate: TextCreateMock,
  anthropicCreate: TextCreateMock,
) {
  vi.resetModules();
  vi.doMock('openai', () => ({
    default: vi.fn(function OpenAiMock() {
      return {
        responses: { create: async (request, options) => mockOpenAiResponse(request, await openAiCreate(request, options)) },
      };
    }),
  }));
  vi.doMock('@anthropic-ai/sdk', () => ({
    default: vi.fn(function AnthropicMock() {
      return {
        messages: { create: anthropicCreate },
      };
    }),
  }));
  process.env.OPENAI_API_KEY = 'openai-test-key';
  process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  return import('@/lib/ai');
}

describe('AI call audit corrections', () => {
  it('records transport error classes and cause codes without leaking messages', async () => {
    class APIConnectionError extends Error {}
    const create = vi.fn().mockRejectedValueOnce(Object.assign(new APIConnectionError('PRIVATE provider request'), {
      cause: Object.assign(new TypeError('PRIVATE socket details'), { code: 'ECONNRESET' }),
    })).mockResolvedValue({ status: 'completed', output_text: 'finished' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const result = await generateText({ task: 'tweet_writing', system: 'write', prompt: 'PRIVATE source', maxTokens: 100 });
      expect(result.fallbackAttempts[0]).toMatchObject({ statusCode: null, errorType: 'APIConnectionError:ECONNRESET' });
      expect(JSON.stringify(info.mock.calls)).toContain('APIConnectionError:ECONNRESET');
      expect(JSON.stringify(info.mock.calls)).not.toContain('PRIVATE');
    } finally { info.mockRestore(); }
  });
  it('honors an explicit primary before task defaults and records both attempts', async () => {
    const openAi = vi.fn().mockResolvedValue({status:'completed', model:'gpt-5.6-sol', output_text:'done', usage:{input_tokens:10,output_tokens:2}});
    const anthropic = vi.fn().mockRejectedValue(Object.assign(new Error('unavailable'), {status:503}));
    const {generateText} = await loadGeneratorWithAiMocks(openAi, anthropic);
    const result = await generateText({task:'tweet_writing', modelChain:[{provider:'anthropic',model:'claude-sonnet-4-6'}], system:'secret instruction',prompt:'secret source',maxTokens:100});
    expect(result.requestedModel).toBe('claude-sonnet-4-6');
    expect(result.model).toBe('gpt-5.6');
    expect(result.fallbackAttempts).toEqual([expect.objectContaining({model:'claude-sonnet-4-6',reason:'provider_error',statusCode:503})]);
    expect(anthropic).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({maxRetries:0}));
    expect(openAi).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({maxRetries:0}));
  });

  it.each(['pause_turn','tool_use','refusal'])('does not accept Anthropic %s text as finished copy', async stop_reason => {
    const openAi=vi.fn().mockResolvedValue({status:'completed',output_text:'finished'});
    const anthropic=vi.fn().mockResolvedValue({content:[{type:'text',text:'partial response'}],stop_reason});
    const {generateText}=await loadGeneratorWithAiMocks(openAi,anthropic);
    const result=await generateText({task:'tweet_writing',modelChain:[{provider:'anthropic',model:'claude-sonnet-4-6'}],system:'write',prompt:'test',maxTokens:100});
    expect(result.text).toBe('finished');
    expect(result.fallbackAttempts[0]).toMatchObject({reason:'incomplete',stopReason:stop_reason});
  });

  it('logs every learning call with model identity, cost completeness and no copy or prompts', async () => {
    const create=vi.fn().mockResolvedValue({status:'completed',model:'gpt-5.6-sol',output_text:'PRIVATE COPY',usage:{input_tokens:20,output_tokens:10}});
    const {generateText}=await loadGeneratorWithOpenAiMock(create);
    const log=vi.spyOn(console,'info').mockImplementation(()=>{});
    try {
      await generateText({task:'learning',modelChain:[{provider:'openai',model:'gpt-5.6'}],system:'PRIVATE SYSTEM',prompt:'PRIVATE SOURCE',maxTokens:100});
      expect(log).toHaveBeenCalledOnce();
      const record=JSON.parse(log.mock.calls[0][1] as string);
      expect(record).toMatchObject({task:'learning',requestedModel:'gpt-5.6',providerModel:'gpt-5.6-sol',succeeded:true,inputTokens:20,outputTokens:10,unknownCostAttempts:0});
      expect(record.knownEstimatedCostUsd).toBeGreaterThan(0);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE|test-key/);
    } finally { log.mockRestore(); }
  });

  it('routes Geoffrey learning to Astra independently of the writing pilot with an explicit rollback', async () => {
    const {resolvePublishingV2ModelStacks,getModelChainForTask}=await loadDefaultRouter();
    delete process.env.ASTRA_CREATIVE_ROLLOUT;
    delete process.env.ASTRA_LEARNING_ROLLOUT;
    const assignment=resolvePublishingV2ModelStacks('@GeoffWoo');
    expect(assignment.activeStack).toBe('publishing_v2_gpt_control');
    expect(getModelChainForTask('learning',assignment.learningStack)[0].model).toBe('gpt-6-astra');
    expect(resolvePublishingV2ModelStacks('someone-else').learningStack).toBe('publishing_v2_quality');
    process.env.ASTRA_LEARNING_ROLLOUT='off';
    expect(resolvePublishingV2ModelStacks('geoffwoo').learningStack).toBe('publishing_v2_gpt_control');
  });
});

describe('AI model routing', () => {
  it('uses GPT-5.6 first for copy generation with GPT-5.5 and Anthropic fallbacks', async () => {
    const { getModelChainForTask } = await loadDefaultRouter();

    expect(getModelChainForTask('tweet_generation')).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('creative_variant')).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('idea_generation')).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      { provider: 'openai', model: 'gpt-5.5' },
    ]);
    expect(getModelChainForTask('tweet_writing')).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      { provider: 'openai', model: 'gpt-5.5' },
    ]);
  });

  it('uses GPT-5.5 first for cheaper and fast task routes too', async () => {
    const { getModelChainForTask } = await loadDefaultRouter();

    expect(getModelChainForTask('bulk_judgment')).toEqual([
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('classification')).toEqual([
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
  });

  it('uses GPT-5.5 first for exceptional passes', async () => {
    const { getModelChainForTask } = await loadDefaultRouter();

    expect(getModelChainForTask('exceptional')).toEqual([
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
  });

  it('routes the previously fast-tier tasks through the same quality chain', async () => {
    const {
      PUBLISHING_V2_CONTROL_MODEL_STACK,
      getModelChainForTask,
    } = await loadDefaultRouter();

    const qualityChain = [
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ];
    // delete-intent, soul-generation style extraction, and research enrichment
    // used to ask for a cheap tier that never existed in the configured chains.
    expect(getModelChainForTask('classification')).toEqual(qualityChain);
    expect(getModelChainForTask('source_enrichment')).toEqual(qualityChain);
    expect(getModelChainForTask('default_quality')).toEqual(qualityChain);

    // The second positional argument is the model stack, not a tier.
    expect(getModelChainForTask('tweet_writing', PUBLISHING_V2_CONTROL_MODEL_STACK)).toEqual([
      { provider: 'anthropic', model: 'claude-fable-5' },
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
  });

  it('keeps GPT-5.6 judgment while isolating Fable and GPT writer stacks', async () => {
    const {
      PUBLISHING_V2_CONTROL_MODEL_STACK,
      PUBLISHING_V2_MODEL_STACK,
      getModelChainForTask,
    } = await loadDefaultRouter();

    expect(PUBLISHING_V2_CONTROL_MODEL_STACK).toBe('publishing_v2_fable_control');
    expect(getModelChainForTask('tweet_generation', PUBLISHING_V2_MODEL_STACK)).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'anthropic', model: 'claude-fable-5' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('final_judgment', PUBLISHING_V2_MODEL_STACK)).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('idea_generation', PUBLISHING_V2_MODEL_STACK)[0]).toEqual({
      provider: 'openai',
      model: 'gpt-5.6',
    });
    expect(getModelChainForTask('idea_judgment', PUBLISHING_V2_MODEL_STACK)[0]).toEqual({
      provider: 'openai',
      model: 'gpt-5.6',
    });
    expect(getModelChainForTask('tweet_writing', PUBLISHING_V2_CONTROL_MODEL_STACK)).toEqual([
      { provider: 'anthropic', model: 'claude-fable-5' },
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('copy_judgment', PUBLISHING_V2_CONTROL_MODEL_STACK)).toEqual(
      getModelChainForTask('copy_judgment', PUBLISHING_V2_MODEL_STACK),
    );
    expect(getModelChainForTask('tweet_writing', 'publishing_v2_fable_control')).toEqual([
      { provider: 'anthropic', model: 'claude-fable-5' },
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(getModelChainForTask('tweet_writing', 'publishing_v2_gpt_control')).toEqual([
      { provider: 'openai', model: 'gpt-5.6' },
      { provider: 'anthropic', model: 'claude-fable-5' },
      { provider: 'openai', model: 'gpt-5.5' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
  });

  it('uses GPT for Geoffrey copy after the matched Fable control audit', async () => {
    const {
      getModelChainForTask,
      resolvePublishingV2ModelStacks,
    } = await loadDefaultRouter();

    const current = resolvePublishingV2ModelStacks('@geoffwoo');
    const legacyHandle = resolvePublishingV2ModelStacks('geoffreywoo');
    const generic = resolvePublishingV2ModelStacks('another-founder');

    expect(current).toEqual({
      activeStack: 'publishing_v2_gpt_control',
      learningStack: 'publishing_v2_astra',
      shadowStack: 'publishing_v2_fable_control',
      reason: 'geoffrey_gpt_independent_native_variants_with_surgical_rescue',
    });
    expect(legacyHandle).toEqual(current);
    expect(generic).toEqual({
      activeStack: 'publishing_v2_quality',
      learningStack: 'publishing_v2_quality',
      shadowStack: 'publishing_v2_fable_control',
      reason: 'default_gpt_primary',
    });
    expect(getModelChainForTask('tweet_writing', current.activeStack)[0]).toEqual({
      provider: 'openai',
      model: 'gpt-5.6',
    });
    expect(getModelChainForTask('copy_judgment', current.activeStack)[0]).toEqual({
      provider: 'openai',
      model: 'gpt-5.6',
    });
    expect(getModelChainForTask('tweet_writing', current.shadowStack)[0]).toEqual({
      provider: 'anthropic',
      model: 'claude-fable-5',
    });
  });

  it('dispatches active V2 copy to GPT-5.6 before provider failover', async () => {
    const openAiCreate = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: '{"drafts":[]}' }] }],
    });
    const anthropicCreate = vi.fn();
    const {
      PUBLISHING_V2_MODEL_STACK,
      generateText,
    } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);
    const jsonSchema = {
      type: 'object',
      properties: { drafts: { type: 'array' } },
      required: ['drafts'],
    };

    const result = await generateText({
      task: 'tweet_generation',
      modelStack: PUBLISHING_V2_MODEL_STACK,
      system: 'Write one post.',
      prompt: 'probe',
      maxTokens: 64,
      temperature: 0.8,
      jsonSchema,
    });

    expect(openAiCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.6',
      text: { format: { type: 'json_schema', name: 'tweet_generation_response', strict: true, schema: jsonSchema } },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(anthropicCreate).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({
      text: '{"drafts":[]}',
      provider: 'openai',
      model: 'gpt-5.6',
    }));
  });

  it('defaults GPT-5 point-release Responses calls to no reasoning', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.5' }],
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.5',
      reasoning: { effort: 'none' },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('forwards structured output schemas to OpenAI fallbacks', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: '{"drafts":[]}' }] }],
    });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const jsonSchema = {
      type: 'object',
      properties: { drafts: { type: 'array' } },
      required: ['drafts'],
    };

    await generateText({
      task: 'tweet_writing',
      modelChain: [{ provider: 'openai', model: 'gpt-5.6' }],
      system: 'Return drafts.',
      prompt: 'probe',
      maxTokens: 64,
      jsonSchema,
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      text: {
        format: {
          type: 'json_schema',
          name: 'tweet_writing_response',
          schema: jsonSchema,
          strict: true,
        },
      },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('allows explicit OpenAI reasoning effort overrides', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    process.env.OPENAI_REASONING_EFFORT = 'high';
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.5' }],
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.5',
      reasoning: { effort: 'high' },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('allows per-request OpenAI reasoning overrides', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    process.env.OPENAI_REASONING_EFFORT = 'high';
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.5' }],
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
      openAiReasoningEffort: 'minimal',
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.5',
      reasoning: { effort: 'minimal' },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('allows task-scoped OpenAI reasoning effort overrides', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    process.env.OPENAI_REASONING_EFFORT = 'low';
    process.env.OPENAI_REASONING_EFFORT_TWEET_WRITING = 'high';
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.5' }],
      task: 'tweet_writing',
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.5',
      reasoning: { effort: 'high' },
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('omits unsupported reasoning efforts instead of sending invalid model parameters', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    process.env.OPENAI_REASONING_EFFORT = 'none';
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5' }],
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(create).toHaveBeenCalledWith(expect.not.objectContaining({
      reasoning: expect.anything(),
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('does not send reasoning settings to non-reasoning OpenAI models', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    process.env.OPENAI_REASONING_EFFORT = 'high';
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-4o' }],
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(create).toHaveBeenCalledWith(expect.not.objectContaining({
      reasoning: expect.anything(),
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('honors a task-scoped explicit Anthropic primary', async () => {
    const anthropicCreate = vi.fn().mockResolvedValue({content:[{type:'text',text:'explicit primary'}],stop_reason:'end_turn'});
    const openAiCreate = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'openai ok' }] }],
    });
    const { generateText, PUBLISHING_V2_MODEL_STACK } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    const result = await generateText({
      task: 'reply_generation',
      modelChain: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      system: 'Return exactly: openai ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(anthropicCreate).toHaveBeenCalledOnce();
    expect(openAiCreate).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({
      text: 'explicit primary',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    }));
  });

  it('falls back to Anthropic only when OpenAI fails', async () => {
    const openAiCreate = vi.fn().mockRejectedValue(new Error('OpenAI temporarily unavailable'));
    const anthropicCreate = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'anthropic ok' }],
      stop_reason: 'end_turn',
    });
    const { generateText } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    const result = await generateText({
      task: 'reply_generation',
      system: 'Return exactly: anthropic ok',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(openAiCreate).toHaveBeenCalledTimes(1);
    expect(anthropicCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-sonnet-4-6',
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(result).toEqual(expect.objectContaining({
      text: 'anthropic ok',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    }));
  });

  it('falls back from GPT-5.6 copy generation to GPT-5.5 before Anthropic', async () => {
    const openAiCreate = vi.fn()
      .mockRejectedValueOnce(new Error('GPT-5.6 preview unavailable'))
      .mockResolvedValueOnce({
        status: 'completed',
        output: [{ content: [{ type: 'output_text', text: 'gpt-5.5 fallback ok' }] }],
      });
    const anthropicCreate = vi.fn();
    const { generateText } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    const result = await generateText({
      task: 'tweet_generation',
      system: 'Return the requested copy.',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(openAiCreate).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: 'gpt-5.6' }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(openAiCreate).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'gpt-5.5' }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(anthropicCreate).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({
      text: 'gpt-5.5 fallback ok',
      provider: 'openai',
      model: 'gpt-5.5',
      fallbackAttempts: [{
        provider: 'openai',
        model: 'gpt-5.6',
        reason: 'provider_error',
        stopReason: null,
        statusCode: null,
        errorType: 'Error',
        inputTokens: null,
        outputTokens: null,
        estimatedCostUsd: null,
        durationMs: expect.any(Number),
      }],
    }));
  });

  it('records an empty Fable-control response before using V2 OpenAI failover', async () => {
    const openAiCreate = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'fallback copy' }] }],
    });
    const anthropicCreate = vi.fn().mockResolvedValue({
      content: [{ type: 'thinking', thinking: '' }],
      stop_reason: 'max_tokens',
    });
    const {
      PUBLISHING_V2_MODEL_STACK,
      generateText,
    } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    const result = await generateText({
      task: 'tweet_generation',
      modelStack: 'publishing_v2_fable_control',
      system: 'Write one post.',
      prompt: 'probe',
      maxTokens: 64,
    });

    expect(result).toEqual(expect.objectContaining({
      provider: 'openai',
      model: 'gpt-5.6',
      fallbackAttempts: [{
        provider: 'anthropic',
        model: 'claude-fable-5',
        reason: 'empty_text',
        stopReason: 'max_tokens',
        statusCode: null,
        errorType: null,
        inputTokens: null,
        outputTokens: null,
        estimatedCostUsd: null,
        durationMs: expect.any(Number),
      }],
    }));
  });

  it('preserves every attempted provider when the full model chain fails', async () => {
    const openAiCreate = vi.fn().mockRejectedValue(new Error('openai unavailable'));
    const anthropicCreate = vi.fn().mockRejectedValue(new Error('anthropic unavailable'));
    const { generateText, PUBLISHING_V2_MODEL_STACK } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    await expect(generateText({
      task: 'final_judgment',
      modelStack: PUBLISHING_V2_MODEL_STACK,
      system: 'Judge one draft.',
      prompt: 'probe',
      maxTokens: 64,
    })).rejects.toMatchObject({
      fallbackAttempts: [
        expect.objectContaining({ provider: 'openai', model: 'gpt-5.6', reason: 'provider_error' }),
        expect.objectContaining({ provider: 'openai', model: 'gpt-5.5', reason: 'provider_error' }),
        expect.objectContaining({ provider: 'anthropic', model: 'claude-sonnet-4-6', reason: 'provider_error' }),
      ],
    });
  });

  it('gives the primary model the full stage deadline instead of dividing it across fallbacks', async () => {
    const openAiCreate = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'unexpected fallback' }] }],
    });
    const anthropicCreate = vi.fn(() => new Promise((resolve) => {
      setTimeout(() => resolve({
        content: [{ type: 'text', text: 'primary completed' }],
      model: 'claude-fable-5-20260901',
        stop_reason: 'end_turn',
      }), 60);
    }));
    const {
      PUBLISHING_V2_MODEL_STACK,
      generateText,
    } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    const result = await generateText({
      task: 'tweet_writing',
      modelStack: 'publishing_v2_fable_control',
      system: 'Return the requested draft.',
      prompt: 'probe',
      maxTokens: 64,
      timeoutMs: 100,
    });

    expect(result).toEqual(expect.objectContaining({
      text: 'primary completed',
      provider: 'anthropic',
      model: 'claude-fable-5',
      providerModel: 'claude-fable-5-20260901',
    }));
    expect(anthropicCreate).toHaveBeenCalledWith(expect.objectContaining({
      output_config: expect.objectContaining({ effort: 'medium' }),
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(openAiCreate).not.toHaveBeenCalled();
  });

  it('aborts an in-flight provider request when its generation deadline expires', async () => {
    let signal: AbortSignal | null = null;
    const create = vi.fn((_request, options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      signal = options.signal || null;
      options.signal?.addEventListener('abort', () => reject(new Error('provider request aborted')), { once: true });
    }));
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await expect(generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.5' }],
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
      timeoutMs: 20,
    })).rejects.toMatchObject({
      name: 'AiGenerationTimeoutError',
      fallbackAttempts: [expect.objectContaining({
        provider: 'openai',
        model: 'gpt-5.5',
        reason: 'timeout',
      })],
    });

    expect(create).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
  });
});

describe('provider request hygiene', () => {
  it('strips schema keywords the Anthropic structured-output grammar rejects', async () => {
    const openAiCreate = vi.fn();
    const anthropicCreate = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: '{"content":"ok"}' }],
      stop_reason: 'end_turn',
    });
    const { generateText } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    await generateText({
      modelChain: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
      system: 'Return JSON.',
      prompt: 'probe',
      maxTokens: 64,
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: { content: { type: 'string', maxLength: 280 } },
      },
    });

    expect(anthropicCreate).toHaveBeenCalledTimes(1);
    const request = anthropicCreate.mock.calls[0][0];
    const schema = request.output_config.format.schema;
    expect(request.output_config.format.type).toBe('json_schema');
    expect(schema.properties.content).not.toHaveProperty('maxLength');
    expect(schema.properties.content.type).toBe('string');
    expect(String(schema.properties.content.description || '')).toContain('280');
    expect(openAiCreate).not.toHaveBeenCalled();
  });

  it('drops temperature when a reasoning effort is configured for GPT-5 models', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    process.env.OPENAI_REASONING_EFFORT = 'high';
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.6' }],
      task: 'tweet_writing',
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
      temperature: 0.8,
    });

    const request = create.mock.calls[0][0];
    expect(request.reasoning).toEqual({ effort: 'high' });
    expect(request).not.toHaveProperty('temperature');
  });

  it('keeps temperature when GPT-5 reasoning is off', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    delete process.env.OPENAI_REASONING_EFFORT;
    const { generateText } = await loadGeneratorWithOpenAiMock(create);

    await generateText({
      modelChain: [{ provider: 'openai', model: 'gpt-5.6' }],
      task: 'tweet_writing',
      system: 'Return exactly: ok',
      prompt: 'probe',
      maxTokens: 64,
      temperature: 0.8,
    });

    expect(create.mock.calls[0][0]).toEqual(expect.objectContaining({
      reasoning: { effort: 'none' },
      temperature: 0.8,
    }));
  });

  it('gives Fable enough max_tokens to think and still return copy', async () => {
    const openAiCreate = vi.fn();
    const anthropicCreate = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'draft' }],
      stop_reason: 'end_turn',
    });
    const { generateText } = await loadGeneratorWithAiMocks(openAiCreate, anthropicCreate);

    await generateText({
      task: 'tweet_writing',
      modelStack: 'publishing_v2_fable_control',
      system: 'Write one draft.',
      prompt: 'probe',
      maxTokens: 600,
    });

    expect(anthropicCreate.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(4000);
    expect(anthropicCreate.mock.calls[0][0]).not.toHaveProperty('temperature');
  });
});

describe('Astra creative pilot', () => {
  const astraResponse = (id: string, status = 'completed', text = 'Complete copy.') => ({
    id, object: 'response', status, model: 'gpt-6-astra',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
    usage: { input_tokens: 100, output_tokens: 80, input_tokens_details: { cached_tokens: 20 }, output_tokens_details: { reasoning_tokens: 60 } },
  });

  it('reads real SDK SSE events but accepts only the completed response and its final usage', async () => {
    const { default: ActualOpenAI } = await vi.importActual<typeof import('openai')>('openai');
    const final = astraResponse('resp-sse');
    const events = [
      { type: 'response.created', response: { ...final, status: 'in_progress', output: [], usage: null } },
      { type: 'response.in_progress', response: { ...final, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_text.delta', delta: 'PARTIAL COPY MUST NOT BE RETURNED' },
      { type: 'response.completed', response: final },
    ];
    const fetch = vi.fn(async (_url: unknown, options: RequestInit) => {
      const request = JSON.parse(String(options.body));
      expect(request).toMatchObject({ model: 'gpt-6-astra', stream: true, reasoning: { effort: 'high' }, max_output_tokens: 8192,
        text: { format: { type: 'json_schema', strict: true } } });
      expect(request).not.toHaveProperty('store');
      expect(request).not.toHaveProperty('background');
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    });
    vi.resetModules();
    vi.doMock('openai', () => ({ default: vi.fn(function OpenAIWithOfflineTransport(options) { return new ActualOpenAI({ ...options, fetch }); }) }));
    process.env.OPENAI_API_KEY = 'offline-test-key';
    const { generateText } = await import('@/lib/ai');
    const result = await generateText({ task: 'idea_generation', modelStack: 'publishing_v2_astra', system: 'Return JSON.', prompt: 'Offline.',
      jsonSchema: { type: 'object', properties: {}, required: [], additionalProperties: false }, maxTokens: 2200, timeoutMs: 1000 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ text: 'Complete copy.', stopReason: 'end_turn', providerModel: 'gpt-6-astra', inputTokens: 100,
      outputTokens: 80, cachedInputTokens: 20, reasoningTokens: 60, responseProgress: { responseId: 'resp-sse', providerModel: 'gpt-6-astra',
        status: 'completed', eventCount: 4, firstEventMs: expect.any(Number), firstOutputMs: expect.any(Number), lastEventMs: expect.any(Number) } });
  });

  it.each(['incomplete', 'failed'])('rejects streamed terminal %s despite complete-looking partial text', async status => {
    const response = { ...astraResponse('resp-unfinished', status), ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}) };
    const create = vi.fn().mockResolvedValueOnce((async function* () {
      yield { type: 'response.created', response: { ...response, status: 'in_progress' } };
      yield { type: 'response.output_text.delta', delta: 'Looks complete.' };
      yield { type: `response.${status}`, response };
    })()).mockResolvedValueOnce({ status: 'completed', output_text: 'Explicit fallback.' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const result = await generateText({ task: 'idea_generation', modelStack: 'publishing_v2_astra', system: 'Write.', prompt: 'Test.', maxTokens: 500 });
    expect(result.text).toBe('Explicit fallback.');
    expect(result.fallbackAttempts[0]).toMatchObject({ reason: 'incomplete', inputTokens: 100, outputTokens: 80,
      stopReason: status === 'incomplete' ? 'max_tokens' : 'failed', responseProgress: { responseId: 'resp-unfinished', status, eventCount: 3 } });
  });

  it.each(['error_event', 'premature_eof', 'status_mismatch'])('fails closed on %s without accepting streamed deltas', async scenario => {
    const create = vi.fn().mockResolvedValue((async function* () {
      yield { type: 'response.created', response: astraResponse('resp-broken', 'in_progress') };
      yield { type: 'response.output_text.delta', delta: 'Partial looks valid.' };
      if (scenario === 'error_event') yield { type: 'error', code: 'server_error', message: 'Raw provider message is not copied.' };
      if (scenario === 'status_mismatch') yield { type: 'response.completed', response: astraResponse('resp-broken', 'in_progress') };
    })());
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const errorType = scenario === 'error_event' ? 'server_error' : scenario === 'status_mismatch' ? 'OPENAI_STREAM_STATUS_MISMATCH' : 'OPENAI_STREAM_INCOMPLETE';
    await expect(generateText({ modelChain: [{ provider: 'openai', model: 'gpt-6-astra' }], system: 'Write.', prompt: 'Test.', maxTokens: 500 }))
      .rejects.toMatchObject({ responseProgress: { responseId: 'resp-broken', providerModel: 'gpt-6-astra', firstOutputMs: expect.any(Number) },
        fallbackAttempts: [{ reason: 'provider_error', errorType, inputTokens: null, outputTokens: null }] });
    expect(create).toHaveBeenCalledOnce();
  });

  it('aborts a live Astra stream at the existing deadline and preserves server progress', async () => {
    let signal: AbortSignal | undefined;
    const create = vi.fn((_request, options) => {
      signal = options.signal;
      return (async function* () {
        yield { type: 'response.created', response: astraResponse('resp-timeout', 'in_progress') };
        yield { type: 'response.output_text.delta', delta: 'Never accept this partial copy.' };
        await new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('stream aborted')), { once: true }));
      })();
    });
    await loadGeneratorWithOpenAiMock(create);
    const { trackedGenerate } = await import('@/lib/generation-v2');
    const calls: import('@/lib/types').GenerationModelCallTrace[] = [];
    await expect(trackedGenerate('idea_generation', { modelChain: [{ provider: 'openai', model: 'gpt-6-astra' }], system: 'Write.', prompt: 'Test.', maxTokens: 500, timeoutMs: 20 }, calls))
      .rejects.toMatchObject({ name: 'AiGenerationTimeoutError', responseProgress: { responseId: 'resp-timeout', providerModel: 'gpt-6-astra', status: 'in_progress', eventCount: 2,
        estimatedMaxCostUsd: expect.any(Number), requestBytes: expect.any(Number), inputTokenUpperEstimate: expect.any(Number), outputTokenLimit: 8192 },
        fallbackAttempts: [{ reason: 'timeout', responseProgress: { responseId: 'resp-timeout', firstEventMs: expect.any(Number), firstOutputMs: expect.any(Number) } }] });
    expect(signal?.aborted).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    expect(calls[0]).toMatchObject({ succeeded: false, providerModel: 'gpt-6-astra', inputTokens: null, outputTokens: null, estimatedCostUsd: null,
      responseProgress: { responseId: 'resp-timeout', providerModel: 'gpt-6-astra', status: 'in_progress', eventCount: 2,
        estimatedMaxCostUsd: expect.any(Number) } });
    expect(calls[0].fallbackAttempts?.[0].responseProgress).toEqual(calls[0].responseProgress);
  });

  it('isolates progress between overlapping Astra requests', async () => {
    const create = vi.fn((request) => (async function* () {
      const id = request.input[0].content;
      yield { type: 'response.created', response: astraResponse(id, 'in_progress') };
      await new Promise(resolve => setTimeout(resolve, id === 'slow' ? 15 : 2));
      if (id === 'slow') yield { type: 'response.output_text.delta', delta: 'Slow partial.' };
      yield { type: 'response.completed', response: astraResponse(id, 'completed', `${id} complete`) };
    })());
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const results = await Promise.all(['slow', 'fast'].map(prompt => generateText({ modelChain: [{ provider: 'openai', model: 'gpt-6-astra' }], system: 'Write.', prompt, maxTokens: 500 })));
    expect(results[0]).toMatchObject({ text: 'slow complete', responseProgress: { responseId: 'slow', eventCount: 3, firstOutputMs: expect.any(Number) } });
    expect(results[1]).toMatchObject({ text: 'fast complete', responseProgress: { responseId: 'fast', eventCount: 2, firstOutputMs: null } });
    expect(results[0].responseProgress).not.toBe(results[1].responseProgress);
  });

  it('records a predispatch reservation even when Astra never sends its first event', async () => {
    const create = vi.fn((_request, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted before response')), { once: true });
    }));
    const { generateText, estimateAiUsageCostUsd } = await loadGeneratorWithOpenAiMock(create);
    const failure = await generateText({ modelChain: [{ provider: 'openai', model: 'gpt-6-astra' }],
      system: 'Write.', prompt: 'Frozen test.', maxTokens: 500, timeoutMs: 20 }).catch(error => error);
    const requestBytes = Buffer.byteLength(JSON.stringify(create.mock.calls[0][0]), 'utf8');
    const expected = { responseId: null, firstEventMs: null, firstOutputMs: null, eventCount: 0,
      requestBytes, framingTokenAllowance: 16384, inputTokenUpperEstimate: requestBytes + 16384, outputTokenLimit: 8192,
      estimatedMaxCostUsd: estimateAiUsageCostUsd('gpt-6-astra', requestBytes + 16384, 8192) };
    expect(failure.responseProgress).toMatchObject(expected);
    expect(failure.fallbackAttempts[0]).toMatchObject({ reason: 'timeout', inputTokens: null, outputTokens: null,
      estimatedCostUsd: null, responseProgress: expected });
  });

  it('prices the UTF8 reservation conservatively at long-context rates without adding it to observed cost', async () => {
    const create = vi.fn().mockResolvedValue(astraResponse('resp-priced'));
    await loadGeneratorWithOpenAiMock(create);
    const { trackedGenerate } = await import('@/lib/generation-v2');
    const calls: import('@/lib/types').GenerationModelCallTrace[] = [];
    const result = await trackedGenerate('idea_generation', { task: 'idea_generation', modelStack: 'publishing_v2_astra',
      system: 'Write.', prompt: '界'.repeat(100000), maxTokens: 12000 }, calls);
    const requestBytes = Buffer.byteLength(JSON.stringify(create.mock.calls[0][0]), 'utf8');
    const progress = result.responseProgress!;
    expect(progress.requestBytes).toBe(requestBytes);
    expect(progress.inputTokenUpperEstimate).toBe(requestBytes + 16384);
    expect(progress.inputTokenUpperEstimate).toBeGreaterThan(272000);
    expect(progress.estimatedMaxCostUsd).toBeCloseTo(((requestBytes + 16384) * 20 + 12000 * 75) / 1000000, 6);
    expect(calls[0].estimatedCostUsd).toBe(0.005);
    expect(calls[0].inputTokens).toBe(100);
    expect(calls[0].outputTokens).toBe(80);
    expect(calls[0].responseProgress?.estimatedMaxCostUsd).toBe(progress.estimatedMaxCostUsd);
  });

  it('exposes Astra HTTP failures to the explicit fallback chain without hidden SDK retries', async () => {
    const { default: ActualOpenAI } = await vi.importActual<typeof import('openai')>('openai');
    const requests: Array<Record<string, any>> = [];
    const fetch = vi.fn(async (_url: unknown, options: RequestInit) => {
      const request = JSON.parse(String(options.body));
      requests.push(request);
      if (request.model === 'gpt-6-astra') {
        return new Response(JSON.stringify({ error: { message: 'Simulated overload', type: 'server_error' } }), {
          status: 503, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
        });
      }
      return new Response(JSON.stringify({ id: 'resp-offline', object: 'response', status: 'completed', model: request.model,
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Explicit fallback', annotations: [] }] }],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.resetModules();
    vi.doMock('openai', () => ({ default: vi.fn(function OpenAIWithOfflineTransport(options) {
      return new ActualOpenAI({ ...options, fetch });
    }) }));
    process.env.OPENAI_API_KEY = 'offline-test-key';
    const { generateText } = await import('@/lib/ai');
    const result = await generateText({ task: 'idea_generation', modelStack: 'publishing_v2_astra',
      system: 'Return JSON.', prompt: 'Offline transport test.', maxTokens: 2200, timeoutMs: 1000 });
    expect(requests.map((request) => request.model)).toEqual(['gpt-6-astra', 'gpt-5.6']);
    expect(requests[0]).toMatchObject({ reasoning: { effort: 'high' }, max_output_tokens: 8192 });
    expect(result).toMatchObject({ requestedModel: 'gpt-6-astra', providerModel: 'gpt-5.6', model: 'gpt-5.6',
      fallbackAttempts: [{ provider: 'openai', model: 'gpt-6-astra', reason: 'provider_error', statusCode: 503 }] });
  });

  it('requires explicit promotion and isolates the Geoffrey pilot', async () => {
    const { resolvePublishingV2ModelStacks, PUBLISHING_V2_ASTRA_MODEL_STACK } = await loadDefaultRouter();
    delete process.env.ASTRA_CREATIVE_ROLLOUT;
    expect(resolvePublishingV2ModelStacks('geoffwoo').activeStack).toBe('publishing_v2_gpt_control');
    process.env.ASTRA_CREATIVE_ROLLOUT = 'geoffrey';
    expect(resolvePublishingV2ModelStacks('@GeoffWoo')).toMatchObject({
      activeStack: PUBLISHING_V2_ASTRA_MODEL_STACK,
      shadowStack: 'publishing_v2_gpt_control',
      reason: 'astra_geoffrey_pilot',
    });
    expect(resolvePublishingV2ModelStacks('another_writer').activeStack).toBe('publishing_v2_quality');
    process.env.ASTRA_CREATIVE_ROLLOUT = 'all';
    expect(resolvePublishingV2ModelStacks('another_writer').activeStack).toBe(PUBLISHING_V2_ASTRA_MODEL_STACK);
    process.env.ASTRA_CREATIVE_ROLLOUT = 'typo';
    expect(resolvePublishingV2ModelStacks('geoffwoo').activeStack).toBe('publishing_v2_gpt_control');
  });

  it('covers the complete creative loop while preserving utility and comparison chains', async () => {
    const { getModelChainForTask, PUBLISHING_V2_ASTRA_MODEL_STACK } = await loadDefaultRouter();
    const tasks = ['idea_generation','idea_judgment','tweet_writing','copy_judgment','tweet_generation','creative_variant','bulk_judgment','final_judgment','reply_generation','reply_scoring','learning','soul_generation'] as const;
    for (const task of tasks) {
      const chain = getModelChainForTask(task, PUBLISHING_V2_ASTRA_MODEL_STACK);
      expect(chain[0]).toEqual({ provider: 'openai', model: 'gpt-6-astra' });
      expect(new Set(chain.map(t => `${t.provider}:${t.model}`)).size).toBe(chain.length);
      expect(chain.length).toBeGreaterThan(1);
    }
    expect(getModelChainForTask('classification', PUBLISHING_V2_ASTRA_MODEL_STACK)[0].model).toBe('gpt-5.5');
    expect(getModelChainForTask('source_enrichment', PUBLISHING_V2_ASTRA_MODEL_STACK)[0].model).toBe('gpt-5.5');
    expect(getModelChainForTask('tweet_writing', 'publishing_v2_gpt_control')[0].model).toBe('gpt-5.6');
    expect(getModelChainForTask('tweet_writing', 'publishing_v2_fable_control')[0].model).toBe('claude-fable-5');
  });

  it.each([
    ['tweet_writing', 'high'], ['idea_generation', 'high'], ['learning', 'high'],
    ['reply_generation', 'high'], ['soul_generation', 'high'],
    ['copy_judgment', 'medium'], ['idea_judgment', 'medium'], ['reply_scoring', 'medium'],
  ] as const)('uses task-specific reasoning and preserves structured output for %s', async (task, effort) => {
    delete process.env.OPENAI_REASONING_EFFORT;
    delete process.env.OPENAI_REASONING_EFFORT_TWEET_WRITING;
    const create = vi.fn().mockResolvedValue({ status: 'completed', model: 'gpt-6-astra-2026-09-01', output_text: '{"content":"ok"}', usage: {
      input_tokens: 1000, output_tokens: 500, input_tokens_details: { cached_tokens: 200 }, output_tokens_details: { reasoning_tokens: 450 },
    } });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const schema = { type: 'object', additionalProperties: false, required: ['content'], properties: { content: { type: 'string' } } };
    const result = await generateText({ task, modelStack: 'publishing_v2_astra', system: 'Write JSON.', prompt: 'test', maxTokens: 600, temperature: 0.9, jsonSchema: schema });
    expect(create.mock.calls[0][0]).toMatchObject({ model: 'gpt-6-astra', reasoning: { effort }, max_output_tokens: 8192, text: { format: { type: 'json_schema', strict: true, schema } } });
    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
    expect(result).toMatchObject({ requestedModel: 'gpt-6-astra', model: 'gpt-6-astra', providerModel: 'gpt-6-astra-2026-09-01', reasoningEffort: effort, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 200, reasoningTokens: 450 });
  });

  it.each(['none','minimal'] as const)('normalizes incompatible inherited %s reasoning to low', async effort => {
    process.env.OPENAI_REASONING_EFFORT = effort;
    delete process.env.OPENAI_REASONING_EFFORT_TWEET_WRITING;
    const create = vi.fn().mockResolvedValue({ status: 'completed', output_text: 'ok' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    await generateText({ task: 'tweet_writing', modelStack: 'publishing_v2_astra', system: 'Write.', prompt: 'test', maxTokens: 400, temperature: 1 });
    expect(create.mock.calls[0][0].reasoning).toEqual({ effort: 'low' });
    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
  });

  it('uses the simple ideation medium override with Astra while retaining writer and judge reasoning', async () => {
    process.env.AI_MODEL_POLICY = 'astra_all';
    process.env.OPENAI_REASONING_EFFORT_IDEA_GENERATION = 'high';
    delete process.env.OPENAI_REASONING_EFFORT;
    delete process.env.OPENAI_REASONING_EFFORT_TWEET_WRITING;
    const create = vi.fn().mockResolvedValue({ status: 'completed', output_text: '{"ideas":[]}' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const common = { modelStack: 'publishing_v2_astra' as const, system: 'Return JSON.', prompt: 'One subject.', maxTokens: 2200 };
    const ideation = await generateText({ ...common, task: 'idea_generation', openAiReasoningEffort: 'medium', timeoutMs: 120_000 });
    await generateText({ ...common, task: 'tweet_writing' });
    await generateText({ ...common, task: 'copy_judgment' });
    expect(create.mock.calls.map(([request]) => ({ model: request.model, reasoning: request.reasoning }))).toEqual([
      { model: 'gpt-6-astra', reasoning: { effort: 'medium' } },
      { model: 'gpt-6-astra', reasoning: { effort: 'high' } },
      { model: 'gpt-6-astra', reasoning: { effort: 'medium' } },
    ]);
    expect(ideation.reasoningEffort).toBe('medium');
  });

  it('preserves requested Astra identity and effective reasoning when a bounded call times out', async () => {
    delete process.env.OPENAI_REASONING_EFFORT;
    const create = vi.fn((_request, options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    await loadGeneratorWithOpenAiMock(create);
    const { trackedGenerate } = await import('@/lib/generation-v2');
    const calls: import('@/lib/types').GenerationModelCallTrace[] = [];
    await expect(trackedGenerate('idea_generation', { task: 'idea_generation', modelStack: 'publishing_v2_astra',
      system: 'Return three propositions.', prompt: 'One brief.', maxTokens: 2200, timeoutMs: 20,
    }, calls)).rejects.toMatchObject({ requestedProvider: 'openai', requestedModel: 'gpt-6-astra', reasoningEffort: 'high' });
    expect(calls).toEqual([expect.objectContaining({ stage: 'idea_generation', succeeded: false, provider: 'openai', model: 'gpt-6-astra',
      requestedProvider: 'openai', requestedModel: 'gpt-6-astra', reasoningEffort: 'high',
      fallbackAttempts: [expect.objectContaining({ reason: 'timeout' })],
    })]);
    expect(create.mock.calls[0][0]).toMatchObject({ reasoning: { effort: 'high' }, max_output_tokens: 8192 });
  });

  it('accepts explicit max reasoning and retains a larger caller output budget', async () => {
    const create = vi.fn().mockResolvedValue({ status: 'completed', output_text: 'ok' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    await generateText({ task: 'tweet_writing', modelStack: 'publishing_v2_astra', openAiReasoningEffort: 'max', system: 'Write.', prompt: 'test', maxTokens: 12000 });
    expect(create.mock.calls[0][0]).toMatchObject({ reasoning: { effort: 'max' }, max_output_tokens: 12000 });
  });

  it('rejects truncated Astra output and records the actual fallback', async () => {
    const create = vi.fn()
      .mockResolvedValueOnce({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: '{"content":"unfinished', usage: { input_tokens: 1000, output_tokens: 8192 } })
      .mockResolvedValueOnce({ status: 'completed', output_text: '{"content":"finished"}' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const result = await generateText({ task: 'tweet_writing', modelStack: 'publishing_v2_astra', system: 'Write JSON.', prompt: 'test', maxTokens: 600 });
    expect(result).toMatchObject({ text: '{"content":"finished"}', requestedModel: 'gpt-6-astra', model: 'gpt-5.6', fallbackAttempts: [{ model: 'gpt-6-astra', reason: 'incomplete', stopReason: 'max_tokens', inputTokens: 1000, outputTokens: 8192 }] });
  });

  it('records Astra provider rejection rather than silently labeling fallback as Astra', async () => {
    const create = vi.fn().mockRejectedValueOnce(Object.assign(new Error('model unavailable'), { status: 404, code: 'model_not_found' })).mockResolvedValueOnce({ status: 'completed', output_text: 'ok' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const result = await generateText({ task: 'tweet_writing', modelStack: 'publishing_v2_astra', system: 'Write.', prompt: 'test', maxTokens: 600 });
    expect(result.requestedModel).toBe('gpt-6-astra');
    expect(result.model).toBe('gpt-5.6');
    expect(result.fallbackAttempts[0]).toMatchObject({ model: 'gpt-6-astra', reason: 'provider_error', statusCode: 404 });
  });

  it.each(['incomplete', 'cancelled', 'queued', 'in_progress', 'failed'])('rejects partial text with response status %s', async status => {
    const create = vi.fn().mockResolvedValueOnce({ status, output_text: 'partial' }).mockResolvedValueOnce({ status: 'completed', output_text: 'complete' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const result = await generateText({ task: 'tweet_writing', modelStack: 'publishing_v2_astra', system: 'Write.', prompt: 'test', maxTokens: 600 });
    expect(result.text).toBe('complete');
    expect(result.fallbackAttempts[0]).toMatchObject(['incomplete', 'failed'].includes(status)
      ? { model: 'gpt-6-astra', reason: 'incomplete', stopReason: status }
      : { model: 'gpt-6-astra', reason: 'provider_error', errorType: 'OPENAI_STREAM_INCOMPLETE', responseProgress: { status } });
  });

  it('prices Astra and its long-context tier without treating missing usage as free', async () => {
    const { estimateAiUsageCostUsd } = await loadDefaultRouter();
    expect(estimateAiUsageCostUsd('gpt-6-astra', 1000, 1000)).toBe(0.06);
    expect(estimateAiUsageCostUsd('gpt-6-astra', 300000, 1000)).toBe(6.075);
    expect(estimateAiUsageCostUsd('gpt-6-astra', null, 1000)).toBeNull();
    for (const invalid of [NaN, Infinity, -1]) {
      expect(estimateAiUsageCostUsd('gpt-6-astra', invalid, 1000)).toBeNull();
      expect(estimateAiUsageCostUsd('gpt-6-astra', 1000, invalid)).toBeNull();
    }
  });

  it('records missing provider configuration as a fallback reason', async () => {
    const openAi = vi.fn();
    const anthropic = vi.fn().mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'fallback copy' }] });
    const { generateText } = await loadGeneratorWithAiMocks(openAi, anthropic);
    delete process.env.OPENAI_API_KEY;
    const result = await generateText({ task: 'tweet_writing', modelStack: 'publishing_v2_astra', system: 'Write.', prompt: 'Test.', maxTokens: 500 });
    expect(openAi).not.toHaveBeenCalled();
    expect(result).toMatchObject({ requestedModel: 'gpt-6-astra', provider: 'anthropic' });
    expect(result.fallbackAttempts[0]).toMatchObject({ model: 'gpt-6-astra', reason: 'provider_unconfigured', durationMs: 0 });
  });
});

describe('GPT-6 candidate compatibility', () => {
  it.each(['gpt-6.1-sol', 'gpt-6-luna'])('captures %s response IDs before completion and preserves structured output', async (model) => {
    delete process.env.AI_MODEL_POLICY;
    const onResponseId = vi.fn();
    const schema = { type: 'object', additionalProperties: false, required: ['content'], properties: { content: { type: 'string' } } };
    const response = { id: 'resp-candidate', model, status: 'completed', output_text: '{"content":"Complete"}',
      usage: { input_tokens: 100, output_tokens: 80, output_tokens_details: { reasoning_tokens: 60 } } };
    const create = vi.fn().mockImplementation(async () => (async function* () {
      yield { type: 'response.created', response: { ...response, status: 'in_progress', output_text: '', usage: null } };
      expect(onResponseId).toHaveBeenCalledExactlyOnceWith('resp-candidate');
      yield { type: 'response.output_text.delta', delta: 'Partial copy must not be returned' };
      yield { type: 'response.completed', response };
    })());
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    const result = await generateText({ modelChain: [{ provider: 'openai', model }], system: 'Write JSON.', prompt: 'Test.',
      maxTokens: 600, openAiReasoningEffort: 'medium', temperature: .8, jsonSchema: schema, onResponseId });
    expect(create.mock.calls[0][0]).toMatchObject({ model, stream: true, reasoning: { effort: 'medium' }, max_output_tokens: 8192,
      text: { format: { type: 'json_schema', strict: true, schema } } });
    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
    expect(result).toMatchObject({ text: response.output_text, model, providerModel: model, reasoningEffort: 'medium',
      reasoningTokens: 60, responseProgress: { responseId: response.id, status: 'completed', outputTokenLimit: 8192 } });
  });

  it.each([
    ['gpt-6.1-sol', 'none', 'low'], ['gpt-6.1-sol', 'minimal', 'low'],
    ['gpt-6-luna', 'minimal', 'low'], ['gpt-6-luna', 'none', 'none'],
  ] as const)('normalizes %s reasoning %s to %s', async (model, requested, effective) => {
    delete process.env.AI_MODEL_POLICY;
    const create = vi.fn().mockResolvedValue({ status: 'completed', model, output_text: 'Done' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    await generateText({ modelChain: [{ provider: 'openai', model }], system: 'Classify.', prompt: 'Test.',
      maxTokens: 600, openAiReasoningEffort: requested, temperature: .2 });
    expect(create.mock.calls[0][0]).toMatchObject({ reasoning: { effort: effective }, max_output_tokens: effective === 'none' ? 600 : 8192 });
    if (effective === 'none') expect(create.mock.calls[0][0]).toHaveProperty('temperature', .2);
    else expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
  });

  it.each(['gpt-6.1-sol', 'gpt-6-luna'])('rejects an interrupted %s stream while retaining its recovery ID', async (model) => {
    delete process.env.AI_MODEL_POLICY;
    const create = vi.fn().mockImplementation(async () => (async function* () {
      yield { type: 'response.created', response: { id: 'resp-interrupted', model, status: 'in_progress' } };
      yield { type: 'response.output_text.delta', delta: 'Do not publish' };
    })());
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    await expect(generateText({ modelChain: [{ provider: 'openai', model }], system: 'Write.', prompt: 'Test.', maxTokens: 600 }))
      .rejects.toMatchObject({ code: 'OPENAI_STREAM_INCOMPLETE', responseProgress: { responseId: 'resp-interrupted', providerModel: model } });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('keeps all-Astra policy authoritative over explicit GPT-6 candidates', async () => {
    const create = vi.fn().mockResolvedValue({ status: 'completed', model: 'gpt-6-astra', output_text: 'Done' });
    const { generateText } = await loadGeneratorWithOpenAiMock(create);
    process.env.AI_MODEL_POLICY = 'astra_all';
    await generateText({ modelChain: [{ provider: 'openai', model: 'gpt-6.1-sol' }], system: 'Write.', prompt: 'Test.', maxTokens: 600 });
    expect(create.mock.calls[0][0].model).toBe('gpt-6-astra');
  });
});

describe('operator-directed all-Astra production policy', () => {
  it('routes every task and stack to Astra with no older fallback', async () => {
    const router=await loadDefaultRouter();process.env.AI_MODEL_POLICY='astra_all';
    const tasks=['source_enrichment','idea_generation','idea_judgment','tweet_writing','copy_judgment','tweet_generation','creative_variant','bulk_judgment','final_judgment','reply_generation','reply_scoring','learning','classification','soul_generation','exceptional','default_quality'] as const;
    for(const stack of ['standard','publishing_v2_quality','publishing_v2_gpt_control','publishing_v2_fable_control','publishing_v2_astra'] as const)
      for(const task of tasks) expect(router.getModelChainForTask(task,stack)).toEqual([{provider:'openai',model:'gpt-6-astra'}]);
    for(const handle of ['geoffwoo','another_creator'])expect(router.resolvePublishingV2ModelStacks(handle).activeStack).toBe('publishing_v2_astra');
  });
  it.each([['classification','low'],['source_enrichment','low'],['copy_judgment','medium'],['learning','high'],['tweet_writing','high']] as const)('uses Astra for explicit older %s callers at %s effort',async(task,effort)=>{
    const create=vi.fn().mockResolvedValue({status:'completed',output_text:'Done',usage:{input_tokens:50,output_tokens:10}});
    const {generateText}=await loadGeneratorWithOpenAiMock(create);process.env.AI_MODEL_POLICY='astra_all';
    const output=await generateText({task,system:'Task',prompt:'Content',maxTokens:500,temperature:.8,modelChain:[{provider:'openai',model:'gpt-5.6'}]});
    expect(create.mock.calls[0][0]).toMatchObject({model:'gpt-6-astra',reasoning:{effort},max_output_tokens:8192});
    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');expect(output.model).toBe('gpt-6-astra');
  });
});

describe('versioned original tournament', () => {
  it('keeps paid tournament request keys stable while a new astra_all override controls every dispatch', async () => {
    const openai = vi.fn().mockResolvedValue({ status: 'completed', output_text: 'finished' });
    const anthropic = vi.fn();
    const { generateText, withOriginalModelPolicy } = await loadGeneratorWithAiMocks(openai, anthropic);
    const { originalModelRequestKey } = await import('@/lib/original-model-stage');
    process.env.AI_MODEL_POLICY = 'tournament_v1';
    const request = { system: 'Write the selected premise.', prompt: 'The ticket sets the price.',
      modelChain: [{ provider: 'anthropic' as const, model: 'claude-fable-5' }], maxTokens: 200, timeoutMs: 5_000 };
    const paidKey = originalModelRequestKey('tweet_writing', request);
    process.env.AI_MODEL_POLICY = 'astra_all';
    await withOriginalModelPolicy('tournament_v1', async () => {
      expect(originalModelRequestKey('tweet_writing', request)).toBe(paidKey);
      expect(await generateText({ ...request, task: 'tweet_writing' })).toMatchObject({ provider: 'openai', model: 'gpt-6-astra' });
    });
    expect(anthropic).not.toHaveBeenCalled();
  });

  it('assigns complementary writer and critic targets, fast premise comparison and cheap utility routes', async () => {
    const { getModelChainForTask, resolveTournamentWriterTargets, TOURNAMENT_ROUTING_POLICY } = await loadDefaultRouter();
    process.env.AI_MODEL_POLICY = TOURNAMENT_ROUTING_POLICY;
    process.env.OPENAI_API_KEY = 'offline-openai';
    process.env.ANTHROPIC_API_KEY = 'offline-anthropic';
    const astra = { provider: 'openai', model: 'gpt-6-astra' };
    const fable = { provider: 'anthropic', model: 'claude-fable-5' };
    expect(resolveTournamentWriterTargets()).toEqual([astra, fable]);
    for (const stack of ['publishing_v2_astra', 'publishing_v2_gpt_control', 'standard'] as const) {
      expect(getModelChainForTask('tweet_writing', stack)).toEqual([astra, fable]);
      expect(getModelChainForTask('copy_judgment', stack)).toEqual([fable, astra]);
      expect(getModelChainForTask('idea_judgment', stack)).toEqual([{ provider: 'openai', model: 'gpt-6.1-sol' }, astra, fable]);
      for (const task of ['source_enrichment', 'classification', 'default_quality'] as const) {
        expect(getModelChainForTask(task, stack).map(t => t.model)).toEqual(['gpt-6-luna', 'gpt-5.5', 'claude-sonnet-4-6']);
      }
    }
    delete process.env.OPENAI_API_KEY;
    expect(resolveTournamentWriterTargets()).toEqual([fable]);
    delete process.env.ANTHROPIC_API_KEY;
    expect(resolveTournamentWriterTargets()).toEqual([]);
    process.env.OPENAI_API_KEY = 'offline-openai';
    expect(resolveTournamentWriterTargets()).toEqual([astra]);
    process.env.AI_MODEL_POLICY = 'astra_all';
    expect(resolveTournamentWriterTargets()).toEqual([]);
    expect(getModelChainForTask('idea_judgment')).toEqual([astra]);
    expect(getModelChainForTask('source_enrichment')).toEqual([astra]);
  });

  it('records the actual writer when the other provider is disabled, including requested provenance', async () => {
    const openai = vi.fn().mockResolvedValue({ status: 'completed', output_text: 'a second opinion' });
    const anthropic = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'a thought' }], stop_reason: 'end_turn' });
    const { generateText } = await loadGeneratorWithAiMocks(openai, anthropic);
    process.env.AI_MODEL_POLICY = 'tournament_v1';
    delete process.env.OPENAI_API_KEY;
    const writer = await generateText({ task: 'tweet_writing', system: 'write', prompt: 'draft', maxTokens: 500 });
    expect(writer).toMatchObject({ provider: 'anthropic', model: 'claude-fable-5', requestedModel: 'gpt-6-astra',
      fallbackAttempts: [expect.objectContaining({ reason: 'provider_unconfigured' })] });
    delete process.env.ANTHROPIC_API_KEY; process.env.OPENAI_API_KEY = 'offline-key';
    const critic = await generateText({ task: 'copy_judgment', system: 'critique', prompt: 'draft', maxTokens: 500 });
    expect(critic).toMatchObject({ provider: 'openai', model: 'gpt-6-astra', requestedProvider: 'anthropic', requestedModel: 'claude-fable-5' });
    expect(openai).toHaveBeenCalledOnce(); expect(anthropic).toHaveBeenCalledOnce();
  });
});

it('tries a budget-admitted tournament fallback before dispatch and preserves exhausted daily/job limits', async () => {
  const openai = vi.fn().mockResolvedValue({ status: 'completed', output_text: 'finished' });
  const anthropic = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'within budget' }], stop_reason: 'end_turn' });
  const { generateText } = await loadGeneratorWithAiMocks(openai, anthropic);
  const budget = await import('@/lib/ai-budget');
  vi.stubEnv('AI_BUDGET_TEST_ENFORCE', 'true'); vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
  const admission = vi.spyOn(budget, 'reserveAiAttempt');
  try {
    const opts = { task: 'tweet_writing' as const, system: 'write', prompt: 'subject', maxTokens: 100,
      spendContext: budget.aiSpendContext('13', 'generation', 'tournament-admission', 3) };
    admission.mockRejectedValueOnce(new budget.AiBudgetError('budget_exhausted', 'job')).mockResolvedValueOnce(null);
    const result = await generateText(opts);
    expect(result).toMatchObject({ provider: 'anthropic', model: 'claude-fable-5', requestedModel: 'gpt-6-astra',
      fallbackAttempts: [expect.objectContaining({ reason: 'budget_exhausted', estimatedCostUsd: 0 })] });
    expect(openai).not.toHaveBeenCalled();
    for (const scope of ['job', 'daily'] as const) {
      admission.mockRejectedValue(new budget.AiBudgetError('budget_exhausted', scope));
      await expect(generateText(opts)).rejects.toMatchObject({ code: 'budget_exhausted', scope });
    }
    expect(openai).not.toHaveBeenCalled();
    expect(anthropic).toHaveBeenCalledOnce();
  } finally { admission.mockRestore(); vi.unstubAllEnvs(); }
});

describe('durable provider exhaustion', () => {
  async function replay() {
    const openai = vi.fn(), anthropic = vi.fn();
    const ai = await loadGeneratorWithAiMocks(openai, anthropic);
    vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
    const { mutateAiOperationalState, getAiOperationalState } = await import('@/lib/kv-storage');
    const spendContext = { agentId: 'exhausted-replay', operation: 'generation', runId: 'job', requestKey: 'judge' };
    const options: import('@/lib/ai').GenerateTextOptions = {
      task: 'copy_judgment', system: 'Judge.', prompt: 'Drafts.', maxTokens: 1000, spendContext,
    };
    const common = { ...spendContext, day: '2026-12-17', createdAt: '2026-12-17T12:00:00Z', reservedUsd: 0.5 };
    const first = { ...common, id: 'first', provider: 'anthropic', model: 'claude-fable-5',
      state: 'settled', reason: 'incomplete', observedUsd: 0.2 } as const;
    const second = { ...common, id: 'second', provider: 'openai', model: 'gpt-6-astra',
      state: 'dispatched', reason: 'timeout', observedUsd: null, reconciliationState: 'unavailable' } as const;
    const seed = async (extra?: import('@/lib/ai-budget').AiSpendAttempt) => {
      const ledger = { version: 'account-budget-1', day: common.day, attempts: { first, ...(extra ? { second: extra } : {}) } };
      await mutateAiOperationalState(spendContext.agentId, 'spend', () => ({ value: ledger, result: undefined }));
      return structuredClone(ledger);
    };
    return { ai, options, seed, second, openai, anthropic,
      read: () => getAiOperationalState(spendContext.agentId, 'spend') };
  }

  it('retires the replay after an incomplete judgment and an unrecoverable timeout without releasing either commitment', async () => {
    const { ai, options, seed, second, openai, anthropic, read } = await replay();
    const before = await seed({ ...second, reconciliationReason: 'response_not_found' });
    const replayed = ai.generateText(options);
    await expect(replayed).rejects.toBeInstanceOf(ai.ProviderAttemptsExhaustedError);
    await expect(replayed).rejects.toMatchObject({ code: 'provider_attempts_exhausted',
      message: 'provider_attempts_exhausted', requestedProvider: 'anthropic', fallbackAttempts: [] });
    expect(await read()).toEqual(before);
    expect(openai).not.toHaveBeenCalled();
    expect(anthropic).not.toHaveBeenCalled();
  });

  it('waits for reservations and ambiguous receipts to reconcile before retiring a request', async () => {
    const { ai, options, seed, second, openai, anthropic } = await replay();
    for (const attempt of [second, { ...second, reconciliationState: 'pending' }, { ...second, state: 'reserved' as const }]) {
      await seed(attempt);
      await expect(ai.generateText(options)).rejects.toThrow('provider_pending');
    }
    expect(openai).not.toHaveBeenCalled();
    expect(anthropic).not.toHaveBeenCalled();
  });

  it('honors judge exclusions below the paid cap and keeps a fresh fallback failure retryable', async () => {
    const { ai, options, seed, openai, anthropic } = await replay();
    await seed();
    await expect(ai.generateText({ ...options, excludeProviders: ['openai'] })).rejects.toBeInstanceOf(ai.ProviderAttemptsExhaustedError);
    openai.mockRejectedValueOnce(new Error('temporary failure'));
    await expect(ai.generateText(options)).rejects.toThrow('temporary failure');
    expect(openai).toHaveBeenCalledOnce();
    expect(anthropic).not.toHaveBeenCalled();
  });
});

describe('Google Gemini 4 Carbon third tournament arm', () => {
  const grammarError = 'The specified schema produces a constraint that has too many states for serving.';
  const rejectSchema = (message = grammarError, status = 400) => new Response(JSON.stringify({
    error: { status: 'INVALID_ARGUMENT', message },
  }), { status });

  async function blindAssessment() {
    const { EDITORIAL_ASSESSMENT_SCHEMA, EDITORIAL_DIMENSIONS } = await import('@/lib/editorial-contract');
    const ids = Array.from({ length: 6 }, (_, i) => `draft-${i}`);
    const comparators = Array.from({ length: 24 }, (_, i) => `prior-${i}`);
    const jsonSchema = { type: 'object', required: ['assessments'], properties: {
      assessments: { type: 'array', minItems: 6, maxItems: 6, items: {
        type: 'object', required: ['id', 'assessment', 'repetition'], properties: {
          id: { type: 'string', enum: ids }, assessment: EDITORIAL_ASSESSMENT_SCHEMA,
          repetition: { type: 'object', properties: {
            verdict: { type: 'string', enum: ['fresh', 'repeat', 'uncertain'] },
            matchedTweetIds: { type: 'array', items: { type: 'string', enum: comparators } },
            explanation: { type: 'string' },
          } },
        },
      } },
    } };
    const text = JSON.stringify({ assessments: ids.map(id => ({ id, assessment: {
      editorialScore: 0.8, explanation: 'Specific.', hardBlockers: [], diagnostics: [],
      dimensions: Object.fromEntries(EDITORIAL_DIMENSIONS.map(key => [key, { score: 0.8, explanation: 'Clear.' }])),
    }, repetition: { verdict: 'fresh', matchedTweetIds: [], explanation: 'Distinct.' } })) });
    return { ids, comparators, jsonSchema, text };
  }

  async function durableBlindCritic() {
    const openai = vi.fn(), anthropic = vi.fn();
    const { generateText } = await loadGeneratorWithAiMocks(openai, anthropic);
    vi.stubEnv('AI_BUDGET_TEST_ENFORCE', 'true');
    vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key');
    const { createAgent, getAgentByHandle, getAiOperationalState } = await import('@/lib/kv-storage');
    const runId = 'critic-run-' + crypto.randomUUID();
    const agent = await getAgentByHandle('geoffwoo') ?? await createAgent({ handle: 'geoffwoo', name: 'Blind critic test', soulMd: '', soulSummary: null,
      apiKey: null, apiSecret: null, accessToken: null, accessSecret: null, isConnected: 0, xUserId: null });
    const { ids, comparators, jsonSchema, text } = await blindAssessment();
    const options: import('@/lib/ai').GenerateTextOptions = {
      task: 'copy_judgment', excludeProviders: ['openai', 'anthropic'],
      system: 'Judge blind.', prompt: JSON.stringify({ ids, comparators }), maxTokens: 8192, jsonSchema,
      spendContext: { agentId: agent.id, operation: 'generation', runId, requestKey: 'critic-key', runLimitUsd: 3 },
    };
    const attempts = async () => Object.values((await getAiOperationalState<import('@/lib/ai-budget').AiSpendLedger>(agent.id, 'spend'))!.attempts)
      .filter(row => row.runId.startsWith(runId));
    return { generateText, options, attempts, text, openai, anthropic, jsonSchema, ids };
  }

  it('keeps the six-draft blind critic on Google, recovers a grammar rejection once and replays the paid response', async () => {
    const { generateText, options, attempts: readAttempts, text, openai, anthropic, jsonSchema, ids } = await durableBlindCritic();
    const { EDITORIAL_ASSESSMENT_SCHEMA, EDITORIAL_DIMENSIONS } = await import('@/lib/editorial-contract');
    const original = JSON.stringify(jsonSchema);
    const fetchMock = vi.fn().mockResolvedValueOnce(rejectSchema()).mockResolvedValueOnce(new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 3000, candidatesTokenCount: 1500 },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const result = await generateText(options);
    expect(result).toMatchObject({ provider: 'google', text,
      fallbackAttempts: [expect.objectContaining({ provider: 'google', statusCode: 400, errorType: 'INVALID_ARGUMENT', estimatedCostUsd: 0 })] });
    expect(await generateText(options)).toEqual(result);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(openai).not.toHaveBeenCalled();
    expect(anthropic).not.toHaveBeenCalled();
    const [first, retry] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    const list = first.generationConfig.responseJsonSchema.properties.assessments;
    expect(list.minItems).toBeUndefined();
    expect(list.maxItems).toBeUndefined();
    const fields = list.items.properties;
    expect(fields.id.enum).toEqual(ids);
    expect(fields.assessment.properties.hardBlockers).toEqual(EDITORIAL_ASSESSMENT_SCHEMA.properties.hardBlockers);
    expect(fields.assessment.properties.dimensions.required).toEqual(EDITORIAL_DIMENSIONS);
    expect(fields.assessment.properties.dimensions.properties.voice.properties.score).toEqual({ type: 'number' });
    expect(fields.repetition.properties.matchedTweetIds.items).toEqual({ type: 'string' });
    expect(fields.repetition.properties.verdict.enum).toEqual(['fresh', 'repeat', 'uncertain']);
    expect(retry.contents).toEqual(first.contents);
    expect(retry.generationConfig.responseMimeType).toBe('application/json');
    expect(retry.generationConfig.responseJsonSchema).toBeUndefined();
    expect(retry.systemInstruction.parts[0].text).toContain(original);
    expect(JSON.stringify(jsonSchema)).toEqual(original);
    const attempts = await readAttempts();
    expect(attempts).toMatchObject([
      { requestKey: 'critic-key', state: 'released', observedUsd: 0 },
      { requestKey: 'critic-key', state: 'settled', recoveredResult: { text } },
    ]);
    // Only the first, smaller request fits. JSON mode must budget its entire
    // embedded schema and obtain a new reservation before dispatch.
    expect(attempts[1].reservedUsd).toBeGreaterThan(attempts[0].reservedUsd);
    fetchMock.mockResolvedValueOnce(rejectSchema());
    await expect(generateText({ ...options, spendContext: { ...options.spendContext!,
      runId: 'critic-capped', requestKey: 'critic-capped-key', runLimitUsd: attempts[0].reservedUsd },
    })).rejects.toMatchObject({ code: 'budget_exhausted', scope: 'job' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('persists the one permitted recovery across a restart and retires the rejected request', async () => {
    const { generateText, options, attempts, openai, anthropic } = await durableBlindCritic();
    const fetchMock = vi.fn().mockImplementation(async () => rejectSchema());
    vi.stubGlobal('fetch', fetchMock);
    const budget = await import('@/lib/ai-budget');
    const reserve = budget.reserveAiAttempt;
    const spy = vi.spyOn(budget, 'reserveAiAttempt')
      .mockImplementationOnce(reserve)
      .mockRejectedValueOnce(new budget.AiBudgetError('budget_unavailable'));
    try {
      await expect(generateText(options)).rejects.toMatchObject({ code: 'budget_unavailable' });
    } finally { spy.mockRestore(); }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(generateText(options)).rejects.toThrow('copy_judgment_schema_rejected');
    await expect(generateText(options)).rejects.toThrow('copy_judgment_schema_rejected');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).generationConfig.responseJsonSchema).toBeUndefined();
    expect(await attempts()).toMatchObject([
      { state: 'released', observedUsd: 0, reason: 'google_copy_schema_complexity' },
      { state: 'released', observedUsd: 0, reason: 'copy_judgment_schema_rejected' },
    ]);
    expect(openai).not.toHaveBeenCalled();
    expect(anthropic).not.toHaveBeenCalled();
  });

  it('does not treat legacy released errors as grammar evidence and rejects non-STOP judgments', async () => {
    const { generateText, options, attempts, text } = await durableBlindCritic();
    const fetchMock = vi.fn().mockResolvedValueOnce(rejectSchema('Other invalid argument'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text }] } }],
        usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 300 },
      })));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateText(options)).rejects.toThrow('Other invalid argument');
    await expect(generateText(options)).rejects.toThrow('copy_judgment_invalid_assessment');
    await expect(generateText(options)).rejects.toThrow('copy_judgment_invalid_assessment');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) expect(JSON.parse(init.body).generationConfig.responseJsonSchema).toBeDefined();
    expect(await attempts()).toMatchObject([
      { state: 'released', reason: 'provider_error' },
      { state: 'settled', reason: 'copy_judgment_invalid_assessment' },
    ]);
  });

  it('identifies a settled invalid judge on dispatch and replay, withholding permission for unpriced output', async () => {
    const { generateText, options, attempts } = await durableBlindCritic();
    const invalid = (usage: boolean) => new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{bad' }] } }],
      ...(usage ? { usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100 } } : {}),
    }));
    const fetchMock = vi.fn().mockResolvedValueOnce(invalid(true)).mockResolvedValueOnce(invalid(false));
    vi.stubGlobal('fetch',fetchMock);
    const { SettledInvalidCopyAssessmentError } = await import('@/lib/ai');
    for (let i=0;i<2;i++) {
      await expect(generateText(options)).rejects.toBeInstanceOf(SettledInvalidCopyAssessmentError);
      await expect(generateText({ ...options, spendContext: { ...options.spendContext!, requestKey:'unknown' } }))
        .rejects.toThrow('provider_pending');
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await attempts()).toMatchObject([
      {state:'settled',reason:'copy_judgment_invalid_assessment'},
      {state:'dispatched',observedUsd:null},
    ]);
  });

  it('charges one failed stage and one independent recovery across a replay within the same run cap', async()=>{
    const {options, anthropic, openai, text} = await durableBlindCritic();
    const {getAiOperationalState} = await import('@/lib/kv-storage');
    const {claimGenerationJob,GenerationJobSession} = await import('@/lib/generation-job');
    const {runOriginalModelStage} = await import('@/lib/original-model-stage');
    const {summarizeGenerationUsage} = await import('@/lib/generation-usage');
    const {agentId} = options.spendContext!;
    const session = new GenerationJobSession(agentId,(await claimGenerationJob(agentId,{},'fallback-test'))!);
    const invalid = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{invalid' }] } }],
      usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 200 },
    })));
    vi.stubGlobal('fetch',invalid);
    anthropic.mockResolvedValueOnce({content:[{type:'text',text}],stop_reason:'end_turn',usage:{input_tokens:1100,output_tokens:650}});
    const judge = (excludeProviders: import('@/lib/ai').AiProvider[],runLimitUsd=3) => runOriginalModelStage({
      session,stage:'copy_judgment',deadlineAt:Date.now()+240_000,
      spendContext:{agentId,operation:'generation',runId:session.job.id,runLimitUsd},
      options:{system:options.system,prompt:options.prompt,maxTokens:options.maxTokens,timeoutMs:90_000,
        jsonSchema:options.jsonSchema,excludeProviders},
    });
    for (let i=0;i<2;i++) {
      await expect(judge(['openai','anthropic'])).rejects.toThrow('copy_judgment_invalid_assessment');
      if (!i) await expect(judge(['openai','google'],.01)).rejects.toMatchObject({code:'budget_exhausted',scope:'job'});
      await expect(judge(['openai','google'])).resolves.toMatchObject({provider:'anthropic',text});
    }
    expect(invalid).toHaveBeenCalledTimes(1);
    expect(anthropic).toHaveBeenCalledTimes(1);
    expect(openai).not.toHaveBeenCalled();
    const ledger = await getAiOperationalState<import('@/lib/ai-budget').AiSpendLedger>(agentId,'spend');
    const paid=Object.values(ledger!.attempts).filter(a=>a.runId===session.job.id);
    expect(new Set(paid.map(a=>a.requestKey)).size).toBe(2);
    expect(paid).toHaveLength(2);
    expect(summarizeGenerationUsage(session.job.checkpoints.callHistory as any)).toMatchObject({
      logicalCalls:2,providerAttempts:2,totalInputTokens:2000,totalOutputTokens:850,costDataStatus:'complete',
      estimatedCostUsd:Number(paid.reduce((sum,a)=>sum+a.observedUsd!,0).toFixed(6)),
    });
  });

  it('never retries an ambiguous Google response, even after a released grammar error', async () => {
    const { generateText, options, attempts } = await durableBlindCritic();
    const fetchMock = vi.fn().mockResolvedValueOnce(rejectSchema()).mockResolvedValueOnce(rejectSchema(grammarError, 503));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateText(options)).rejects.toThrow(grammarError);
    await expect(generateText(options)).rejects.toThrow('provider_pending');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await attempts()).toMatchObject([{state: 'released', observedUsd: 0}, {state: 'dispatched', observedUsd: null}]);
  });

  it.each(['compact', 'json'])('rejects invalid %s critic output and retains the charge without repurchasing', async mode => {
    const { generateText, options, attempts, text } = await durableBlindCritic();
    const responses: Response[] = [];
    const invalid = [
      '{bad json',
      '',
      JSON.stringify({ assessments: JSON.parse(text).assessments.slice(1) }),
      text.replace('draft-0', 'draft-1'),
      text.replace('0.8', '1.2'),
      text.replace('"fresh","matchedTweetIds":[]', '"repeat","matchedTweetIds":["unknown"]'),
      text.replace('"voice":', '"typo":'),
      text.replace('"diagnostics":[]', '"diagnostics":[123]'),
      text.replace('"hardBlockers":[]', '"hardBlockers":["invalid"]'),
      text.replace('"assessments":', '"extra":true,"assessments":'),
    ];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    for (const [i, output] of invalid.entries()) {
      expect(output).not.toEqual(text);
      if (mode === 'json') responses.push(rejectSchema());
      responses.push(new Response(JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: output }] } }],
        usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 300 },
      })));
      const request = { ...options, spendContext: { ...options.spendContext!, runId: options.spendContext!.runId + '-bad-' + i, requestKey: 'key-' + i } };
      await expect(generateText(request)).rejects.toThrow('copy_judgment_invalid_assessment');
      await expect(generateText(request)).rejects.toThrow('copy_judgment_invalid_assessment');
    }
    expect(fetchMock).toHaveBeenCalledTimes(invalid.length * (mode === 'json' ? 2 : 1));
    const paid = (await attempts()).filter(row => row.state === 'settled');
    expect(paid).toHaveLength(invalid.length);
    expect(paid.every(row => row.observedUsd! > 0 && row.reason === 'copy_judgment_invalid_assessment')).toBe(true);
  });

  it.each([
    [400, grammarError, 2],
    [400, 'Unrelated invalid request', 1],
    [503, grammarError, 1],
  ] as const)('bounds the Google critic fallback for %s %s', async (status, message, expectedCalls) => {
    const { generateText } = await loadDefaultRouter();
    vi.stubEnv('AI_MODEL_POLICY', 'tournament_v1');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key');
    const fetchMock = vi.fn().mockImplementation(async () => rejectSchema(message, status));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateText({ task: 'copy_judgment', excludeProviders: ['openai', 'anthropic'],
      system: 'Judge.', prompt: 'Drafts.', maxTokens: 8192, jsonSchema: (await blindAssessment()).jsonSchema,
    })).rejects.toThrow(message);
    expect(fetchMock).toHaveBeenCalledTimes(expectedCalls);
  });

  it('routes generateWithGoogle via x-goog-api-key, enforces 4096 output floor, filters thought parts, and includes thinking in outputTokens', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      modelVersion: 'gemini-4-carbon',
      candidates: [{
        finishReason: 'STOP',
        content: {
          parts: [
            { text: 'internal reasoning', thought: true },
            { text: '{"items":[{"id":"a"}]}' },
          ],
        },
      }],
      usageMetadata: {
        promptTokenCount: 120,
        candidatesTokenCount: 40,
        thoughtsTokenCount: 60,
        cachedContentTokenCount: 15,
        totalTokenCount: 220,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { generateText, GEMINI_CARBON_MODEL } = await loadDefaultRouter();
    process.env.GEMINI_API_KEY = 'gemini-test-key';
    const schema = { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array' } } };
    const result = await generateText({
      task: 'tweet_writing',
      modelChain: [{ provider: 'google', model: GEMINI_CARBON_MODEL }],
      system: 'Write crisp prose.',
      prompt: 'Draft a post.',
      maxTokens: 1200,
      jsonSchema: schema,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent');
    expect(init.headers['x-goog-api-key']).toBe('gemini-test-key');
    const body = JSON.parse(init.body);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Write crisp prose.' }] });
    expect(body.generationConfig).toMatchObject({
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingLevel: 'MEDIUM' },
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
    });
    expect(result).toMatchObject({
      provider: 'google',
      model: 'gemini-4-carbon',
      providerModel: 'gemini-4-carbon',
      stopReason: 'stop',
      text: '{"items":[{"id":"a"}]}',
      inputTokens: 120,
      outputTokens: 100,
      reasoningTokens: 60,
      cachedInputTokens: 15,
      reasoningEffort: 'medium',
    });

    const openai = vi.fn()
      .mockResolvedValueOnce({ status: 'completed', output_text: '{"ok":"after_max"}' })
      .mockResolvedValueOnce({ status: 'completed', output_text: '{"ok":"after_safety"}' });
    const anthropic = vi.fn();
    const aiWithFallback = await loadGeneratorWithAiMocks(openai, anthropic);
    process.env.GEMINI_API_KEY = 'gemini-test-key';
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'truncated' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 },
      }), { status: 200 }));
    const res1 = await aiWithFallback.generateText({
      task: 'idea_generation',
      modelChain: [{ provider: 'google', model: GEMINI_CARBON_MODEL }, { provider: 'openai', model: 'gpt-6-astra' }],
      system: 'Ideate.',
      prompt: 'Topic.',
      maxTokens: 2200,
    });
    expect(res1.text).toBe('{"ok":"after_max"}');
    expect(res1.fallbackAttempts?.[0]).toMatchObject({ provider: 'google', reason: 'incomplete', stopReason: 'max_tokens' });
    const res2 = await aiWithFallback.generateText({
      task: 'idea_generation',
      modelChain: [{ provider: 'google', model: GEMINI_CARBON_MODEL }, { provider: 'openai', model: 'gpt-6-astra' }],
      system: 'Ideate.',
      prompt: 'Topic.',
      maxTokens: 2200,
    });
    expect(res2.text).toBe('{"ok":"after_safety"}');
    expect(res2.fallbackAttempts?.[0]).toMatchObject({ provider: 'google', reason: 'empty_text', stopReason: 'content_filter' });
    const ideaBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(ideaBody.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
  });

  it('releases unbilled 400 from Google without consuming paidAttempts and falls back across 3 providers', async () => {
    const openai = vi.fn().mockResolvedValue({ status: 'completed', output_text: 'openai rescue', usage: { input_tokens: 10, output_tokens: 5 } });
    const anthropic = vi.fn().mockRejectedValue(Object.assign(new Error('Anthropic 400'), { status: 400, error: { error: { type: 'invalid_request_error' } } }));
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      error: { status: 'FAILED_PRECONDITION', message: 'Quota disabled' },
    }), { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const { generateText, GEMINI_CARBON_MODEL } = await loadGeneratorWithAiMocks(openai, anthropic);
    process.env.GEMINI_API_KEY = 'gemini-test-key';
    process.env.AI_MODEL_POLICY = 'tournament_v1';
    const budget = await import('@/lib/ai-budget');
    vi.stubEnv('AI_BUDGET_TEST_ENFORCE', 'true');
    const updates: Array<Record<string, unknown>> = [];
    const reserve = vi.spyOn(budget, 'reserveAiAttempt').mockImplementation(async (ctx, target) => ({ context: ctx, id: `att-${target.provider}`, day: '2026-12-08' }));
    const update = vi.spyOn(budget, 'updateAiAttempt').mockImplementation(async (_res, patch) => { updates.push(patch as Record<string, unknown>); });
    try {
      const result = await generateText({
        task: 'copy_judgment',
        modelChain: [
          { provider: 'anthropic', model: 'claude-fable-5' },
          { provider: 'google', model: GEMINI_CARBON_MODEL },
          { provider: 'openai', model: 'gpt-6-astra' },
        ],
        system: 'Judge.',
        prompt: 'Draft.',
        maxTokens: 1000,
        spendContext: budget.aiSpendContext('13', 'generation', 'three-provider-fallback', 3),
      });
      expect(result).toMatchObject({ provider: 'openai', model: 'gpt-6-astra', text: 'openai rescue' });
      expect(updates.filter(u => u.state === 'released' && u.observedUsd === 0)).toHaveLength(2);
    } finally {
      reserve.mockRestore();
      update.mockRestore();
    }
  });

  it('rotates deterministic writer pairs and ideation targets across all 3 providers, enforces Google finishReason, excludes providers, and advances replays', async () => {
    const {
      getModelChainForTask,
      resolveTournamentWriterTargets,
      resolveTournamentIdeationTargets,
      resolveTournamentBlindCriticTarget,
      TOURNAMENT_ROUTING_POLICY,
    } = await loadDefaultRouter();
    process.env.AI_MODEL_POLICY = TOURNAMENT_ROUTING_POLICY;
    process.env.OPENAI_API_KEY = 'oai';
    process.env.ANTHROPIC_API_KEY = 'ant';
    process.env.GEMINI_API_KEY = 'gem';

    expect(getModelChainForTask('tweet_writing').map(t => t.model)).toEqual(['gpt-6-astra', 'claude-fable-5', 'gemini-4-carbon']);
    expect(getModelChainForTask('copy_judgment').map(t => t.model)).toEqual(['claude-fable-5', 'gemini-4-carbon', 'gpt-6-astra']);
    expect(getModelChainForTask('idea_judgment').map(t => t.model)).toEqual(['gpt-6.1-sol', 'gemini-4-carbon', 'gpt-6-astra', 'claude-fable-5']);

    const seenPairs = new Set<string>();
    const seenIdeators = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const targets = resolveTournamentWriterTargets(`run-${i}`);
      expect(targets).toHaveLength(2);
      seenPairs.add(targets.map(t => t.model).join(','));
      const ideators = resolveTournamentIdeationTargets(`run-${i}`);
      expect(ideators).toHaveLength(3);
      seenIdeators.add(ideators[0].model);
    }
    expect(seenPairs).toEqual(new Set([
      'gpt-6-astra,gemini-4-carbon',
      'gemini-4-carbon,gpt-6-astra',
      'claude-fable-5,gemini-4-carbon',
      'gemini-4-carbon,claude-fable-5',
      'gpt-6-astra,claude-fable-5',
      'claude-fable-5,gpt-6-astra',
    ]));
    expect(seenIdeators).toEqual(new Set(['gpt-6-astra', 'claude-fable-5', 'gemini-4-carbon']));
    expect(resolveTournamentWriterTargets('run-stable')).toEqual(resolveTournamentWriterTargets('run-stable'));
    expect(resolveTournamentBlindCriticTarget(['openai', 'google'])?.provider).toBe('anthropic');
    expect(resolveTournamentBlindCriticTarget(['anthropic', 'google'])?.provider).toBe('openai');
    expect(resolveTournamentBlindCriticTarget(['openai', 'anthropic'])?.provider).toBe('google');

    delete process.env.ANTHROPIC_API_KEY;
    expect(resolveTournamentWriterTargets().map(t => t.model)).toEqual(['gpt-6-astra', 'gemini-4-carbon']);
    expect(resolveTournamentBlindCriticTarget(['openai', 'google'])).toBeNull();

    const { estimateAiUsageCostUsd } = await import('@/lib/ai-pricing');
    expect(estimateAiUsageCostUsd('gemini-4-carbon', 1_000_000, 1_000_000)).toBe(24);
    expect(estimateAiUsageCostUsd('gemini-4-carbon', 300_000, 0)).toBe(1.2);
    expect(estimateAiUsageCostUsd('gemini-4-neon', 1_000_000, 1_000_000)).toBe(18);
  });

  it('rejects Google responses with missing or non-STOP finishReason and skips already-tried replay models', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"partial":true}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const openai = vi.fn().mockResolvedValue({ status: 'completed', output_text: '{"ok":"openai_fallback"}', usage: { input_tokens: 10, output_tokens: 5 } });
    const anthropic = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: '{"ok":"excluded_skipped"}' }], stop_reason: 'end_turn' });
    const ai = await loadGeneratorWithAiMocks(openai, anthropic);
    process.env.GEMINI_API_KEY = 'gem';
    process.env.AI_MODEL_POLICY = 'tournament_v1';

    const missingFinish = await ai.generateText({
      task: 'copy_judgment',
      modelChain: [
        { provider: 'google', model: 'gemini-4-carbon' },
        { provider: 'anthropic', model: 'claude-fable-5' },
        { provider: 'openai', model: 'gpt-6-astra' },
      ],
      excludeProviders: ['anthropic'],
      system: 'Judge.',
      prompt: 'Drafts.',
      maxTokens: 1000,
    });
    expect(missingFinish.provider).toBe('openai');
    expect(missingFinish.fallbackAttempts?.[0]).toMatchObject({ provider: 'google', reason: 'incomplete', stopReason: 'incomplete' });
    expect(anthropic).not.toHaveBeenCalled();

    const { mutateAiOperationalState } = await import('@/lib/kv-storage');
    await mutateAiOperationalState('replay-agent', 'spend', () => ({
      value: {
        version: 'account-budget-1',
        day: '2026-12-08',
        attempts: {
          att1: {
            id: 'att1',
            runId: 'run-replay-1',
            requestKey: 'stage-key-1',
            operation: 'generation',
            provider: 'openai',
            model: 'gpt-6-astra',
            reservedUsd: 0.5,
            observedUsd: 0.2,
            state: 'settled',
            reason: 'incomplete',
            createdAt: '2026-12-08T10:00:00Z',
            day: '2026-12-08',
          },
          att2: {
            id: 'att2',
            runId: 'run-replay-1',
            requestKey: 'stage-key-1',
            operation: 'generation',
            provider: 'anthropic',
            model: 'claude-fable-5',
            reservedUsd: 0.5,
            observedUsd: 0.2,
            state: 'settled',
            reason: 'incomplete',
            createdAt: '2026-12-08T10:00:10Z',
            day: '2026-12-08',
          },
        },
      },
      result: undefined,
    }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":"carbon_won_on_replay"}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    }), { status: 200 }));
    openai.mockClear();
    anthropic.mockClear();
    const replayed = await ai.generateText({
      task: 'idea_generation',
      modelChain: [
        { provider: 'openai', model: 'gpt-6-astra' },
        { provider: 'anthropic', model: 'claude-fable-5' },
        { provider: 'google', model: 'gemini-4-carbon' },
      ],
      system: 'Ideate.',
      prompt: 'Topic.',
      maxTokens: 1000,
      spendContext: { agentId: 'replay-agent', operation: 'generation', runId: 'run-replay-1', requestKey: 'stage-key-1', runLimitUsd: 3 },
    });
    expect(replayed.provider).toBe('google');
    expect(replayed.text).toBe('{"ok":"carbon_won_on_replay"}');
    expect(openai).not.toHaveBeenCalled();
    expect(anthropic).not.toHaveBeenCalled();
  });

  it('caps claude-fable-5 effort on copy_judgment and idea_judgment', async () => {
    const openai = vi.fn();
    const anthropic = vi.fn().mockImplementation(async () => ({
      content: [{ type: 'text', text: '{"ok":true}' }],
      stop_reason: 'end_turn',
    }));
    const ai = await loadGeneratorWithAiMocks(openai, anthropic);
    process.env.ANTHROPIC_API_KEY = 'ant';

    await ai.generateText({
      task: 'copy_judgment',
      modelChain: [{ provider: 'anthropic', model: 'claude-fable-5' }],
      system: 'Judge.',
      prompt: 'Drafts.',
      maxTokens: 8192,
    });
    expect(anthropic.mock.calls[0][0].output_config?.effort).toBe('medium');

    await ai.generateText({
      task: 'idea_judgment',
      modelChain: [{ provider: 'anthropic', model: 'claude-fable-5' }],
      system: 'Compare.',
      prompt: 'Premises.',
      maxTokens: 640,
    });
    expect(anthropic.mock.calls[1][0].output_config?.effort).toBe('low');
  });
});
