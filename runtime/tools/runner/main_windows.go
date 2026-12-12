// Windows 单次 Shell 或持久 PTY 的 Job 句柄由 runner 独占，退出时由系统关闭。
package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

// JOBOBJECT_EXTENDED_LIMIT_INFORMATION，按 Windows 64 位 ABI 排列。
type extendedLimits struct {
	processTime, jobTime         int64
	flags                        uint32
	minWorkingSet, maxWorkingSet uintptr
	activeProcesses              uint32
	affinity                     uintptr
	priority, scheduling         uint32
	ioCounters                   [6]uint64
	memoryLimits                 [4]uintptr
}

// 先加入 Job 再创建解释器，避免先启动后分配时漏掉后代进程。
func joinJob() error {
	kernel := syscall.NewLazyDLL("kernel32.dll")
	job, _, err := kernel.NewProc("CreateJobObjectW").Call(0, 0)
	if job == 0 {
		return fmt.Errorf("CreateJobObjectW: %w", err)
	}
	const jobObjectExtendedLimitInformation = 9
	const killOnJobClose = 0x2000
	limits := extendedLimits{flags: killOnJobClose}
	ok, _, err := kernel.NewProc("SetInformationJobObject").Call(job, jobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
	if ok == 0 {
		return fmt.Errorf("SetInformationJobObject: %w", err)
	}
	self, err := syscall.GetCurrentProcess()
	if err != nil {
		return err
	}
	ok, _, err = kernel.NewProc("AssignProcessToJobObject").Call(job, uintptr(self))
	if ok == 0 {
		return fmt.Errorf("AssignProcessToJobObject: %w", err)
	}
	return nil
}

// 单次 Shell 用 stdin 检测宿主退出，PTY 将控制台输入直接交给解释器。
func main() {
	if len(os.Args) < 4 || (os.Args[1] != "shell" && os.Args[1] != "pty") {
		fmt.Fprintln(os.Stderr, "expected mode, error marker and shell path")
		os.Exit(125)
	}
	if err := joinJob(); err != nil {
		fail(err)
	}
	cmd := exec.Command(os.Args[3], os.Args[4:]...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if os.Args[1] == "pty" {
		// 仅拦截 runner 收到的 Ctrl+C，解释器仍自行处理控制台中断。
		signal.Notify(make(chan os.Signal, 1), os.Interrupt)
		cmd.Stdin = os.Stdin
	} else {
		go func() {
			var b [1]byte
			os.Stdin.Read(b[:])
			os.Exit(1)
		}()
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		// CMD 的 /S /C 使用自己的语法，Go 的普通 argv 引号会破坏脚本中的双引号。
		if strings.EqualFold(filepath.Base(os.Args[3]), "cmd.exe") && len(os.Args) == 8 {
			// CMD 启动时会缓存当前代码页。先在隐藏控制台设置 UTF-8，再启动实际解释器。
			const createNewConsole = 0x00000010
			cmd.SysProcAttr.CreationFlags |= createNewConsole
			var systemDirectory [syscall.MAX_PATH]uint16
			getSystemDirectory := syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemDirectoryW")
			length, _, err := getSystemDirectory.Call(uintptr(unsafe.Pointer(&systemDirectory[0])), uintptr(len(systemDirectory)))
			if length == 0 || length >= uintptr(len(systemDirectory)) {
				fail(fmt.Errorf("GetSystemDirectoryW: %w", err))
			}
			codePageTool := filepath.Join(syscall.UTF16ToString(systemDirectory[:length]), "chcp.com")
			// 外层 CMD 延迟展开环境变量，脚本的引号和控制符只由内层 CMD 解释。
			key := "MINOU_CMD_" + strings.ReplaceAll(os.Args[2], "-", "")
			cmd.Env = append(os.Environ(), key+"="+os.Args[7])
			executable := `"` + os.Args[3] + `"`
			cmd.SysProcAttr.CmdLine = executable + ` /D /V:ON /S /C ""` + codePageTool + `" 65001>nul && ` +
				executable + ` /D /V:OFF /S /C "!` + key + `!""`
		}
	}
	if err := cmd.Start(); err != nil {
		fail(err)
	}
	if err := cmd.Wait(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			os.Exit(exit.ExitCode())
		}
		fail(err)
	}
}

// 与 TS 约定启动错误标记，解释器返回的非零退出码仍原样转发。
func fail(err any) {
	fmt.Fprintln(os.Stderr, os.Args[2], err)
	os.Exit(125)
}
