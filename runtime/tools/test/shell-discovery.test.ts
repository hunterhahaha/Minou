import assert from "node:assert/strict"
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir, userInfo } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { resolveShell } from "../src/process/pwsh.ts"

/**
 * 验证本平台的候选优先级、显式路径失败和自动发现对相对目录的过滤。
 * @returns 临时文件和环境变量均恢复后兑现。
 * @throws 任何发现结果不符合平台规则时抛出断言异常。
 */
async function main(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "minou-shell-discovery-"))
  const originalPath = process.env.PATH
  const originalShell = process.env.SHELL
  const originalSystemRoot = process.env.SystemRoot
  const windows = process.platform === "win32"
  try {
    const preferred = join(directory, windows ? "pwsh.exe" : "bash")
    const second = join(directory, windows ? "powershell.exe" : "zsh")
    const fallback = join(directory, windows ? "cmd.exe" : "sh")
    const unsupported = join(directory, windows ? "unrecognized.exe" : "nologin")
    for (const file of [preferred, second, fallback, unsupported]) {
      if (windows) await copyFile(join(originalSystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), file)
      else {
        await writeFile(file, "")
        await chmod(file, 0o755)
      }
    }
    process.env.PATH = [".", "missing-relative-entry", directory].join(delimiter)
    process.env.SHELL = preferred
    if (windows) process.env.SystemRoot = directory
    assert.deepEqual(resolveShell(fallback), { path: fallback, kind: windows ? "cmd" : "sh" })
    assert.deepEqual(resolveShell(), { path: preferred, kind: windows ? "pwsh" : "bash" })
    assert.throws(() => resolveShell(unsupported), /不受支持/)
    assert.throws(() => resolveShell(windows ? "pwsh.exe" : "bash"), /绝对路径/)
    const absent = join(directory, "absent", windows ? "cmd.exe" : "sh")
    assert.throws(() => resolveShell(absent), /无法使用/)
    await rm(preferred)
    await mkdir(preferred)
    assert.throws(() => resolveShell(preferred), /不是普通文件/)
    if (windows) {
      assert.deepEqual(resolveShell(), { path: second, kind: "powershell" })
      await rm(second)
      const result = resolveShell()
      assert.equal(result.kind, "cmd")
      assert.equal(result.path, fallback)
      await writeFile(fallback, "not a Windows executable")
      assert.throws(() => resolveShell(fallback), /不是 Windows 可执行程序/)
      assert.throws(() => resolveShell(), /未找到/)
    } else {
      await chmod(second, 0o644)
      assert.throws(() => resolveShell(second), /无法使用/)
      process.env.SHELL = second
      let login: string | null = null
      try { login = userInfo().shell } catch {}
      let expected = { path: resolve("/bin/sh"), kind: "sh" }
      try { if (login) expected = resolveShell(login) } catch {}
      assert.deepEqual(resolveShell(), expected)
      process.env.SHELL = unsupported
      assert.deepEqual(resolveShell(), expected)
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    if (originalShell === undefined) delete process.env.SHELL
    else process.env.SHELL = originalShell
    if (originalSystemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = originalSystemRoot
    await rm(directory, { recursive: true, force: true })
  }
  console.log("Shell discovery tests passed")
}

void main().catch((error) => { console.error(error); process.exitCode = 1 })
