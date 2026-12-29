import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkReleaseAsync, startReleaseNotifications } from "../../src/services/release-notifications.js";
import type { IRegisteredChannel } from "../../src/shared/types/channel.types.js";

let dir: string;
const release = (tag_name = "v0.10.0", draft = false, prerelease = false) =>
  Response.json({ tag_name, draft, prerelease });
const channel = (id: string): IRegisteredChannel => ({
  platform: "telegram", channelId: id, permission: "full", receiveNotifications: true, createdAt: "", updatedAt: "",
});
function setup(channels = [channel("1")]) {
  const request = vi.fn(async () => release());
  vi.stubGlobal("fetch", request);
  const send = vi.fn(async (_id: string, _message: string): Promise<string | null> => "delivered");
  const opts = { statePath: join(dir, "alerts.json"), channels: () => channels,
    knownChats: () => ["1", "2", "-3"], send, warn: vi.fn() };
  const run = (installed = "0.9.9") => checkReleaseAsync(opts, installed, new AbortController().signal);
  return { run, send, request, opts };
}
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "bdb-release-")); });
afterEach(async () => { vi.unstubAllGlobals(); await rm(dir, {recursive:true,force:true}); });

describe("stable release notifications", () => {
  it("uses numeric version ordering and remembers recipients across restarts", async () => {
    const first = setup([channel("1"),channel("1")]);
    await first.run();
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(first.send).toHaveBeenCalledWith("1", expect.stringContaining("https://github.com/mistrjirka/BlackDogBot/releases/tag/v0.10.0"));
    const next = setup([channel("1"),channel("2")]);
    await next.run();
    expect(next.send.mock.calls.map(([id]) => id)).toEqual(["2"]);
    next.request.mockResolvedValueOnce(release("v0.10.1"));
    await next.run();
    await next.run();
    expect(next.send.mock.calls.map(([id]) => id)).toEqual(["2","1","2"]);
  });
  it("skips current, older, malformed, draft and prerelease versions", async () => {
    const {run,send,request} = setup();
    for (const response of [release("v0.9.9"),release("v0.9.8"),release("v0.10.1-rc.1"),
      release("v99.0.0\ninvalid"),release("v1.0.0",true),release("v1.0.0",false,true)]) {
      request.mockResolvedValueOnce(response);
      await run();
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("never falls back to unknown, group, muted, read-only or Discord channels", async () => {
    const {run,send,request} = setup([channel("123"),channel("-3"),{...channel("1"),permission:"read_only"},
      {...channel("1"),platform:"discord"},{...channel("2"),receiveNotifications:false}]);
    await run();
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("retries rejected deliveries but leaves queued messages to the outbox", async () => {
    const {run,send} = setup([channel("1"),channel("2")]);
    send.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("queued-123");
    await run(); await run();
    expect(send.mock.calls.map(([id]) => id)).toEqual(["1","2","1"]);
  });
  it("checks again after a GitHub outage", async () => {
    const {run,send,request} = setup();
    request.mockResolvedValueOnce(new Response("", {status:503}));
    await expect(run()).rejects.toThrow("HTTP 503");
    await run();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not deliver after shutdown", async () => {
    const {send,opts,request} = setup();
    const stop = startReleaseNotifications(opts);
    stop();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(send).not.toHaveBeenCalled();
  });
});
