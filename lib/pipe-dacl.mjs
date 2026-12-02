import { execFile } from "node:child_process";
import { PS_EXE } from "./powershell-path.mjs";

/**
 * Replace the default DACL of a live named pipe with one that has only the creating user,
 * SYSTEM and BUILTIN\Administrators. Windows creates a named pipe with full control for those
 * three but also grants Everyone and ANONYMOUS LOGON read access. Node's net API creates the
 * pipe itself and exposes no security-descriptor option, so the pipe has to be opened again
 * with WRITE_DAC and changed through SetSecurityInfo. On this Windows the working handle
 * needed GENERIC_WRITE | WRITE_DAC | READ_CONTROL and SE_KERNEL_OBJECT; WRITE_DAC alone with
 * SE_FILE_OBJECT returned access denied (5).
 *
 * The caller must keep any connection accepted during this call away from the real protocol:
 * this helper itself connects once, and a second local user could race the short creation
 * window. lib/elevation-channel.mjs holds those connections without sending a script and
 * destroys them before it returns the bootstrap.
 *
 * Returns the resulting SDDL, or null on a platform without Windows named pipes.
 */
export async function tightenPipeDacl(pipePath) {
  if (process.platform !== "win32") return null;
  const quoted = String(pipePath).replace(/'/g, "''");
  const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class PingLabPipeDacl {
  const uint GENERIC_WRITE = 0x40000000;
  const uint WRITE_DAC = 0x00040000;
  const uint READ_CONTROL = 0x00020000;
  const uint OPEN_EXISTING = 3;
  const int SE_KERNEL_OBJECT = 6;
  const uint DACL_SECURITY_INFORMATION = 0x00000004;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr sd, out uint size);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint SetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInfo, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint GetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInfo, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr sd, uint revision, uint securityInfo, out IntPtr text, out uint length);

  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr memory);

  public static string Restrict(string pipePath, string sddl) {
    using (SafeFileHandle handle = CreateFile(pipePath, GENERIC_WRITE | WRITE_DAC | READ_CONTROL, 0, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Exception("CreateFile(WRITE_DAC) failed: " + Marshal.GetLastWin32Error());
      IntPtr sd;
      uint size;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out size))
        throw new Exception("ConvertStringSecurityDescriptorToSecurityDescriptor failed: " + Marshal.GetLastWin32Error());
      try {
        bool present, defaulted;
        IntPtr dacl;
        if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted))
          throw new Exception("GetSecurityDescriptorDacl failed: " + Marshal.GetLastWin32Error());
        if (!present) throw new Exception("the SDDL has no DACL");
        uint set = SetSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
        if (set != 0) throw new Exception("SetSecurityInfo failed: " + set);
      } finally {
        LocalFree(sd);
      }

      IntPtr owner, group, currentDacl, sacl, currentSd;
      uint read = GetSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, out owner, out group, out currentDacl, out sacl, out currentSd);
      if (read != 0) throw new Exception("GetSecurityInfo failed: " + read);
      try {
        IntPtr text;
        uint length;
        if (!ConvertSecurityDescriptorToStringSecurityDescriptor(currentSd, 1, DACL_SECURITY_INFORMATION, out text, out length))
          throw new Exception("ConvertSecurityDescriptorToStringSecurityDescriptor failed: " + Marshal.GetLastWin32Error());
        try {
          return Marshal.PtrToStringUni(text);
        } finally {
          LocalFree(text);
        }
      } finally {
        LocalFree(currentSd);
      }
    }
  }
}
'@
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sddl = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;' + $me + ')'
[PingLabPipeDacl]::Restrict('${quoted}', $sddl)
`;
  const sddl = await new Promise((resolve, reject) => {
    execFile(
      PS_EXE,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: 15000, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`could not restrict the elevation pipe DACL: ${String(stderr || err.message).trim()}`));
          return;
        }
        resolve(String(stdout || "").trim());
      },
    );
  });

  if (!sddl) throw new Error("the pipe DACL restriction returned no security descriptor");
  if (/;;;(WD|AN)\)/.test(sddl) || /;;;S-1-1-0\)/.test(sddl) || /;;;S-1-5-7\)/.test(sddl)) {
    throw new Error(`the pipe DACL still grants Everyone or ANONYMOUS LOGON: ${sddl}`);
  }
  if (!/(;;;SY\)|;;;S-1-5-18\))/.test(sddl)) {
    throw new Error(`the pipe DACL lost SYSTEM: ${sddl}`);
  }
  if (!/(;;;BA\)|;;;S-1-5-32-544\))/.test(sddl)) {
    throw new Error(`the pipe DACL lost BUILTIN\\Administrators: ${sddl}`);
  }
  return sddl;
}
