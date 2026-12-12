import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"

if (process.platform === "win32") {
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch]
  if (!arch) throw new Error("Unsupported Windows runner architecture: " + process.arch)
  const root = fileURLToPath(new URL("../", import.meta.url))
  mkdirSync(new URL("../resources/shell-runner/", import.meta.url), { recursive: true })
  try {
    execFileSync("go", ["build", "-trimpath", "-o", "resources/shell-runner/minou-shell-runner.exe", "./runtime/tools/runner/main_windows.go"], {
      cwd: root, stdio: "inherit", env: { ...process.env, GOOS: "windows", GOARCH: arch, CGO_ENABLED: "0" },
    })
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Install Go and add go to PATH to build the Windows Shell runner.", { cause: error })
    throw error
  }
}
