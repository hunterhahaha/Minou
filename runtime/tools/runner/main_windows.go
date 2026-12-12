// Windows 单次 Shell 的 Job 句柄由 runner 独占，退出时由系统关闭。
package main

import (
	"fmt"
	"os"
	"os/exec"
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

// stdin 仅供宿主保活，PowerShell 使用空输入并直接继承输出管道。
func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "expected error marker and PowerShell path")
		os.Exit(125)
	}
	if err := joinJob(); err != nil {
		fail(err)
	}
	go func() {
		var b [1]byte
		os.Stdin.Read(b[:])
		os.Exit(1)
	}()
	cmd := exec.Command(os.Args[2], os.Args[3:]...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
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
	fmt.Fprintln(os.Stderr, os.Args[1], err)
	os.Exit(125)
}
