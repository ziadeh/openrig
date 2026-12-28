import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { replaceWindowsFilePreservingMetadata } from "../src/domain/windows-owned-text.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";

// A Chinese account name on an English Windows leaves a TEMP the system ANSI code page cannot spell, and Add-Type's
// csc.exe cannot write the owned-text helper there. On a Chinese code page this passes without the fix too.
const callerTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  process.env.TEMP = callerTemp.TEMP;
  process.env.TMP = callerTemp.TMP;
});

it.runIf(process.platform === "win32")("replaces a text file with a Unicode TEMP", ctx => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-owned-text-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "config.json");
  const staging = join(dir, "config.json.new");
  writeFileSync(target, "old");
  writeFileSync(staging, "new");

  // Hosted Windows runners enable short names on the profile volume but not the workspace volume.
  const parent = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Temp") : tmpdir();
  const temp = mkdtempSync(join(parent, "用户 临时 "));
  cleanup.push(() => rmSync(temp, { recursive: true, force: true }));
  process.env.TEMP = temp;
  process.env.TMP = temp;

  // Check the volume independently of the helper under test. Short names can be disabled.
  const availability = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $ansi = [Text.Encoding]::Default
    function CanSpell($path) { $path -and $ansi.GetString($ansi.GetBytes($path)) -ceq $path }
    if (-not (CanSpell $env:TEMP)) {
      $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath
      if (-not (CanSpell $short)) { 'unavailable' }
    }
  `], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (availability.trim() === "unavailable") ctx.skip("TEMP has no ANSI-representable long or short path");

  replaceWindowsFilePreservingMetadata(target, staging);
  expect(readFileSync(target, "utf8")).toBe("new");
}, 60000);

/** The accounts each path's ACL lets in, by SID, and this account's own. Read with .NET, not with the helper under test. */
function allowedAccounts(paths: string[]): { me: string; allowed: string[][] } {
  const [me, ...allowed] = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    [Console]::WriteLine([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    foreach ($path in $env:ACL_PATHS.Split('|')) {
      if ([IO.Directory]::Exists($path)) { $acl = [IO.Directory]::GetAccessControl($path) } else { $acl = [IO.File]::GetAccessControl($path) }
      $sids = @()
      foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow') { $sids += $rule.IdentityReference.Value }
      }
      [Console]::WriteLine([string]::Join(',', $sids))
    }
  `], { encoding: "utf8", env: { ...process.env, ACL_PATHS: paths.join("|") }, windowsHide: true, timeout: 10_000 }).trimEnd().split(/\r?\n/);
  return { me: me!, allowed: allowed.map(line => [...new Set(line.split(","))]) };
}

// rig auth login keeps a sign-in's auth.json in <home>/auth-login/<attempt> until it's saved. In a Codex home that other
// accounts can read, that folder must not pass their access on (#3628).
it.runIf(process.platform === "win32")("a Codex sign-in's folder and login let in only this account, in a home that others can read", async () => {
  const users = "S-1-5-32-545"; // BUILTIN\Users
  const root = mkdtempSync(join(tmpdir(), "openrig-login-acl-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), bin = join(root, "bin"), plain = join(home, "plain");
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(bin, "codex.exe"), ""); // only looked up: nothing is started
  execFileSync("icacls", [home, "/grant", `*${users}:(OI)(CI)R`], { windowsHide: true, timeout: 10_000, stdio: "pipe" });
  mkdirSync(plain);
  writeFileSync(join(plain, "auth.json"), "{}");

  // A fresh copy of the modules: the helper the test above compiled went with its TEMP.
  vi.resetModules();
  const { authLogin, resolveCodexHome } = await import("../src/domain/codex-auth.js");
  const codex = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, signalCode: null, stdout: new PassThrough(), kill: () => true });
  let started = false;
  const login = authLogin(resolveCodexHome({ CODEX_HOME: home }), "work", { env: { PATH: bin }, spawn: (() => { started = true; return codex; }) as never });
  try {
    // authLogin has made the attempt's folder and started codex by the time it returns its promise. Codex would now write its login.
    if (!started) expect(await login).toBe("codex started"); // it has ended already: show its reason
    const attempts = readdirSync(join(home, "auth-login"));
    expect(attempts).toHaveLength(1);
    const attempt = join(home, "auth-login", attempts[0]!), auth = join(attempt, "auth.json");
    writeFileSync(auth, "{}");
    const { me, allowed } = allowedAccounts([plain, join(plain, "auth.json"), join(home, "auth-login"), attempt, auth]);
    rmSync(auth); // nothing to save
    expect(allowed[0]).toContain(users); // what a folder and file in this home get otherwise
    expect(allowed[1]).toContain(users);
    expect(allowed.slice(2)).toEqual([[me], [me], [me]]);
  } finally {
    codex.exitCode = 1;
    codex.emit("exit", 1);
    codex.emit("close", 1);
  }
  expect((await login).outcome).toBe("failed");
}, 60000);

/** A file's owner and this account, by SID. Read with .NET, not with the helper under test. */
function ownerOf(file: string): { owner: string; me: string } {
  const [me, owner] = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    [Console]::WriteLine([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    [Console]::WriteLine([IO.File]::GetAccessControl($env:OWNED_FILE).GetOwner([Security.Principal.SecurityIdentifier]).Value)
  `], { encoding: "utf8", env: { ...process.env, OWNED_FILE: file }, windowsHide: true, timeout: 10_000 }).trimEnd().split(/\r?\n/);
  return { owner: owner!, me: me! };
}

// A question put to Windows, for a branch that isn't merged: does rig auth save refuse a login that Codex wrote in an
// administrator shell? Green is yes. Red shows what was different. GitHub's Windows runner is such a shell.
it.runIf(process.platform === "win32")("rig auth save refuses an auth.json made in an administrator shell, and takes the same file once this account owns it", async () => {
  const administrators = "S-1-5-32-544"; // BUILTIN\Administrators
  const home = mkdtempSync(join(tmpdir(), "openrig-login-owner-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const auth = join(home, "auth.json");
  const setOwner = (sid: string) => execFileSync("icacls", [auth, "/setowner", `*${sid}`], { windowsHide: true, timeout: 10_000, stdio: "pipe" });

  // A fresh copy of the modules: the helper the first test compiled went with its TEMP.
  vi.resetModules();
  const { authSave, resolveCodexHome } = await import("../src/domain/codex-auth.js");
  const { windowsAuthFile } = await import("../src/domain/windows-owned-text.js");
  const paths = resolveCodexHome({ CODEX_HOME: home });
  const save = (name: string) => {
    const answer = authSave(paths, name);
    return answer.ok ? "saved" : answer.reason;
  };
  // The save's own first step, once before the question: a helper that can't be compiled or run throws here, and isn't
  // taken for a refusal.
  windowsAuthFile("auth-directory", paths.profileDir);

  // A new file, as any program here makes it.
  writeFileSync(auth, "{}");
  const { owner: madeBy, me } = ownerOf(auth);
  const newFileOwner = madeBy === administrators ? "Administrators" : madeBy === me ? "this account" : "another account";
  if (madeBy !== administrators) setOwner(administrators); // the save's answer is still worth having
  const theirs = { ownerIsAdministrators: ownerOf(auth).owner === administrators, save: save("theirs") };

  // The same file with only its owner changed: what explains the refusal, and the way out of it.
  setOwner(me);
  const mine = { ownerIsMe: ownerOf(auth).owner === me, save: save("mine") };

  console.log("windows login owner check:", JSON.stringify({ newFileOwner, theirs, mine }));
  expect({ newFileOwner, theirs, mine }).toEqual({
    newFileOwner: "Administrators",
    theirs: { ownerIsAdministrators: true, save: "io_error" },
    mine: { ownerIsMe: true, save: "saved" },
  });
}, 60000);
