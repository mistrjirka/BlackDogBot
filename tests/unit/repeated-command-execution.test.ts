import { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";
import { runCmdTool } from "../../src/tools/run-cmd.tool.js";
import { CommandProcessService } from "../../src/services/command-process.service.js";

afterEach(() => vi.restoreAllMocks());

describe("verification calls still reach the executor", () => {
  it.each(["systemctl status demo", "curl http://localhost/status", "tail -n 10 log", "cat status"])(
    "can see changed output on a repeated %s", async command => {
      const service = CommandProcessService.getInstance();
      const spawn = vi.spyOn(service, "spawnProcessAsync").mockResolvedValue({handleId:"next", child:new ChildProcess(), status:"running"});
      vi.spyOn(service, "getStatus").mockReturnValue({
        status:"completed", exitCode:0, pid:null, signal:null, startedAt:"", durationMs:10,
        stdoutBytes:5, stderrBytes:0, error:null,
      });
      vi.spyOn(service, "getOutput").mockImplementation((_id, stream) => ({data:stream==="stdout"?"ready":"",truncated:false}));
      vi.spyOn(service, "removeHandle").mockImplementation(()=>undefined);
      const input = { command, mode:"foreground" as const, cwd:"/tmp", timeout:1000 };
      const messages: ModelMessage[] = [
        {role:"user",content:"Wait until ready"},
        {role:"assistant",content:[{type:"tool-call",toolName:"run_cmd",toolCallId:"before",input}]},
        {role:"tool",content:[{type:"tool-result",toolName:"run_cmd",toolCallId:"before",
          output:{type:"json",value:{exitCode:0,stdout:"pending"}}}]},
      ];
      const result = await runCmdTool.execute!(input,{messages,toolCallId:"after"});
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({stdout:"ready"});
    });
});
