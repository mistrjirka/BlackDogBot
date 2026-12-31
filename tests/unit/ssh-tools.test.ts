import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, readFile, rm, symlink, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sshRunTool, sshEditTool, sshCopyTool } from "../../src/tools/ssh.tool.js";
import { CRON_VALID_TOOL_NAMES } from "../../src/shared/schemas/tool-schemas.js";
import { isToolAllowed } from "../../src/helpers/tool-registry.js";
import { SkillLoaderService } from "../../src/services/skill-loader.service.js";

let dir: string;
const opts = { toolCallId: "test", messages: [] };
const host = "user@lab";
async function fixture(name: string, body: string) {
  const file = join(dir, name);
  await writeFile(file, "#!/bin/sh\nset -eu\n" + body, {mode: 0o700});
  return file;
}

describe("SSH workflow", () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ssh-tool-"));
    vi.stubEnv("PATH", dir + ":" + process.env.PATH);
    vi.stubEnv("TEST_SSH_DIR", dir);
    vi.stubEnv("SSH_ASKPASS", "");
    await fixture("ssh", 'printf "%s\\n" "$@" > "$TEST_SSH_DIR/args"\nexec python3 -');
    await fixture("scp", 'printf "%s\\n" "$@" > "$TEST_SSH_DIR/args"');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, {recursive: true, force: true});
  });
  it("keeps passwords out of the schema, uses OpenSSH defaults and pipes literal source", async () => {
    const script = "print('''{{ params.winddir }} $1 \"SZ\"''')";
    const input = sshRunTool.inputSchema.parse({ host, script, interpreter: "python3", container: "ha" });
    expect(input.auth).toBe("passwordless");
    expect(await sshRunTool.execute!(input, opts)).toMatchObject({ ok: true, stdout: '{{ params.winddir }} $1 "SZ"\n' });
    const args = (await readFile(join(dir, "args"), "utf8")).trim().split("\n");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args.slice(-7)).toEqual([host,"docker","exec","-i","ha","python3","-"]);
    expect(args.slice(0, args.indexOf(host))).not.toContain("-i");
    expect(sshRunTool.inputSchema.safeParse({ host, script, password: "example" }).success).toBe(false);
    for (const invalid of ["-V", "host name", "name@host:2222", "user:pass@lab"]) {
      expect(sshRunTool.inputSchema.safeParse({host:invalid, script}).success).toBe(false);
    }
  });
  it("only enables the operator's prompt helper on explicit request", async () => {
    const input = sshRunTool.inputSchema.parse({host, script:"true", auth:"askpass"});
    await fixture("ssh", 'cat >/dev/null\ncase "$*" in *BatchMode=yes*) exit 0;; *) exit 1;; esac');
    expect(await sshRunTool.execute!(input, opts)).toMatchObject({ok:true});
    await fixture("ssh", 'cat >/dev/null\necho "Permission denied (publickey,password)" >&2; exit 255');
    expect(await sshRunTool.execute!(input, opts)).toMatchObject({ok:false, error:expect.stringContaining("SSH_ASKPASS")});
    const helper = await fixture("ask", 'touch "$TEST_SSH_DIR/asked"');
    vi.stubEnv("SSH_ASKPASS", helper);
    await fixture("ssh", 'cat >/dev/null\ncase "$*" in *BatchMode=no*) test "$SSH_ASKPASS_REQUIRE" = force; "$SSH_ASKPASS";; esac');
    expect(await sshRunTool.execute!({...input,auth:"passwordless"}, opts)).toMatchObject({ok:true});
    await expect(stat(join(dir,"asked"))).rejects.toMatchObject({code:"ENOENT"});
    expect(await sshRunTool.execute!(input, opts)).toMatchObject({ok:true});
    expect((await stat(join(dir, "asked"))).isFile()).toBe(true);
  });
  it("previews and edits one literal match, preserving CRLF, mode and surrounding lines", async () => {
    const path = join(dir, "sample 'config'");
    const original = "name: x\r\n  direction: 294\r\nnext: true\r\n";
    await writeFile(path, original, {mode:0o640});
    const input = sshEditTool.inputSchema.parse({ host, path, oldText:"  direction: 294\n", newText:"  direction: 'SZ'\n  degrees: 294\n" });
    expect(await sshEditTool.execute!(input, opts)).toMatchObject({ok:true, stdout:expect.stringContaining("Preview only")});
    expect(await readFile(path, "utf8")).toBe(original);
    const apply = {...input, apply:true};
    expect(await sshEditTool.execute!(apply, opts)).toMatchObject({ok:true});
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(await sshEditTool.execute!(apply, opts)).toMatchObject({ok:false});
    expect(await sshEditTool.execute!({...apply,oldText:":"}, opts)).toMatchObject({ok:false});
    await symlink(path, path+".link");
    expect(await sshEditTool.execute!({...apply,path:path+".link",oldText:"next"}, opts)).toMatchObject({ok:false});
    expect(await readFile(path, "utf8")).toBe("name: x\r\n  direction: 'SZ'\r\n  degrees: 294\r\nnext: true\r\n");
  });
  it("passes remote folder paths literally and relays transfers through this machine", async () => {
    const input = sshCopyTool.inputSchema.parse({fromHost:host, fromPath:"/tmp/a b", toHost:"other", toPath:"/tmp/out", recursive:true});
    expect(await sshCopyTool.execute!(input, opts)).toMatchObject({ok:true});
    expect((await readFile(join(dir, "args"), "utf8")).trim().split("\n").slice(-5))
      .toEqual(["-3","-r","--","user@lab:/tmp/a b","other:/tmp/out"]);
    expect(sshCopyTool.inputSchema.safeParse({...input,fromPath:"/tmp/*"}).success).toBe(false);
    expect(await sshCopyTool.execute!({...input,fromHost:undefined,toHost:undefined}, opts)).toMatchObject({ok:false});
  });
  it("reports exit status and bounds large results", async () => {
    const input = sshRunTool.inputSchema.parse({host, interpreter:"python3",script:"print('x'*80000)\nraise SystemExit(4)"});
    expect(await sshRunTool.execute!(input, opts)).toMatchObject({ok:false,exitCode:4,truncated:true});
  });
  it("stops a running local client on cancellation", async () => {
    await fixture("ssh", "sleep 15");
    const controller = new AbortController();
    const input = sshRunTool.inputSchema.parse({host, script:"true"});
    const call = sshRunTool.execute!(input, {...opts,abortSignal:controller.signal});
    controller.abort();
    expect(await call).toMatchObject({ok:false,error:expect.stringContaining("cancelled")});
  }, 3000);
  it("makes tools selectable in schedules and blocks read-only channels", () => {
    for (const name of ["ssh_run", "ssh_edit", "ssh_copy"]) {
      expect(CRON_VALID_TOOL_NAMES).toContain(name);
      expect(isToolAllowed(name,"read_only")).toBe(false);
      expect(isToolAllowed(name,"full")).toBe(true);
    }
  });
  it("discovers the bundled SSH skill by its short description", async () => {
    const loader = SkillLoaderService.getInstance();
    await loader.loadAllSkillsAsync();
    expect(loader.getAvailableSkill("ssh")?.frontmatter.description).toMatch(/passwordless/);
    expect(await loader.loadSkillInstructionsAsync("ssh")).toContain("ssh_edit");
  });
});
