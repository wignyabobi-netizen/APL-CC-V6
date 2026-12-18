param(
  [int]$Cols = 120,
  [int]$Rows = 36,
  [Parameter(Mandatory = $true)][string]$Command,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$CommandArgs
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class AplConPty {
    public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    public const uint CREATE_SUSPENDED = 0x00000004;
    public const uint STARTF_USESTDHANDLES = 0x00000100;
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)]
    public struct COORD {
        public short X;
        public short Y;
        public COORD(short x, short y) { X = x; Y = y; }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFOEX {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    private static string ExtractJsonString(string json, string key) {
        var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
        if (!m.Success) return null;
        string raw = m.Groups[1].Value;
        var sb = new StringBuilder(raw.Length);
        for (int i = 0; i < raw.Length; i++) {
            char ch = raw[i];
            if (ch == '\\' && i + 1 < raw.Length) {
                char next = raw[++i];
                switch (next) {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (i + 4 < raw.Length) {
                            ushort code;
                            if (ushort.TryParse(raw.Substring(i + 1, 4), System.Globalization.NumberStyles.HexNumber, null, out code)) {
                                sb.Append((char)code);
                                i += 4;
                            }
                        }
                        break;
                    default: sb.Append(next); break;
                }
            } else {
                sb.Append(ch);
            }
        }
        return sb.ToString();
    }

    private static int ExtractJsonInt(string json, string key, int fallback) {
        var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(-?\\d+)");
        if (!m.Success) return fallback;
        int val;
        return int.TryParse(m.Groups[1].Value, out val) ? val : fallback;
    }

    public static Thread StartOutputPump(Stream ptyReadStream, Stream stdoutStream) {
        var thread = new Thread(() => {
            byte[] buf = new byte[8192];
            while (true) {
                int read;
                try {
                    read = ptyReadStream.Read(buf, 0, buf.Length);
                } catch {
                    break;
                }
                if (read <= 0) break;
                try {
                    stdoutStream.Write(buf, 0, read);
                    stdoutStream.Flush();
                } catch {
                    break;
                }
            }
        });
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }

    public static Thread StartStdinPump(
        Stream stdinStream,
        Stream ptyWriteStream,
        IntPtr hPC,
        IntPtr hJob,
        IntPtr hProcess,
        object ptyLock
    ) {
        var thread = new Thread(() => {
            using (var reader = new StreamReader(stdinStream, new UTF8Encoding(false), false, 4096, true)) {
                while (true) {
                    string line;
                    try {
                        line = reader.ReadLine();
                    } catch {
                        break;
                    }
                    if (line == null) break;
                    string trimmed = line.Trim();
                    if (trimmed.Length == 0) continue;

                    string frameType = ExtractJsonString(trimmed, "type");
                    if (frameType == "input") {
                        string b64 = ExtractJsonString(trimmed, "b64");
                        if (!string.IsNullOrEmpty(b64)) {
                            try {
                                byte[] bytes = Convert.FromBase64String(b64);
                                if (bytes.Length > 0) {
                                    lock (ptyLock) {
                                        ptyWriteStream.Write(bytes, 0, bytes.Length);
                                        ptyWriteStream.Flush();
                                    }
                                }
                            } catch {
                                // Ignore invalid base64 or closed stream
                            }
                        }
                    } else if (frameType == "resize") {
                        int cols = Math.Max(20, Math.Min(500, ExtractJsonInt(trimmed, "cols", 120)));
                        int rows = Math.Max(5, Math.Min(200, ExtractJsonInt(trimmed, "rows", 36)));
                        lock (ptyLock) {
                            if (hPC != IntPtr.Zero) {
                                ResizePseudoConsole(hPC, new COORD((short)cols, (short)rows));
                            }
                        }
                    } else if (frameType == "terminate") {
                        if (hJob != IntPtr.Zero) {
                            TerminateJobObject(hJob, 1);
                        }
                        if (hProcess != IntPtr.Zero) {
                            TerminateProcess(hProcess, 1);
                        }
                        break;
                    }
                }
            }
        });
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }
}
"@

function Quote-WinArg([string]$Arg) {
  if ($Arg -eq "") { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bsCount = 0
  foreach ($ch in $Arg.ToCharArray()) {
    if ($ch -eq '\') {
      $bsCount++
    } elseif ($ch -eq '"') {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2) }
      $bsCount = 0
      [void]$sb.Append('\"')
    } else {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount) }
      $bsCount = 0
      [void]$sb.Append($ch)
    }
  }
  if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

$allArgs = @($Command)
if ($CommandArgs) { $allArgs += $CommandArgs }
$cmdLine = ($allArgs | ForEach-Object { Quote-WinArg $_ }) -join ' '

$sa = New-Object AplConPty+SECURITY_ATTRIBUTES
$sa.nLength = [System.Runtime.InteropServices.Marshal]::SizeOf($sa)
$sa.bInheritHandle = $true

$inRead = $null; $inWrite = $null
$outRead = $null; $outWrite = $null
if (-not [AplConPty]::CreatePipe([ref]$inRead, [ref]$inWrite, [ref]$sa, 0)) {
  throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
}
if (-not [AplConPty]::CreatePipe([ref]$outRead, [ref]$outWrite, [ref]$sa, 0)) {
  throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
}

$hPC = [IntPtr]::Zero
$hr = [AplConPty]::CreatePseudoConsole((New-Object AplConPty+COORD ([int16]$Cols, [int16]$Rows)), $inRead, $outWrite, 0, [ref]$hPC)
if ($hr -ne 0) {
  throw (New-Object System.ComponentModel.Win32Exception($hr))
}

$inRead.Dispose()
$outWrite.Dispose()

$lpSize = [IntPtr]::Zero
[void][AplConPty]::InitializeProcThreadAttributeList([IntPtr]::Zero, 1, 0, [ref]$lpSize)
$attrList = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($lpSize)
if (-not [AplConPty]::InitializeProcThreadAttributeList($attrList, 1, 0, [ref]$lpSize)) {
  throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
}
if (-not [AplConPty]::UpdateProcThreadAttribute($attrList, 0, [AplConPty]::PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, $hPC, [IntPtr][IntPtr]::Size, [IntPtr]::Zero, [IntPtr]::Zero)) {
  throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
}

$hJob = [AplConPty]::CreateJobObjectW([IntPtr]::Zero, $null)
if ($hJob -ne [IntPtr]::Zero) {
  $jobInfo = New-Object AplConPty+JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  $jobInfo.BasicLimitInformation.LimitFlags = [AplConPty]::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  $jobInfoSize = [System.Runtime.InteropServices.Marshal]::SizeOf($jobInfo)
  $jobInfoPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($jobInfoSize)
  try {
    [System.Runtime.InteropServices.Marshal]::StructureToPtr($jobInfo, $jobInfoPtr, $false)
    [void][AplConPty]::SetInformationJobObject($hJob, [AplConPty]::JobObjectExtendedLimitInformation, $jobInfoPtr, [uint32]$jobInfoSize)
  } finally {
    [System.Runtime.InteropServices.Marshal]::FreeHGlobal($jobInfoPtr)
  }
}

$si = New-Object AplConPty+STARTUPINFOEX
$si.StartupInfo.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)
$si.lpAttributeList = $attrList

$pi = New-Object AplConPty+PROCESS_INFORMATION
$sbCmd = New-Object System.Text.StringBuilder($cmdLine)
$creationFlags = [AplConPty]::EXTENDED_STARTUPINFO_PRESENT -bor [AplConPty]::CREATE_SUSPENDED
$ok = [AplConPty]::CreateProcessW(
  $null,
  $sbCmd,
  [IntPtr]::Zero,
  [IntPtr]::Zero,
  $false,
  $creationFlags,
  [IntPtr]::Zero,
  [System.IO.Directory]::GetCurrentDirectory(),
  [ref]$si,
  [ref]$pi
)
if (-not $ok) {
  $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($hJob -ne [IntPtr]::Zero) { [void][AplConPty]::CloseHandle($hJob) }
  [void][AplConPty]::ClosePseudoConsole($hPC)
  [void][AplConPty]::DeleteProcThreadAttributeList($attrList)
  [System.Runtime.InteropServices.Marshal]::FreeHGlobal($attrList)
  throw (New-Object System.ComponentModel.Win32Exception($err))
}

if ($hJob -ne [IntPtr]::Zero) {
  [void][AplConPty]::AssignProcessToJobObject($hJob, $pi.hProcess)
}
[void][AplConPty]::ResumeThread($pi.hThread)

$ptyWriteStream = New-Object System.IO.FileStream($inWrite, [System.IO.FileAccess]::Write)
$ptyReadStream = New-Object System.IO.FileStream($outRead, [System.IO.FileAccess]::Read)
$stdoutStream = [Console]::OpenStandardOutput()
$stdinStream = [Console]::OpenStandardInput()
$ptyLock = New-Object System.Object

$readerThread = [AplConPty]::StartOutputPump($ptyReadStream, $stdoutStream)
$stdinThread = [AplConPty]::StartStdinPump($stdinStream, $ptyWriteStream, $hPC, $hJob, $pi.hProcess, $ptyLock)

[void][AplConPty]::WaitForSingleObject($pi.hProcess, 0xFFFFFFFF)
[uint32]$exitCode = 0
[void][AplConPty]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode)

# Kill any remaining descendants inside the Win32 Job Object so workspace CWD locks release immediately
if ($hJob -ne [IntPtr]::Zero) {
  [void][AplConPty]::TerminateJobObject($hJob, $exitCode)
}

try {
  [System.Threading.Monitor]::Enter($ptyLock)
  try { $ptyWriteStream.Dispose() } catch {}
  if ($hPC -ne [IntPtr]::Zero) {
    [AplConPty]::ClosePseudoConsole($hPC)
    $hPC = [IntPtr]::Zero
  }
} finally {
  [System.Threading.Monitor]::Exit($ptyLock)
}

try { [void]$readerThread.Join(3000) } catch {}
try { $ptyReadStream.Dispose() } catch {}
try { $inWrite.Dispose() } catch {}
try { $outRead.Dispose() } catch {}
try { $stdoutStream.Flush() } catch {}
try { [void]$stdinThread.Join(200) } catch {}

[void][AplConPty]::DeleteProcThreadAttributeList($attrList)
[System.Runtime.InteropServices.Marshal]::FreeHGlobal($attrList)
[void][AplConPty]::CloseHandle($pi.hThread)
[void][AplConPty]::CloseHandle($pi.hProcess)
if ($hJob -ne [IntPtr]::Zero) {
  [void][AplConPty]::CloseHandle($hJob)
}
exit [int]$exitCode
