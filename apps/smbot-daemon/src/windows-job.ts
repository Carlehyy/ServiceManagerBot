import { spawn } from "node:child_process"
import { join } from "node:path"
import { createInterface } from "node:readline"

// The helper is created before the guard joins the job. It owns the only
// non-inheritable job handle. Closing the private pipe (including guard
// death) closes that handle, even if the adapter left grandchildren behind.
// Acquire a handle first, then demand an acknowledgement from the still
// live guard before assigning it. No user-supplied PID or command line.
const job = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TaskJob {
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int length);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Hold(int pid) {
    IntPtr guard = OpenProcess(0x0101, false, pid);
    IntPtr handle = CreateJobObject(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
    if (guard == IntPtr.Zero || handle == IntPtr.Zero ||
        !SetInformationJobObject(handle, 9, limits, limits.Length)) throw new InvalidOperationException();
    Console.WriteLine("opened");
    if (Console.ReadLine() != "attach" || !AssignProcessToJobObject(handle, guard)) throw new InvalidOperationException();
    Console.WriteLine("attached");
    Console.ReadLine();
  }
}
'@
[TaskJob]::Hold(${process.pid})
`

export function windowsJob() {
  const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const holder = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", job], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    cwd: process.env.SystemRoot,
  })
  holder.stdin.on("error", () => {})
  return new Promise<() => void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer)
      holder.stdin.destroy()
      reject(Error("task containment unavailable"))
    }
    const timer = setTimeout(fail, 10000)
    holder.once("error", fail)
    holder.once("exit", fail)
    const lines = createInterface({ input: holder.stdout })
    lines.on("line", (line) => {
      if (line === "opened") holder.stdin.write("attach\n")
      if (line === "attached") {
        clearTimeout(timer)
        resolve(() => holder.stdin.end())
      }
    })
  })
}
