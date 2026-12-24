import assert from "node:assert/strict"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commandApprovalReason } from "../src/shell/command-approval.ts"
import { createExecuteToolCall, registerShellTools, RenderRegistry, ShellRouter, ToolRegistry, type ToolCallContext } from "../src/index.ts"

/** 覆盖两种语法的保守放行以及整组审批实际阻止创建。 */
async function main(): Promise<void> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "minou-command-approval-")))
  const policy = { paths: [{ path: cwd, access: "WRITE" as const }], network: false }
  try {
    await writeFile(join(cwd, "public.txt"), "hello")
    await writeFile(join(cwd, ".env"), "protected data")
    for (const [kind, commands] of [
      ["bash", ["pwd && echo 'a | b && c'", "cat -n public.txt", "echo a\\;b ; pwd"]],
      ["pwsh", ["Get-Location; Write-Output 'a | b; c'", "Get-Content -LiteralPath public.txt"]],
    ] as const) {
      for (const command of commands) assert.equal(await commandApprovalReason(kind, command, false, cwd, policy, false), false, command)
    }
    for (const [kind, command] of [
      ["bash", "pwd && unknown"], ["bash", "pwd &&\n"], ["bash", "echo 'unfinished"], ["bash", "cat .env"],
      ["bash", "cat ../public.txt"], ["bash", "cat -x public.txt"], ["bash", "echo $(unknown)"], ["bash", "echo x | unknown"],
      ["bash", "echo x > out.txt; unknown"], ["pwsh", "Get-Location; Unknown-Command"],
      ["pwsh", "Get-Content -LiteralPath Env:PATH"], ["pwsh", "Get-Content -Path public.txt"], ["pwsh", "Write-Output \"$unknown\""],
    ] as const) {
      assert.equal(typeof await commandApprovalReason(kind, command, false, cwd, policy, true), "string", command)
    }
    for (const command of ["cat public.txt | wc -l", "echo hello > out.txt", "cp public.txt out.txt"]) {
      assert.equal(await commandApprovalReason("bash", command, false, cwd, policy, true), false, command)
      assert.equal(typeof await commandApprovalReason("bash", command, false, cwd, policy, false), "string", command)
    }
    assert.equal(await commandApprovalReason("pwsh", "Get-Content -LiteralPath public.txt | Sort-Object", false, cwd, policy, true), false)
    assert.equal(typeof await commandApprovalReason("bash", "cat public.txt | wc -l", false, cwd, { ...policy, network: true }, true), "string")

    for (const sandbox of [undefined, process.platform === "win32" ? "processcontainer" : "bubblewrap"] as const) {
      const commands: string[] = []
      const approvals: string[] = []
      let approved = false
      const router = new ShellRouter(undefined, undefined, async options => {
        commands.push(options.command)
        options.onExit(0)
        return { write() {}, async kill() {} }
      })
      try {
        const { kind } = router.resolveShell()
        if (!["bash", "pwsh", "powershell"].includes(kind)) continue
        const known = kind === "bash" ? "pwd" : "Get-Location"
        const compound = known + "; minou-unknown-command"
        const tools = new ToolRegistry(), renders = new RenderRegistry()
        const context: ToolCallContext = {
          turn: 1, step: 1, blockId: "block", toolCallId: "call", signal: new AbortController().signal,
          processRuntime: { projectId: "default", sessionId: "session", outputDirectory: cwd,
            async requestApproval(_name, _reason, execution) {
              approvals.push((execution.validatedArguments as { command: string }).command)
              return approved ? "approved" : "denied"
            },
          },
        }
        let sandboxMode: "full-access" | "sandbox-full-access" = "full-access"
        registerShellTools(tools, renders, router, () => ({ sandboxMode, cwd }), sandbox)
        const execute = createExecuteToolCall(tools, renders)
        assert.equal((await execute("shell", { command: known }, context)).status, "success")
        assert.equal((await execute("shell", { command: compound }, context)).status, "success")
        assert.deepEqual(approvals, [])
        assert.deepEqual(commands, [known, compound])
        if (sandbox === undefined) continue
        sandboxMode = "sandbox-full-access"
        commands.length = 0
        assert.equal((await execute("shell", { command: known }, context)).status, "success")
        assert.equal((await execute("shell", { command: compound }, context)).status, "error")
        assert.deepEqual(commands, [known])
        approved = true
        assert.equal((await execute("shell", { command: compound }, context)).status, "success")
        assert.deepEqual(approvals, [compound, compound])
        assert.deepEqual(commands, [known, compound])
      } finally {
        await router.dispose()
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
  console.log("shell command approval tests passed")
}

void main().catch(error => { console.error(error); process.exitCode = 1 })
