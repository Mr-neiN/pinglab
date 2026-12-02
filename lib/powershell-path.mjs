import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The real PowerShell, by full path. A bare "powershell.exe" is resolved through the current
 * directory and PATH, where a dropped file could answer instead - including for the elevated
 * start, whose launcher also names this path. The system copy is the only one Windows itself
 * trusts; if it is somehow missing, the bare name is the last resort.
 */
export const PS_EXE =
  process.env.SystemRoot &&
  existsSync(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
