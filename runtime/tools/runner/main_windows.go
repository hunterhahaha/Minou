// Windows 单次 Shell 或持久 PTY 的 Job 句柄由 runner 独占，退出时由系统关闭。
package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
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

// 先加入 Job 再创建 PowerShell，避免先启动后分配时漏掉后代进程。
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

// 单次 Shell 用 stdin 检测宿主退出，PTY 将控制台输入直接交给 PowerShell。
func main() {
	if len(os.Args) < 4 || (os.Args[1] != "shell" && os.Args[1] != "pty") {
		fmt.Fprintln(os.Stderr, "expected mode, error marker and PowerShell path")
		os.Exit(125)
	}
	if err := joinJob(); err != nil {
		fail(err)
	}
	cmd := exec.Command(os.Args[3], os.Args[4:]...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if os.Args[1] == "pty" {
		// 仅拦截 runner 收到的 Ctrl+C，PowerShell 仍自行处理控制台中断。
		signal.Notify(make(chan os.Signal, 1), os.Interrupt)
		cmd.Stdin = os.Stdin
	} else {
		go func() {
			var b [1]byte
			os.Stdin.Read(b[:])
			os.Exit(1)
		}()
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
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

// 与 TS 约定启动错误标记，普通 PowerShell 非零退出码仍原样返回。
func fail(err any) {
	fmt.Fprintln(os.Stderr, os.Args[2], err)
	os.Exit(125)
}
