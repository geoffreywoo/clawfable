import { afterEach, expect, it, vi } from 'vitest';
const reservation = { id:'attempt',day:'2026-09-07',context:{agentId:'13',operation:'generation',runId:'r'} };
const reserve=vi.fn(), update=vi.fn(), create=vi.fn();
async function setup() {
  vi.resetModules(); vi.stubEnv('OPENAI_API_KEY','test-key'); vi.stubEnv('ANTHROPIC_API_KEY',''); vi.stubEnv('AI_BUDGET_TEST_ENFORCE','true');
  vi.doMock('@/lib/ai-budget',async()=>({...await vi.importActual<any>('@/lib/ai-budget'),reserveAiAttempt:reserve,updateAiAttempt:update}));
  vi.doMock('openai',()=>({default:class {responses={create};}}));
  reserve.mockResolvedValue(reservation);update.mockResolvedValue(undefined);
  return (await import('@/lib/ai')).generateText;
}
const options={system:'Write',prompt:'Copy',maxTokens:100,spendContext:reservation.context,
  modelChain:[{provider:'openai' as const,model:'gpt-5.6'},{provider:'openai' as const,model:'gpt-5.5'},{provider:'openai' as const,model:'gpt-5.6-sol'}]};
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();vi.resetAllMocks();vi.doUnmock('openai');vi.doUnmock('@/lib/ai-budget');});
it('charges both attempts and retains unknown usage from a failed dispatch',async()=>{
 const generate=await setup();create.mockRejectedValueOnce(new Error('transport interrupted')).mockResolvedValueOnce({status:'completed',output_text:'Ready',usage:{input_tokens:100,output_tokens:20}});
 await generate(options);expect(reserve).toHaveBeenCalledTimes(2);
 expect(update.mock.calls.some(([,patch])=>patch.state==='released')).toBe(false);
 expect(update.mock.calls.some(([,patch])=>patch.state==='settled'&&patch.observedUsd>0)).toBe(true);
});
it('never dispatches when pricing or durable admission is unavailable',async()=>{
 const generate=await setup();const {AiBudgetError}=await import('@/lib/ai-budget');reserve.mockRejectedValue(new AiBudgetError('budget_unavailable'));
 await expect(generate(options)).rejects.toThrow('budget_unavailable');expect(create).not.toHaveBeenCalled();
});
it('allows at most one provider fallback for the budget account',async()=>{
 const generate=await setup();create.mockRejectedValue(new Error('transport interrupted'));
 await expect(generate(options)).rejects.toThrow();expect(create).toHaveBeenCalledTimes(2);expect(reserve).toHaveBeenCalledTimes(2);
});
it('releases only an attempt proven undispatched when storage consumed its deadline',async()=>{
 const generate=await setup();vi.useFakeTimers();reserve.mockImplementation(async()=>{vi.setSystemTime(Date.now()+1000);return reservation;});
 await expect(generate({...options,timeoutMs:100})).rejects.toThrow('deadline');expect(create).not.toHaveBeenCalled();
 expect(update).toHaveBeenCalledWith(reservation,expect.objectContaining({state:'released',reason:'not_dispatched_deadline'}));
});
it('keeps a dispatched unknown-usage response reserved',async()=>{
 const generate=await setup();create.mockResolvedValue({status:'completed',output_text:'Ready'});
 await generate(options);expect(update).toHaveBeenLastCalledWith(reservation,expect.objectContaining({state:'dispatched',observedUsd:null}));
});
it('rejects missing attribution before a provider attempt',async()=>{
 const generate=await setup();await expect(generate({...options,spendContext:undefined})).rejects.toThrow('attribution_missing');expect(create).not.toHaveBeenCalled();
});

it('keeps the model task in the durable reservation so generation spend remains explainable', async () => {
 const generate = await setup();
 create.mockResolvedValue({status:'completed',output_text:'Ready',usage:{input_tokens:100,output_tokens:20}});
 await generate({...options,task:'idea_generation'});
 expect(reserve).toHaveBeenCalledWith(expect.objectContaining({operation:'generation',task:'idea_generation'}),expect.anything(),expect.any(Number),expect.any(Number));
});

it('releases unbilled 400 rejections and falls back to the next provider even with requestKey', async () => {
 const generate = await setup();
 create
  .mockRejectedValueOnce(Object.assign(new Error('Your credit balance is too low'), { status: 400, error: { error: { type: 'invalid_request_error' } } }))
  .mockResolvedValueOnce({ status: 'completed', output_text: 'Recovered', usage: { input_tokens: 100, output_tokens: 20 } });
 const result = await generate({ ...options, spendContext: { ...reservation.context, requestKey: 'req-400-fallback' } });
 expect(result.text).toBe('Recovered');
 expect(result.model).toBe('gpt-5.5');
 expect(create).toHaveBeenCalledTimes(2);
 expect(update).toHaveBeenCalledWith(reservation, expect.objectContaining({ state: 'released', observedUsd: 0, reason: 'provider_error' }));
});

it('keeps ambiguous 500 errors fenced when requestKey is set', async () => {
 const generate = await setup();
 create.mockRejectedValueOnce(Object.assign(new Error('Upstream error'), { status: 500 }));
 await expect(generate({ ...options, spendContext: { ...reservation.context, requestKey: 'req-500-fence' } })).rejects.toThrow('Upstream error');
 expect(create).toHaveBeenCalledTimes(1);
 expect(update).not.toHaveBeenCalledWith(reservation, expect.objectContaining({ state: 'released' }));
});
