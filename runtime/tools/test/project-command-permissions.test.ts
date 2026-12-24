import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { ApprovalDecision, ShellCommandApprovalPayload } from "../../session/src/events.ts"
import type { SandboxMode } from "../../session/src/session-state.ts"
import { createExecuteToolCall, registerShellTools, RenderRegistry, ShellRouter, ToolRegistry, type ShellStart, type ToolCallContext } from "../src/index.ts"
import { commandCandidate, diagnoseCommandPermissions, emptyCommandPermissions, evaluateMcpPermission, formatJsonSyntaxError, parseCommandEntry, validateCommandPermissions } from "../src/shell/command-permissions.ts"
import { splitCommand } from "../src/shell/command-prefix-tree.ts"
import { ProjectCommandPermissionStore } from "../src/shell/project-permission-store.ts"

/** 校验规则数据、保守拆分和最长可接受前缀。 */
function validateRules(): void {
  const candidate = (shell: ShellCommandApprovalPayload["shell"], text: string) =>
    commandCandidate(shell, splitCommand(shell, text)[0])
  for (const [text, pattern] of [["git stash", "git stash"], ["git stash pop", "git stash pop"],
    ["npm run build -- --watch", "npm run build"], ["docker compose up -d", "docker compose up"]]) {
    assert.equal(candidate("bash", text).pattern, pattern)
    assert.equal(candidate("bash", text).matchType, "prefix")
  }
  assert.equal(candidate("pwsh", "GIT.EXE PUSH origin main").entry, "Pwsh(git push)")
  for (const text of ["git remote -v", "git --version", "npm run", "git clean -f", "git status > a.txt",
    "git status $(whoami)", "git status $VAR", "git status (whoami)", 'git status "open', "git status 2>&1"]) {
    assert.equal(candidate("bash", text).matchType, "exact", text)
  }
  assert.equal(candidate("pwsh", "git status @args").matchType, "exact")
  assert.equal(splitCommand("bash", "if true; then git push; fi").length, 1)
  assert.equal(splitCommand("bash", "cat <<EOF\ntext\nEOF\npwd").length, 1)
  assert.equal(splitCommand("bash", 'echo "a && b"; git status >a && pwd').length, 3)
  const redirect = splitCommand("bash", "git status &>a && pwd")
  assert.deepEqual(redirect.map(segment => segment.prefixEligible), [false, true])
  const substitution = splitCommand("bash", "git status " + String.fromCharCode(96) + "whoami; pwd" +
    String.fromCharCode(96) + " && git push")
  assert.deepEqual(substitution.map(segment => segment.prefixEligible), [false, true])

  const syntaxSource = '{\n  "version": 1,\n  "allow": {\n    "sandbox": { "prefix": ["Bash(git push)",] }\n  }\n}'
  let syntaxError: unknown
  try { JSON.parse(syntaxSource) } catch (error) { syntaxError = error }
  const syntaxDiag = formatJsonSyntaxError(syntaxSource, syntaxError)
  assert.match(syntaxDiag.message, /第 \d+ 行第 \d+ 列/)
  assert.match(syntaxDiag.detail ?? "", /\^/)

  const badShellDoc = emptyCommandPermissions()
  badShellDoc.allow.sandbox.prefix.push("Fish(ls)")
  const badShellDiag = diagnoseCommandPermissions(badShellDoc)
  assert.equal(badShellDiag.ok, false)
  if (!badShellDiag.ok) {
    assert.match(badShellDiag.message, /allow\.sandbox\.prefix\[0\]/)
    assert.match(badShellDiag.message, /Fish/)
  }
  const badVersionDiag = diagnoseCommandPermissions({ ...emptyCommandPermissions(), version: 2 })
  assert.equal(badVersionDiag.ok, false)
  if (!badVersionDiag.ok) assert.match(badVersionDiag.message, /version 必须为 1/)
  assert.equal(splitCommand("cmd", "dir /s && echo hi").length, 1)
  assert.equal(parseCommandEntry("bAsH(echo (1))", "exact")?.pattern, "echo (1)")
  assert.equal(parseCommandEntry("bash(git status;)", "prefix"), undefined)
  assert.equal(parseCommandEntry("bash(git status && pwd)", "prefix"), undefined)
  assert.equal(parseCommandEntry("bash(git status $X)", "prefix"), undefined)
  assert.equal(parseCommandEntry("Nushell(ls)", "exact"), undefined)
  assert.equal(validateCommandPermissions({ ...emptyCommandPermissions(), extra: true }), undefined)
  const missing = { ...emptyCommandPermissions(), allow: { sandbox: { prefix: [], exact: [] } } }
  assert.equal(validateCommandPermissions(missing), undefined)
  const hash = "a".repeat(64)
  const mcp = emptyCommandPermissions()
  mcp.mcp = { allow: { server: ["tool"] }, deny: { server: ["*"] }, approved: { server: { tool: hash } } }
  assert.deepEqual(validateCommandPermissions(mcp)?.document, mcp)
  assert.equal(evaluateMcpPermission(mcp, "server", "tool", hash), "deny")
  mcp.mcp.deny = {}
  assert.equal(evaluateMcpPermission(mcp, "server", "tool", "b".repeat(64)), "allow")
  mcp.mcp.allow = {}
  assert.equal(evaluateMcpPermission(mcp, "server", "tool", hash), "allow")
  assert.equal(evaluateMcpPermission(mcp, "server", "tool", "b".repeat(64)), "prompt")
  assert.equal(evaluateMcpPermission(mcp, "__proto__", "tool", hash), "prompt")
  for (const [badMcp, expected] of [
    [{ ...mcp.mcp, allow: { server: [""] } }, /mcp\.allow\["server"\]\[0\].*非空/],
    [{ ...mcp.mcp, deny: { "": ["*"] } }, /mcp\.deny\[""\].*不能为空/],
    [{ ...mcp.mcp, approved: { server: { tool: hash.toUpperCase() } } }, /mcp\.approved\["server"\]\["tool"\].*小写/],
  ] as const) {
    const diagnosis = diagnoseCommandPermissions({ ...mcp, mcp: badMcp })
    assert.ok(!diagnosis.ok)
    assert.match(diagnosis.message, expected)
  }
}

/** 通过工具注册入口、文件监听与可控进程后端验证权限流程。 */
async function main(): Promise<void> {
  validateRules()
  const root = await mkdtemp(join(tmpdir(), "minou-command-permissions-"))
  const directory = join(root, "sessions", "default")
  const filePath = join(directory, "permissions.json")
  const store = new ProjectCommandPermissionStore(root)
  const starts: ShellStart[] = []
  const router = new ShellRouter(undefined, undefined, async options => {
    starts.push(options)
    options.onExit(0)
    return { write() {}, kill: async () => options.onExit(null) }
  })
  let kind: ShellCommandApprovalPayload["shell"] = "bash"
  router.resolveShell = () => ({ kind, path: join(root, kind) })
  const tools = new ToolRegistry(), renders = new RenderRegistry()
  let sandboxMode: SandboxMode = "sandbox-full-access"
  let cwd = directory
  registerShellTools(tools, renders, router, () => ({ sandboxMode, cwd }), "processcontainer", store)
  const execute = createExecuteToolCall(tools, renders)
  const requests: (ShellCommandApprovalPayload | undefined)[] = []
  let decision: ApprovalDecision = "approved"
  let beforeDecision: (() => void | Promise<void>) | undefined
  let signal = new AbortController()
  const context: ToolCallContext = { turn: 1, step: 1, blockId: "block", toolCallId: "call", signal: signal.signal,
    processRuntime: { projectId: "default", sessionId: "session", outputDirectory: directory,
      requestApproval: async (_tool, _reason, _context, payload) => {
        requests.push(payload)
        await beforeDecision?.()
        return decision
      },
    },
    toolPermissions: { grant: async () => { throw new Error("测试不会修改会话授权") }, approve: async () => "approved" },
  }
  const invoke = async (command: string, options: object = {}) => {
    requests.length = 0
    return execute("shell", { command, ...options }, { ...context, signal: signal.signal })
  }
  const resultCode = (result: Awaited<ReturnType<typeof execute>>) => result.status === "error" ? result.error.code : result.status
  const readDocument = async () => JSON.parse(await readFile(filePath, "utf8")) as ReturnType<typeof emptyCommandPermissions>
  const expectStatus = async (status: "ready" | "invalid", action: () => Promise<unknown>) => {
    let finished = false
    const unsubscribe = store.subscribe(next => { if (next.projectId === "default" && next.status === status) finished = true })
    try {
      await action()
      for (let count = 0; !finished && count < 100; count++) await delay(25)
      assert.equal(finished, true, status)
      assert.equal((await store.getOrLoad("default")).status, status)
    } finally { unsubscribe() }
  }
  try {
    await mkdir(directory, { recursive: true })
    await mkdir(join(root, "sessions", "old"))
    const old = await store.getOrLoad("old")
    assert.equal(old.status, "invalid")
    assert.equal(old, await store.getOrLoad("old"))
    await assert.rejects(readFile(old.filePath), { code: "ENOENT" })

    await writeFile(filePath, JSON.stringify(emptyCommandPermissions()))
    const pending = store.getOrLoad("default")
    assert.equal(pending, store.getOrLoad("default"))
    assert.equal((await pending).status, "ready")
    assert.equal(await readFile(filePath + ".bak", "utf8"), await readFile(filePath, "utf8"))

    decision = "approved_and_persist"
    assert.equal(resultCode(await invoke("git push origin main")), "success")
    assert.equal(requests[0]?.candidates[0].entry, "Bash(git push)")
    assert.deepEqual((await readDocument()).allow.sandbox.prefix, ["Bash(git push)"])
    assert.equal(await readFile(filePath + ".bak", "utf8"), await readFile(filePath, "utf8"))
    assert.equal(resultCode(await invoke("git push origin dev")), "success")
    assert.equal(requests.length, 0)

    await invoke("npm run build -- --watch")
    assert.equal(requests[0]?.candidates[0].entry, "Bash(npm run build)")
    decision = "approved"
    await invoke("npm run deploy")
    assert.equal(requests[0]?.candidates[0].entry, "Bash(npm run deploy)")
    await store.appendAllowRules("default", "sandbox", [commandCandidate("bash", splitCommand("bash", "git add .")[0])])
    await invoke('pwd && git add . && git pull origin main && echo "hello" > a.txt')
    assert.equal(requests[0]?.autoAllowedCount, 2)
    assert.deepEqual(requests[0]?.candidates.map(rule => rule.entry), ["Bash(git pull)", 'Bash(echo "hello" > a.txt)'])
    await invoke("git pull | sort")
    assert.equal(requests[0]?.autoAllowedCount, 1)
    assert.deepEqual(requests[0]?.candidates.map(rule => rule.entry), ["Bash(git pull)"])

    const compound = "A && B && C && D && E"
    decision = "approved_and_persist"
    await invoke(compound)
    assert.equal(requests[0]?.degradedToFullCommand, true)
    assert.deepEqual((await readDocument()).allow.sandbox.exact, ["Bash(" + compound + ")"])
    await invoke(compound)
    assert.equal(requests.length, 0)
    decision = "approved"
    await invoke("git pull 1 && git pull 2 && git pull 3 && git pull 4 && git pull 5")
    assert.equal(requests[0]?.degradedToFullCommand, false)
    assert.equal(requests[0]?.candidates.length, 1)

    const edited = await readDocument()
    edited.allow.any.prefix.push("Bash(uv sync)", "PowerShell(git.exe status)")
    edited.allow.sandbox.prefix.push("Bash(git status)")
    edited.allow.sandbox.exact.push("Bash(echo (1))")
    edited.allow.unrestricted.prefix.push("Bash(git pull)")
    edited.deny.any.prefix.push("Bash(pwd)", "Bash(rm)")
    edited.deny.unrestricted.prefix.push("Bash(git reset)")
    await writeFile(filePath, JSON.stringify(edited))
    // Force a queued revalidation without depending on watcher timing for the rules below.
    await store.appendAllowRules("default", "sandbox", [])
    for (const command of ["git status > a.txt", "git status $(whoami)", "git pushx origin main", "git pull"]) {
      await invoke(command)
      assert.equal(requests[0]?.candidates[0].matchType, command === "git pull" ? "prefix" : "exact")
    }
    await invoke("git status", { tty: true })
    assert.equal(starts.at(-1)?.tty, true)
    assert.equal(requests.length, 0)
    assert.equal(resultCode(await invoke("pwd && git status")), "APPROVAL_DENIED")
    assert.equal(requests.length, 0)
    await invoke("echo (1)")
    assert.equal(requests.length, 0)
    for (const mode of ["default", "unrestricted"]) {
      await invoke("uv sync --frozen", { mode })
      assert.equal(requests.length, 0)
    }
    await invoke("git push", { mode: "unrestricted" })
    assert.equal(requests[0]?.executionScope, "unrestricted")
    await invoke("git pull", { mode: "unrestricted" })
    assert.equal(requests.length, 0)

    sandboxMode = "full-access"
    const temporary = { mode: "temporary", permissions: { path: { read: [], write: [] }, network: true } }
    let unexpectedApprove = false
    const fullAccessContext: ToolCallContext = {
      ...context,
      toolPermissions: {
        grant: async () => { throw new Error("full-access 不得修改会话授权") },
        approve: async () => { unexpectedApprove = true; return "denied" },
      },
    }
    for (const [command, options] of [
      ["git push", {}],
      ["git push", { mode: "unrestricted" }],
      ["git pull", temporary],
      ["git push", { tty: true }],
    ] as const) {
      requests.length = 0
      assert.equal(resultCode(await execute("shell", { command, ...options }, { ...fullAccessContext, signal: signal.signal })), "success")
      assert.equal(requests.length, 0)
      assert.equal(unexpectedApprove, false)
      assert.equal(starts.at(-1)?.sandbox, undefined)
      assert.equal(starts.at(-1)?.constrained, false)
    }
    for (const command of ["rm tmp", "git reset --hard"]) {
      requests.length = 0
      assert.equal(resultCode(await execute("shell", { command }, { ...fullAccessContext, signal: signal.signal })), "APPROVAL_DENIED")
      assert.equal(requests.length, 0)
    }
    const fullAccessMember: ToolCallContext = {
      ...fullAccessContext,
      teamRuntime: { role: "member", estimateTokens: () => 0, execute: async () => assert.fail("Shell 不调用成员工具") } as ToolCallContext["teamRuntime"],
    }
    requests.length = 0
    assert.equal(resultCode(await execute("shell", { command: "git push", mode: "unrestricted" }, fullAccessMember)), "success")
    assert.equal(requests.length, 0)
    assert.equal(resultCode(await execute("shell", { command: "rm tmp" }, fullAccessMember)), "APPROVAL_DENIED")
    sandboxMode = "sandbox-full-access"
    kind = "powershell"
    await invoke("GIT.EXE STATUS")
    assert.equal(requests.length, 0)
    kind = "pwsh"
    await invoke("git push")
    assert.equal(requests[0]?.candidates[0].entry, "Pwsh(git push)")
    kind = "cmd"
    await invoke("dir /s && echo hi")
    assert.equal(requests[0]?.candidates[0].entry, "Cmd(dir /s && echo hi)")
    kind = "bash"
    const member = {
      ...context, teamRuntime: { role: "member", estimateTokens: () => 0, execute: async () => assert.fail("Shell 不调用成员工具") } as ToolCallContext["teamRuntime"],
    }
    requests.length = 0
    assert.equal(resultCode(await execute("shell", { command: "rm tmp" }, member)), "APPROVAL_DENIED")
    assert.equal(resultCode(await execute("shell", { command: "git push origin main" }, member)), "success")
    assert.equal(resultCode(await execute("shell", { command: "git push", mode: "unrestricted" }, member)), "APPROVAL_DENIED")
    assert.equal(requests.length, 0)
    assert.equal(resultCode(await execute("shell", { command: "curl https://example.com" }, member)), "success")
    assert.equal(requests[0]?.candidates[0].entry, "Bash(curl https://example.com)")

    const valid = await readFile(filePath + ".bak", "utf8")
    decision = "approved_and_persist"
    beforeDecision = async () => { await writeFile(filePath, "{broken") }
    assert.equal(resultCode(await invoke("git fetch")), "success")
    beforeDecision = undefined
    assert.equal(await readFile(filePath, "utf8"), "{broken")
    assert.equal(await readFile(filePath + ".bak", "utf8"), valid)
    decision = "approved"
    await invoke("git fetch")
    assert.deepEqual(requests, [undefined])
    kind = "cmd"
    await invoke("dir /s && echo hi")
    assert.deepEqual(requests, [undefined])
    sandboxMode = "full-access"
    assert.equal(resultCode(await invoke("dir /s && echo hi")), "success")
    assert.equal(requests.length, 0)
    kind = "bash"
    assert.equal(resultCode(await invoke("git fetch")), "success")
    assert.equal(requests.length, 0)
    sandboxMode = "sandbox-full-access"
    await expectStatus("ready", () => writeFile(filePath, valid))
    await expectStatus("invalid", () => unlink(filePath))
    await assert.rejects(readFile(filePath), { code: "ENOENT" })
    const missingState = await store.getOrLoad("default")
    assert.equal(missingState.status, "invalid")
    if (missingState.status === "invalid") assert.equal(missingState.backupState, "valid")
    const restored = await store.repair("default", "restore_backup")
    assert.equal(restored.status, "ready")
    assert.equal(await readFile(filePath, "utf8"), valid)

    await expectStatus("invalid", () => writeFile(filePath, '{\n  "version": 1,\n  broken\n}'))
    const brokenState = await store.getOrLoad("default")
    assert.equal(brokenState.status, "invalid")
    if (brokenState.status === "invalid") {
      assert.equal(brokenState.reason, "invalid_json")
      assert.match(brokenState.message, /第 3 行/)
      assert.match(brokenState.detail ?? "", /\^/)
      assert.equal(brokenState.backupState, "valid")
    }
    await assert.rejects(store.repair("default", "create_default"), /仅当权限表文件缺失/)
    const restoredFromSyntax = await store.repair("default", "restore_backup")
    assert.equal(restoredFromSyntax.status, "ready")
    assert.equal(await readFile(filePath, "utf8"), valid)

    await expectStatus("invalid", async () => { await unlink(filePath); await unlink(filePath + ".bak") })
    const noBackupState = await store.getOrLoad("default")
    assert.equal(noBackupState.status, "invalid")
    if (noBackupState.status === "invalid") assert.equal(noBackupState.backupState, "missing")
    await assert.rejects(store.repair("default", "restore_backup"), /未找到备份文件/)
    const createdDefault = await store.repair("default", "create_default")
    assert.equal(createdDefault.status, "ready")
    assert.deepEqual(await readDocument(), emptyCommandPermissions())
    await expectStatus("invalid", () => unlink(filePath))
    await expectStatus("ready", () => writeFile(filePath, valid))

    decision = "approved_and_persist"
    beforeDecision = () => { cwd = root }
    assert.equal(resultCode(await invoke("git fetch")), "SHELL_ACCESS_CHANGED")
    assert.equal(await readFile(filePath, "utf8"), valid)
    cwd = directory
    beforeDecision = () => { signal.abort() }
    assert.equal(resultCode(await invoke("git fetch")), "CANCELLED")
    assert.equal(await readFile(filePath, "utf8"), valid)
    beforeDecision = undefined
    signal = new AbortController()

    await Promise.all(["git fetch", "git commit"].map(command =>
      store.appendAllowRules("default", "sandbox", [commandCandidate("bash", splitCommand("bash", command)[0])])))
    assert.deepEqual((await readDocument()).allow.sandbox.prefix.slice(-2).sort(), ["Bash(git commit)", "Bash(git fetch)"])
    const rules = await readDocument()
    rules.mcp.allow = { remote: ["*"] }
    rules.mcp.deny = { remote: ["restricted"] }
    const previousHash = "a".repeat(64)
    const currentHash = "b".repeat(64)
    rules.mcp.approved = { remote: { changed: previousHash }, other: { tool: previousHash } }
    await writeFile(filePath, JSON.stringify(rules))
    assert.deepEqual(await Promise.all([
      store.upsertMcpApprovedTools("default", "remote", [{ originalToolName: "changed", definitionHash: currentHash }]),
      store.upsertMcpApprovedTools("default", "remote", [{ originalToolName: "__proto__", definitionHash: previousHash }]),
    ]), [{ persisted: true, downgraded: false }, { persisted: true, downgraded: false }])
    rules.mcp.approved.remote.changed = currentHash
    Object.defineProperty(rules.mcp.approved.remote, "__proto__", { enumerable: true, value: previousHash })
    const merged = await readFile(filePath, "utf8")
    assert.deepEqual(JSON.parse(merged), rules)
    assert.equal(await readFile(filePath + ".bak", "utf8"), merged)
    await writeFile(filePath, "{broken")
    assert.deepEqual(await store.upsertMcpApprovedTools("default", "remote", [{ originalToolName: "tool", definitionHash: currentHash }]),
      { persisted: false, downgraded: true })
    assert.equal(await readFile(filePath, "utf8"), "{broken")
    await writeFile(filePath, merged)
    await store.getOrLoad("default", true)

    // Even an injected desktop store is ignored when the host uses the CLI path.
    const cliTools = new ToolRegistry(), cliRenders = new RenderRegistry()
    registerShellTools(cliTools, cliRenders, router, () => ({ sandboxMode: "full-access", cwd }), undefined, store)
    decision = "approved"
    assert.equal(resultCode(await createExecuteToolCall(cliTools, cliRenders)("shell", { command: "pwd" }, { ...context, signal: signal.signal })), "success")
    store.dispose()
    assert.deepEqual(await store.upsertMcpApprovedTools("default", "remote", []), { persisted: false, downgraded: true })
    assert.throws(() => store.getOrLoad("default"), /已释放/)
  } finally {
    store.dispose()
    await router.dispose()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
  console.log("project shell command permissions tests passed")
}

void main().catch(error => { console.error(error); process.exitCode = 1 })
