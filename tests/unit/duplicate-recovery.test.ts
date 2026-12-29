import { afterEach, describe, expect, it, vi } from "vitest";
import { tool, type LanguageModel, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { BaseAgentBase, EDuplicateLoopAction, type OnDuplicateToolLoopCallback } from "../../src/agent/base-agent.js";
import { DuplicateLoopHandler, type ReviewState } from "../../src/agent/duplicate-loop-handler.js";
import { getDuplicateToolCallLoopInfo, DUPLICATE_ADVICE_PREFIX } from "../../src/utils/prepare-step.js";
import { AiProviderService } from "../../src/services/ai-provider.service.js";
import * as retry from "../../src/utils/llm-retry.js";

const history: ModelMessage[] = [{role:"user",content:"Check readings"}];
for (const toolCallId of ["one","two","three"]) {
  history.push({role:"assistant",content:[{type:"tool-call",toolName:"read",toolCallId,input:{}}]},
    {role:"tool",content:[{type:"tool-result",toolName:"read",toolCallId,output:{type:"json",value:{result:"pending"}}}]});
}
const loop = getDuplicateToolCallLoopInfo(3,history);
const state = (): ReviewState => ({activeSignature:null,adviserAttemptsRemaining:2});
function mockReview(verdict: string) {
  vi.spyOn(AiProviderService.getInstance(),"getModel").mockReturnValue(new MockLanguageModelV4());
  return vi.spyOn(retry,"generateObjectWithRetryAsync").mockResolvedValue({
    object:{verdict, evidence:"observed result", recommendation:"inspect a different source"},
  });
}
afterEach(()=>vi.restoreAllMocks());

describe("progress evaluation",()=>{
  it.each(["progress","waiting","uncertain"])("continues on %s and spaces reviews apart",async verdict=>{
    const ask=mockReview(verdict);
    const handler=new DuplicateLoopHandler();
    const s=state();
    for(const n of [3,4,5,6,7]) {
      expect(await handler.handleAsync(loop,n,history,s)).toBe(EDuplicateLoopAction.Continue);
    }
    expect(ask).toHaveBeenCalledTimes(2);
    expect(s.adviserAttemptsRemaining).toBe(2);
  });

  it("provides both the original task and the latest steering to the reviewer", async () => {
    const ask = mockReview("progress");
    const messages: ModelMessage[] = [{role:"user", content:"[STEER] Check that now"}, ...history.slice(1)];
    await new DuplicateLoopHandler().handleAsync(loop, 3, messages, state(), undefined, "Check the weather display");
    expect(JSON.parse(String(ask.mock.calls[0][0].prompt))).toMatchObject({
      originalTask: "Check the weather display", currentTask: "[STEER] Check that now",
    });
  });

  it("only stops after two attempted recoveries and a third stuck verdict",async()=>{
    const ask=mockReview("stuck");
    const handler=new DuplicateLoopHandler();
    const s=state();
    const messages: ModelMessage[]=[{role:"user",content:"old task".repeat(90000)},...history];
    for(const n of [3,5]) expect(await handler.handleAsync(loop,n,messages,s)).toMatchObject({recommendation:"inspect a different source"});
    expect(ask.mock.calls[0][0].tools).toBeUndefined();
    expect(ask.mock.calls[0][0].prompt).not.toContain("old task");
    expect(JSON.parse(String(ask.mock.calls[1][0].prompt))).toMatchObject({
      previousAdvice:"inspect a different source",currentTask:"Check readings",duplicateCount:3});
    expect(await handler.handleAsync(loop,7,messages,s)).toBe(EDuplicateLoopAction.HardStop);
    expect(ask).toHaveBeenCalledTimes(3);
    handler.reset(s);
    expect(s.previousAdvice).toBeUndefined();
    expect(s.adviserAttemptsRemaining).toBe(2);
  });

  it("resets escalation when progress resumes even after a prior recovery",async()=>{
    const ask=mockReview("stuck");
    const s=state(), handler=new DuplicateLoopHandler();
    await handler.handleAsync(loop,3,history,s);
    ask.mockResolvedValue({object:{verdict:"progress",evidence:"advanced",recommendation:""}});
    expect(await handler.handleAsync(loop,6,history,s)).toBe(EDuplicateLoopAction.Continue);
    expect(s.adviserAttemptsRemaining).toBe(2);
    expect(s.previousAdvice).toBeUndefined();
  });

  it("does not count a provider failure as stuck and propagates cancellation",async()=>{
    const ask=mockReview("waiting");
    ask.mockRejectedValueOnce(new Error("offline"));
    const s=state(), handler=new DuplicateLoopHandler();
    expect(await handler.handleAsync(loop,3,history,s)).toBe(EDuplicateLoopAction.Continue);
    expect(s.adviserAttemptsRemaining).toBe(2);
    const controller=new AbortController();
    ask.mockImplementation(async()=>{controller.abort();return {object:{verdict:"stuck",evidence:"stale",recommendation:"late"}}});
    await expect(handler.handleAsync(loop,7,history,s,controller.signal)).rejects.toMatchObject({name:"AbortError"});
  });

  it("keeps all tools, reduces actual SDK context and persists what the next step sees",async()=>{
    const snapshots: ModelMessage[][]=[];
    const lookup=vi.fn(async()=>({result:"ready"}));
    const adviser=vi.fn(async()=>({recommendation:"check another source"}));
    const model=new MockLanguageModelV4({doGenerate:async options=>{
      expect(options.tools?.map(t=>t.name)).toEqual(["read","other"]);
      const prompt=JSON.stringify(options.prompt);
      expect(prompt).toContain(DUPLICATE_ADVICE_PREFIX);
      expect(prompt).toContain("three");
      expect(prompt).not.toContain('"toolCallId":"one"');
      const more=!prompt.includes('"toolCallId":"four"');
      return {content:more?[{type:"tool-call" as const,toolName:"other",toolCallId:"four",input:"{}"}]:
        [{type:"text" as const,text:"done"}],finishReason:more?{unified:"tool-calls" as const,raw:"tool_calls"}:
        {unified:"stop" as const,raw:"stop"},usage:{inputTokens:{total:200},outputTokens:{total:10}},warnings:[]};
    }});
    class Agent extends BaseAgentBase {
      constructor(llm:LanguageModel,callback:OnDuplicateToolLoopCallback) {
        super({maxSteps:4,contextWindow:32000,onDuplicateToolLoop:callback});
        const stub=tool({inputSchema:z.object({}),execute:lookup});
        this._buildAgent(llm,"Check readings",{read:stub,other:stub});
        this.setMessagesSink(m=>snapshots.push(m));
      }
      run(){return this._agent!.generate({messages:history.slice(0,-2)});}
    }
    const first=model.doGenerate;
    let initial=true;
    model.doGenerate=async opts=>{
      if(!initial)return first(opts);
      initial=false;
      return {content:[{type:"tool-call",toolName:"read",toolCallId:"three",input:"{}"}],
        finishReason:{unified:"tool-calls",raw:"tool_calls"},usage:{inputTokens:{total:200},outputTokens:{total:10}},warnings:[]};
    };
    lookup.mockResolvedValueOnce({result:"pending"});
    const result=await new Agent(model,adviser).run();
    expect(result.text).toBe("done");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(adviser).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(snapshots.at(-1))).toContain("check another source");
  });
});
