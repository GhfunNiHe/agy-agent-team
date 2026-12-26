import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openSync, closeSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, TranscriptContext, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ActivityState } from "../activity.js";
import { isJsonObject, type JsonObject } from "../state-files.js";
import { isCodexInheritBaseUrl, readEnvValue, redactCredentialShapes, type ReasoningEffort, type Redactor } from "./config.js";
import {
  buildCodexChildEnv,
  buildCodexEndpointArgs,
  changedFile,
  CODEX_PROVIDER_KEY_ENV,
  ensureIsolatedCodexHome,
  ensureLoopbackNoProxy,
  messageText,
  outputText,
  promptFor,
  readLines,
  redactPayload,
  resolveCodexBinary,
  resolveWorkspaceCodexHome,
  startCodex,
  stopTree,
} from "./codex-cli-adapter.js";
import {
  CODEX_MCP_SERVER_NAME,
  CODEX_MCP_TOKEN_ENV,
  CodexMemberMcpBridge,
  type CodexMemberMcpEndpoint,
} from "./codex-mcp-bridge.js";
import { EMPTY_USAGE, nonNegativeFiniteNumber } from "./runtime-usage.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const WINDOWS = process.platform === "win32";
const INSTALL_HINT = "Install Codex CLI or set AGENT_TEAM_CODEX_BIN or COMMANDCODEX_CODEX_BIN to its executable.";
const PYTHON_PTY_HINT = "Interactive Codex TUI mode requires python3 (with stdlib pty) on Linux/macOS.";
const ROLLOUT_POLL_MS = 100;
const ROLLOUT_DISCOVERY_TIMEOUT_MS = 30_000;
const INTERRUPT_GRACE_MS = 1_500;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const CONTROL_STRIP = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

/** Process-wide registry so concurrent teammates in the same workspace never claim the same rollout file. */
const claimedRolloutFiles = new Set<string>();

/**
 * Quotes one command-line argument according to Win32 CommandLineToArgvW rules.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"]/u.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i]!;
    if (ch === "\\") {
      backslashes += 1;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += "\\".repeat(backslashes * 2);
  out += '"';
  return out;
}

/**
 * Builds a Win32 CreateProcessW command line for `codex.exe` or a `.js`/`.cjs`/`.mjs` entrypoint.
 * Returns null for `.cmd`/`.bat` shims carrying newlines or unsafe batch metacharacters so the caller
 * can safely route through the stdin-fed exec compatibility path instead of cmd.exe escaping hazards.
 */
export function buildWindowsCommandLine(codexBin: string, codexArgs: readonly string[]): string | null {
  if (/\.[cm]?js$/iu.test(codexBin)) {
    return [process.execPath, codexBin, ...codexArgs].map(quoteWindowsArg).join(" ");
  }
  if (/\.(cmd|bat)$/iu.test(codexBin)) {
    if (/["%\r\n]/u.test(codexBin) || codexArgs.some((arg) => /[&|<>^%!\r\n]/u.test(arg))) {
      return null;
    }
    const inner = ['"' + codexBin + '"', ...codexArgs.map((arg) => '"' + arg.replaceAll('"', '\\"') + '"')].join(" ");
    return `cmd.exe /d /v:off /s /c "${inner}"`;
  }
  return [codexBin, ...codexArgs].map(quoteWindowsArg).join(" ");
}

/**
 * Zero-dependency Windows ConPTY supervisor (PowerShell 5.1 / 7 + inline C# 5.0 P/Invoke against
 * kernel32.dll CreatePseudoConsole & Job Objects). Speaks the exact same NDJSON protocol as
 * PYTHON_PTY_BRIDGE so Windows 10 1809+ / 11 runs genuine interactive `codex --no-alt-screen`,
 * while emitting `{"type":"pty_unavailable"}` on restricted/older hosts for automatic fallback.
 */
export const WINDOWS_CONPTY_BRIDGE = String.raw`
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

function Emit-Json($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

$cfgLine = [Console]::In.ReadLine()
if (-not $cfgLine) { exit 0 }
$cfg = $cfgLine | ConvertFrom-Json

$csharp = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class AgyConPtyBridge {
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const uint HANDLE_FLAG_INHERIT = 0x00000001;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JobObjectExtendedLimitInformation = 9;
  private static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;

  [StructLayout(LayoutKind.Sequential)]
  private struct COORD { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess; public IntPtr hThread;
    public int dwProcessId; public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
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
  private struct IO_COUNTERS {
    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetHandleInformation(SafeFileHandle hObject, uint dwMask, uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void ClosePseudoConsole(IntPtr hPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  private readonly object writeLock = new object();
  private readonly object stdoutLock = new object();
  private readonly object exitLock = new object();
  private readonly UTF8Encoding utf8 = new UTF8Encoding(false);
  private IntPtr hPC = IntPtr.Zero;
  private IntPtr hJob = IntPtr.Zero;
  private IntPtr hProcess = IntPtr.Zero;
  private IntPtr hThread = IntPtr.Zero;
  private FileStream inStream;
  private FileStream outStream;
  private volatile bool stopped = false;
  private volatile bool exitEmitted = false;
  public int Pid { get; private set; }

  private static string EscapeJson(string s) {
    StringBuilder sb = new StringBuilder(s.Length + 16);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '"') sb.Append("\\\"");
      else if (c == '\\') sb.Append("\\\\");
      else if (c == '\b') sb.Append("\\b");
      else if (c == '\f') sb.Append("\\f");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
      else sb.Append(c);
    }
    return sb.ToString();
  }

  private void EmitRaw(string jsonLine) {
    lock (stdoutLock) {
      try {
        Console.Out.WriteLine(jsonLine);
        Console.Out.Flush();
      } catch { }
    }
  }

  public void Start(string cmdLine, string cwd) {
    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    sa.bInheritHandle = true;

    SafeFileHandle inRead, inWrite, outRead, outWrite;
    if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new InvalidOperationException("CreatePipe(in) failed: " + Marshal.GetLastWin32Error());
    if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) { inRead.Dispose(); inWrite.Dispose(); throw new InvalidOperationException("CreatePipe(out) failed: " + Marshal.GetLastWin32Error()); }
    SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);

    COORD size = new COORD { X = 120, Y = 40 };
    int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hPC);
    inRead.Dispose();
    outWrite.Dispose();
    if (hr != 0) {
      inWrite.Dispose();
      outRead.Dispose();
      throw new InvalidOperationException("CreatePseudoConsole failed: 0x" + hr.ToString("X8"));
    }

    IntPtr attrSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
    IntPtr attrList = Marshal.AllocHGlobal(attrSize);
    try {
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) {
        throw new InvalidOperationException("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
      }
      if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
        throw new InvalidOperationException("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
      }
      STARTUPINFOEX si = new STARTUPINFOEX();
      si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.lpAttributeList = attrList;
      PROCESS_INFORMATION pi;
      if (!CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref si, out pi)) {
        throw new InvalidOperationException("CreateProcessW failed: " + Marshal.GetLastWin32Error());
      }
      hProcess = pi.hProcess;
      hThread = pi.hThread;
      Pid = pi.dwProcessId;
    } finally {
      DeleteProcThreadAttributeList(attrList);
      Marshal.FreeHGlobal(attrList);
    }

    hJob = CreateJobObjectW(IntPtr.Zero, null);
    if (hJob != IntPtr.Zero) {
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr ptr = Marshal.AllocHGlobal(len);
      try {
        Marshal.StructureToPtr(info, ptr, false);
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr, (uint)len);
        AssignProcessToJobObject(hJob, hProcess);
      } finally {
        Marshal.FreeHGlobal(ptr);
      }
    }

    inStream = new FileStream(inWrite, FileAccess.Write, 4096, false);
    outStream = new FileStream(outRead, FileAccess.Read, 8192, false);

    EmitRaw("{\"type\":\"ready\",\"pid\":" + Pid + "}");

    Thread reader = new Thread(ReadLoop);
    reader.IsBackground = true;
    reader.Start();
  }

  public void WriteRaw(string text) {
    if (stopped || inStream == null || string.IsNullOrEmpty(text)) return;
    byte[] data = utf8.GetBytes(text);
    lock (writeLock) {
      int offset = 0;
      while (offset < data.Length && !stopped) {
        int count = Math.Min(1024, data.Length - offset);
        try {
          inStream.Write(data, offset, count);
          inStream.Flush();
          offset += count;
          if (offset < data.Length) Thread.Sleep(5);
        } catch {
          break;
        }
      }
    }
  }

  public void WritePaste(string text) {
    WriteRaw("\x1b[200~" + (text ?? "") + "\x1b[201~");
    Thread.Sleep(120);
    WriteRaw("\r");
  }

  private void ReadLoop() {
    byte[] buf = new byte[8192];
    string tail = "";
    bool trustDismissed = false;
    try {
      while (!stopped) {
        int n = outStream.Read(buf, 0, buf.Length);
        if (n <= 0) break;
        string chunk = utf8.GetString(buf, 0, n);
        if (chunk.Contains("\x1b[6n")) {
          WriteRaw("\x1b[1;1R");
        }
        tail = tail + chunk;
        if (tail.Length > 8192) tail = tail.Substring(tail.Length - 8192);
        if (!trustDismissed && (
          tail.Contains("Trust this folder?") ||
          tail.Contains("allow Codex to work in this folder") ||
          tail.Contains("Do you trust the contents of this directory?")
        )) {
          trustDismissed = true;
          Thread.Sleep(80);
          WriteRaw("\r");
        }
        EmitRaw("{\"type\":\"pty_out\",\"text\":\"" + EscapeJson(chunk) + "\"}");
      }
    } catch { }
    EmitExitAndClose();
    Environment.Exit(0);
  }

  public void Terminate() {
    stopped = true;
    if (hPC != IntPtr.Zero) {
      IntPtr pc = hPC;
      hPC = IntPtr.Zero;
      try { ClosePseudoConsole(pc); } catch { }
    }
    if (hProcess != IntPtr.Zero) {
      try { TerminateProcess(hProcess, 1); } catch { }
    }
    if (hJob != IntPtr.Zero) {
      IntPtr job = hJob;
      hJob = IntPtr.Zero;
      try { CloseHandle(job); } catch { }
    }
    try { if (inStream != null) inStream.Dispose(); } catch { }
    try { if (outStream != null) outStream.Dispose(); } catch { }
    EmitExitAndClose();
  }

  private void EmitExitAndClose() {
    lock (exitLock) {
      if (exitEmitted) return;
      exitEmitted = true;
      uint code = 0;
      if (hProcess != IntPtr.Zero) {
        WaitForSingleObject(hProcess, 1000);
        GetExitCodeProcess(hProcess, out code);
        CloseHandle(hProcess);
        hProcess = IntPtr.Zero;
      }
      if (hThread != IntPtr.Zero) {
        CloseHandle(hThread);
        hThread = IntPtr.Zero;
      }
      if (hPC != IntPtr.Zero) {
        ClosePseudoConsole(hPC);
        hPC = IntPtr.Zero;
      }
      if (hJob != IntPtr.Zero) {
        CloseHandle(hJob);
        hJob = IntPtr.Zero;
      }
      EmitRaw("{\"type\":\"exit\",\"code\":" + code + "}");
    }
  }
}
'@

try {
  Add-Type -TypeDefinition $csharp -Language CSharp | Out-Null
  $bridge = New-Object AgyConPtyBridge
  $bridge.Start([string]$cfg.cmdLine, [string]$cfg.cwd)
} catch {
  Emit-Json @{ type = 'pty_unavailable'; reason = $_.Exception.Message }
  exit 0
}

try {
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try { $msg = $line | ConvertFrom-Json } catch { continue }
    $kind = [string]$msg.type
    if ($kind -eq 'paste') {
      $bridge.WritePaste([string]$msg.text)
    } elseif ($kind -eq 'key') {
      $bridge.WriteRaw([string]$msg.data)
    } elseif ($kind -eq 'terminate') {
      $bridge.Terminate()
      break
    }
  }
} finally {
  $bridge.Terminate()
}
`;

/**
 * Tiny stdlib-only Python PTY supervisor.
 * Allocates a real kernel PTY (`pty.openpty()`), sets 40x120 window size, runs `codex`
 * interactively, answers CPR (`ESC[6n`) & first-run folder trust prompts, and speaks NDJSON
 * control frames on stdin/stdout separate from Codex's PTY stream.
 */
const PYTHON_PTY_BRIDGE = String.raw`
import errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, threading, time

cfg = json.loads(sys.stdin.readline())
cmd = cfg["cmd"]
cwd = cfg["cwd"]
env = cfg["env"]

master, slave = pty.openpty()
try:
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
except Exception:
    pass

def child_setup():
    try:
        os.setsid()
    except Exception:
        pass
    try:
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    except Exception:
        pass

proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=cwd,
    env=env,
    close_fds=True,
    preexec_fn=child_setup,
)
os.close(slave)

write_lock = threading.Lock()
stdout_lock = threading.Lock()
stopped = threading.Event()

def emit(obj):
    with stdout_lock:
        try:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception:
            pass

def write_pty(data: bytes):
    with write_lock:
        offset = 0
        while offset < len(data) and not stopped.is_set():
            chunk = data[offset : offset + 1024]
            try:
                written = os.write(master, chunk)
                offset += written
                if offset < len(data):
                    time.sleep(0.005)
            except BlockingIOError:
                time.sleep(0.01)
            except OSError:
                break

def terminate_child():
    stopped.set()
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    deadline = time.time() + 0.35
    while time.time() < deadline and proc.poll() is None:
        time.sleep(0.02)
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

def stdin_loop():
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            kind = msg.get("type")
            if kind == "paste":
                text = str(msg.get("text", ""))
                payload = ("\x1b[200~" + text + "\x1b[201~").encode("utf-8", "replace")
                write_pty(payload)
                time.sleep(0.12)
                write_pty(b"\r")
            elif kind == "key":
                write_pty(str(msg.get("data", "")).encode("utf-8", "replace"))
            elif kind == "terminate":
                terminate_child()
                break
    except Exception:
        pass
    finally:
        if proc.poll() is None:
            terminate_child()

threading.Thread(target=stdin_loop, daemon=True).start()
emit({"type": "ready", "pid": proc.pid})

tail_buf = b""
trust_dismissed = False
try:
    while True:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 8192)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                break
            if not chunk:
                break
            if b"\x1b[6n" in chunk:
                write_pty(b"\x1b[1;1R")
            tail_buf = (tail_buf + chunk)[-8192:]
            if not trust_dismissed and (
                b"Trust this folder?" in tail_buf
                or b"allow Codex to work in this folder" in tail_buf
                or b"Do you trust the contents of this directory?" in tail_buf
            ):
                trust_dismissed = True
                time.sleep(0.08)
                write_pty(b"\r")
            emit({"type": "pty_out", "text": chunk.decode("utf-8", "replace")})
        elif proc.poll() is not None:
            break
finally:
    stopped.set()
    try:
        os.close(master)
    except Exception:
        pass
    code = proc.wait()
    emit({"type": "exit", "code": code})
`;

interface TokenTotals {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
}

const ZERO_TOKENS: TokenTotals = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
};

function parseTokenTotals(raw: unknown): TokenTotals | undefined {
  if (!isJsonObject(raw)) return undefined;
  return {
    inputTokens: nonNegativeFiniteNumber(raw.input_tokens ?? raw.inputTokens) ?? 0,
    cachedInputTokens: nonNegativeFiniteNumber(raw.cached_input_tokens ?? raw.cachedInputTokens) ?? 0,
    cacheWriteInputTokens: nonNegativeFiniteNumber(raw.cache_write_input_tokens ?? raw.cacheWriteInputTokens) ?? 0,
    outputTokens: nonNegativeFiniteNumber(raw.output_tokens ?? raw.outputTokens) ?? 0,
  };
}

function usageFromTokenDelta(
  current: TokenTotals,
  baseline: TokenTotals,
  costRates?: Model<Api>["cost"],
): Usage {
  const rawInput = Math.max(0, current.inputTokens - baseline.inputTokens);
  const cacheRead = Math.min(rawInput, Math.max(0, current.cachedInputTokens - baseline.cachedInputTokens));
  const cacheWrite = Math.max(0, current.cacheWriteInputTokens - baseline.cacheWriteInputTokens);
  const input = rawInput - cacheRead;
  const output = Math.max(0, current.outputTokens - baseline.outputTokens);
  const costInput = costRates ? (input * costRates.input) / 1_000_000 : 0;
  const costOutput = costRates ? (output * costRates.output) / 1_000_000 : 0;
  const costRead = costRates ? (cacheRead * costRates.cacheRead) / 1_000_000 : 0;
  const costWrite = costRates ? (cacheWrite * costRates.cacheWrite) / 1_000_000 : 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: rawInput + output,
    cost: {
      input: costInput,
      output: costOutput,
      cacheRead: costRead,
      cacheWrite: costWrite,
      total: costInput + costOutput + costRead + costWrite,
    },
  };
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "").replace(CONTROL_STRIP, "");
}

function sanitizeForBracketedPaste(text: string): string {
  return text
    .replaceAll("\x1b[200~", "")
    .replaceAll("\x1b[201~", "")
    .replaceAll("\x1b", "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function listRecentRolloutFiles(codexHome: string): string[] {
  const sessionsDir = path.join(codexHome, "sessions");
  if (!existsSync(sessionsDir)) return [];
  const results: string[] = [];
  const now = new Date();
  // Check today and yesterday in both UTC and local time to survive midnight boundary crossings.
  const dates = new Set<string>();
  for (const offsetDays of [0, -1, 1]) {
    const d = new Date(now.getTime() + offsetDays * 86_400_000);
    dates.add(path.join(String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"), String(d.getUTCDate()).padStart(2, "0")));
    dates.add(path.join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")));
  }
  for (const rel of dates) {
    const dayDir = path.join(sessionsDir, rel);
    try {
      for (const entry of readdirSync(dayDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
          results.push(path.join(dayDir, entry.name));
        }
      }
    } catch {
      // Day directory may not exist yet.
    }
  }
  return results;
}

function inspectRolloutHeader(filePath: string): { threadId?: string; cwd?: string; firstUserText?: string } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    // Real Codex 0.180+ session_meta embeds base_instructions (~20KB+), followed by
    // world_state / turn_context and the first UserMessage item; read up to 256KB.
    const stat = statSync(filePath);
    const readLen = Math.min(stat.size, 262_144);
    if (readLen <= 0) return undefined;
    const buf = Buffer.allocUnsafe(readLen);
    const bytes = readSync(fd, buf, 0, readLen, 0);
    if (bytes <= 0) return undefined;
    const text = buf.subarray(0, bytes).toString("utf8");
    const lines = text.split("\n");
    let threadId: string | undefined;
    let cwd: string | undefined;
    let firstUserText: string | undefined;
    for (const raw of lines) {
      if (!raw.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isJsonObject(parsed)) continue;
      if (parsed.type === "session_meta" && isJsonObject(parsed.payload)) {
        if (typeof parsed.payload.id === "string") threadId = parsed.payload.id;
        if (typeof parsed.payload.cwd === "string") cwd = parsed.payload.cwd;
      } else if (parsed.type === "event_msg" && isJsonObject(parsed.payload)
        && parsed.payload.type === "item_completed" && isJsonObject(parsed.payload.item)
        && parsed.payload.item.type === "UserMessage") {
        firstUserText = messageText(parsed.payload.item.content);
        break;
      } else if (parsed.type === "response_item" && isJsonObject(parsed.payload)
        && parsed.payload.type === "message" && parsed.payload.role === "user") {
        firstUserText = messageText(parsed.payload.content);
      }
    }
    return threadId ? { threadId, cwd, firstUserText } : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export interface CodexMcpServerArg {
  readonly url: string;
  readonly bearerTokenEnv: string;
}

export interface CodexTuiArgs {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  readOnly?: boolean;
  profile?: string;
  customBaseUrl?: string;
  hasApiKey?: boolean;
  mcpServer?: CodexMcpServerArg;
  initialPrompt?: string;
}

function buildCodexMcpArgs(mcpServer?: CodexMcpServerArg): string[] {
  if (!mcpServer) return [];
  return [
    "-c", `mcp_servers.${CODEX_MCP_SERVER_NAME}.url=${JSON.stringify(mcpServer.url)}`,
    "-c", `mcp_servers.${CODEX_MCP_SERVER_NAME}.bearer_token_env_var=${JSON.stringify(mcpServer.bearerTokenEnv)}`,
  ];
}

/**
 * Builds argv for official interactive `codex` TUI (matching the PTY approach of
 * `awslabs/cli-agent-orchestrator`). Produces genuine `originator: codex-tui` and
 * `turn_trigger: user` without altering any HTTP headers or `~/.codex/config.toml`.
 */
export function buildCodexTuiArgs({
  modelId,
  reasoningEffort,
  readOnly,
  profile,
  customBaseUrl,
  hasApiKey,
  mcpServer,
  initialPrompt,
}: CodexTuiArgs): string[] {
  const args = [
    ...(profile ? ["-p", profile] : []),
    ...buildCodexEndpointArgs(customBaseUrl, hasApiKey),
    ...buildCodexMcpArgs(mcpServer),
    "--no-alt-screen",
    "--disable", "shell_snapshot",
    "-c", "check_for_update_on_startup=false",
    "-s", readOnly ? "read-only" : "workspace-write",
    "-a", "never",
  ];
  if (modelId && modelId !== "default" && modelId !== "inherit") {
    args.push("-m", modelId);
  }
  if (reasoningEffort && reasoningEffort !== "off") {
    args.push("-c", 'model_reasoning_effort="' + reasoningEffort + '"');
  }
  if (initialPrompt !== undefined && initialPrompt.length > 0) {
    args.push(initialPrompt);
  }
  return args;
}

/**
 * Builds argv for compatibility fallback (`codex exec --json` / `exec resume --json`) used ONLY
 * on Windows hosts where ConPTY cannot be initialized (or when explicitly forced for testing).
 */
export function buildCodexExecFallbackArgs({
  modelId,
  reasoningEffort,
  readOnly,
  profile,
  customBaseUrl,
  hasApiKey,
  mcpServer,
  threadId,
}: Omit<CodexTuiArgs, "initialPrompt"> & { threadId?: string }): string[] {
  const prefix = [
    ...(profile ? ["-p", profile] : []),
    ...buildCodexEndpointArgs(customBaseUrl, hasApiKey),
    ...buildCodexMcpArgs(mcpServer),
  ];
  const modelArgs = modelId && modelId !== "default" && modelId !== "inherit" ? ["-m", modelId] : [];
  const effortArgs = reasoningEffort && reasoningEffort !== "off"
    ? ["-c", 'model_reasoning_effort="' + reasoningEffort + '"']
    : [];
  if (threadId) {
    return [...prefix, "exec", "resume", "--json", "--skip-git-repo-check", ...modelArgs, ...effortArgs, threadId, "-"];
  }
  return [
    ...prefix,
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-s", readOnly ? "read-only" : "workspace-write",
    "-c", 'approval_policy="never"',
    ...modelArgs,
    ...effortArgs,
    "-",
  ];
}

export interface CodexTuiBinding {
  cwd: string;
  /** Workspace `.agent-team` directory; isolated Codex home lives at `<codexStateDir>/.codex`. */
  codexStateDir?: string;
  env: NodeJS.ProcessEnv;
  name: string;
  profile?: string;
  customBaseUrl?: string;
  apiKey?: string;
  rolePrompt?: string;
  readOnly: boolean;
  allowedTools: readonly string[];
  boardTools?: readonly AgentTool[];
  checkBoardToolAllowed?: (toolName: string) => string | undefined;
  onBoardMutated?: () => void;
  reviewer?: boolean;
  reasoningEffort?: ReasoningEffort;
  redact: Redactor;
  onThreadId?: (id: string) => void;
  onActivity?: (state: ActivityState, tool?: string) => void;
  onModifiedFile?: (file: string) => void;
  onStepMetered?: (usage: Usage, sawTool: boolean) => boolean;
  onToolBudgetCheck?: () => boolean;
  onTranscriptMessage?: (message: unknown, progress?: boolean) => void;
  onPublishedReply?: (reply: AssistantMessage) => void | Promise<void>;
}

interface ActiveTurn {
  readonly model: Model<Api>;
  readonly baselineTokens: TokenTotals;
  meteredTokens: TokenTotals;
  latestTokens: TokenTotals;
  readonly signal: AbortSignal | undefined;
  readonly seenToolCalls: Set<string>;
  readonly responseToolNames: Map<string, string>;
  unpairedDirectCommands: number;
  unpairedDirectEdits: number;
  sawToolInStep: boolean;
  budgetCutOff: boolean;
  sequence: number;
  turnId: string | null;
  reply: string;
  pendingReply: string;
  terminalReply: boolean;
  failedTool: boolean;
  malformedEvent: boolean;
  settled: boolean;
  resolve: (outcome: { status: "completed" | "interrupted" | "budget_reached" | "pty_unavailable" | "failed"; errorMessage?: string }) => void;
  promise: Promise<{ status: "completed" | "interrupted" | "budget_reached" | "pty_unavailable" | "failed"; errorMessage?: string }>;
}

/**
 * Persistent per-member interactive `codex` TUI session running inside a real kernel PTY
 * (`python3` stdlib `pty` on Linux/macOS, native `kernel32.dll` ConPTY via PowerShell on Windows,
 * with automatic compatibility fallback to `codex exec --json` if Windows ConPTY is unavailable).
 * - Sends Turn 1 as the initial interactive prompt and Turn 2+ via bracketed paste into the live composer.
 * - Supports live mid-turn steering (`steer`) and `ESC` interruption (`AbortSignal` / `dispose`).
 * - Tails Codex's own structured `$CODEX_HOME/sessions/.../rollout-*.jsonl` for clean replies,
 *   live tool/thinking transcript events, modified file tracking, and exact token deltas.
 */
export class CodexTuiSession {
  private binding: CodexTuiBinding;
  private bridge: ChildProcess | null = null;
  private mcpBridge: CodexMemberMcpBridge | null = null;
  private bridgeReady = false;
  private useExecFallback = false;
  private activeExecChild: ChildProcess | null = null;
  private launchedModelId: string | null = null;
  private launchedEffort: ReasoningEffort | undefined;
  private threadId: string | null = null;
  private rolloutPath: string | null = null;
  private rolloutOffset = 0;
  private rolloutPartial = "";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private threadTokenTotals: TokenTotals = { ...ZERO_TOKENS };
  private ptyTail = "";
  private activeTurn: ActiveTurn | null = null;
  private disposed = false;

  constructor(binding: CodexTuiBinding) {
    this.binding = binding;
  }

  updateBinding(next: CodexTuiBinding): void {
    const prevToolNames = (this.binding.boardTools ?? []).map((tool) => tool.name).join(",");
    const nextToolNames = (next.boardTools ?? []).map((tool) => tool.name).join(",");
    const restartRequired = this.binding.readOnly !== next.readOnly
      || this.binding.reviewer !== next.reviewer
      || this.binding.profile !== next.profile
      || this.binding.customBaseUrl !== next.customBaseUrl
      || this.binding.apiKey !== next.apiKey
      || this.binding.codexStateDir !== next.codexStateDir
      || prevToolNames !== nextToolNames;
    this.binding = next;
    if (this.mcpBridge !== null && next.boardTools) {
      this.mcpBridge.updateTools(next.boardTools);
    }
    if (restartRequired) {
      this.threadId = null;
      if (this.bridge !== null || this.activeExecChild !== null) {
        void this.resetProcess();
      }
    }
  }

  canSteer(): boolean {
    return !this.disposed
      && !this.useExecFallback
      && this.bridge !== null
      && this.bridgeReady
      && this.bridge.exitCode === null
      && this.bridge.signalCode === null
      && this.activeTurn !== null
      && !this.activeTurn.settled;
  }

  async steer(text: string): Promise<boolean> {
    if (!this.canSteer()) return false;
    try {
      this.sendBridge({ type: "paste", text: sanitizeForBracketedPaste(this.binding.redact(text)) });
      return true;
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      turn.settled = true;
      turn.resolve({ status: "interrupted", errorMessage: "Request was aborted" });
    }
    await this.resetProcess();
    const mcp = this.mcpBridge;
    this.mcpBridge = null;
    if (mcp !== null) {
      await mcp.close().catch(() => undefined);
    }
  }

  private redactOutput(text: string): string {
    const redacted = this.binding.redact(text);
    const token = this.mcpBridge?.getEndpoint()?.token;
    return token ? redacted.replaceAll(token, "[redacted]") : redacted;
  }

  private async ensureMcpEndpoint(): Promise<CodexMemberMcpEndpoint | undefined> {
    const tools = this.binding.boardTools;
    if (!tools || tools.length === 0) return undefined;
    if (this.mcpBridge === null) {
      this.mcpBridge = new CodexMemberMcpBridge({
        tools,
        redact: this.binding.redact,
        beforeCall: (toolName) => this.binding.checkBoardToolAllowed?.(toolName),
        onAfterMutate: () => this.binding.onBoardMutated?.(),
      });
    } else {
      this.mcpBridge.updateTools(tools);
    }
    return this.mcpBridge.start();
  }

  createStreamFn(model: Model<Api>): StreamFn {
    return (_requestedModel, context, options) => {
      const stream = createAssistantMessageEventStream();
      const signal = options?.signal;
      const partial: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: EMPTY_USAGE,
        timestamp: Date.now(),
        stopReason: "stop",
      };
      void this.executeTurn(model, context, options, partial, stream, signal);
      return stream;
    };
  }

  private sendBridge(payload: Record<string, unknown>): void {
    if (!this.bridge || !this.bridge.stdin || this.bridge.stdin.destroyed) {
      throw new Error("Codex CLI TUI session is not running.");
    }
    this.bridge.stdin.write(JSON.stringify(payload) + "\n");
  }

  private async resetProcess(): Promise<void> {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.rolloutPath !== null) {
      claimedRolloutFiles.delete(this.rolloutPath);
      this.rolloutPath = null;
    }
    this.rolloutOffset = 0;
    this.rolloutPartial = "";
    this.bridgeReady = false;
    if (!this.useExecFallback) {
      this.threadId = null;
    }
    this.launchedModelId = null;
    this.launchedEffort = undefined;
    const proc = this.bridge;
    this.bridge = null;
    if (proc !== null) {
      try { proc.stdin?.write(JSON.stringify({ type: "terminate" }) + "\n"); } catch { /* ignore */ }
      try { proc.stdin?.end(); } catch { /* ignore */ }
      await stopTree(proc);
    }
    const execProc = this.activeExecChild;
    this.activeExecChild = null;
    if (execProc !== null) {
      await stopTree(execProc);
    }
  }

  private allowExecFallback(): boolean {
    return WINDOWS || readEnvValue(this.binding.env, "AGENT_TEAM_CODEX_PTY_FALLBACK")?.trim() === "1";
  }

  private launchInteractivePty(
    modelId: string,
    reasoningEffort: ReasoningEffort | undefined,
    initialPrompt: string,
    mcpEndpoint?: CodexMemberMcpEndpoint,
  ): { codexHome: string; existingRollouts: Set<string>; fallbackImmediate?: true } {
    const codexBin = resolveCodexBinary(this.binding.env);
    if (!codexBin) throw new Error(INSTALL_HINT);

    const customBaseUrl = this.binding.customBaseUrl && !isCodexInheritBaseUrl(this.binding.customBaseUrl)
      ? this.binding.customBaseUrl
      : undefined;
    const mcpServer = mcpEndpoint ? { url: mcpEndpoint.url, bearerTokenEnv: CODEX_MCP_TOKEN_ENV } : undefined;
    const codexArgs = buildCodexTuiArgs({
      modelId,
      reasoningEffort,
      readOnly: this.binding.readOnly || this.binding.reviewer,
      profile: this.binding.profile,
      customBaseUrl,
      hasApiKey: Boolean(this.binding.apiKey),
      mcpServer,
      initialPrompt,
    });

    const codexHome = ensureIsolatedCodexHome(
      resolveWorkspaceCodexHome({
        env: this.binding.env,
        stateDir: this.binding.codexStateDir,
        workspaceRoot: this.binding.cwd,
      }),
    );
    const childEnv = buildCodexChildEnv(this.binding.env, codexHome);
    // Ensure a realistic interactive TERM inside our real PTY so codex-tui renders cleanly.
    const existingTerm = readEnvValue(childEnv, "TERM")?.trim();
    if (!existingTerm || existingTerm.toLowerCase() === "dumb") {
      childEnv.TERM = "xterm-256color";
    }
    if (this.binding.apiKey) {
      childEnv[CODEX_PROVIDER_KEY_ENV] = this.binding.apiKey;
    }
    if (mcpEndpoint) {
      childEnv[CODEX_MCP_TOKEN_ENV] = mcpEndpoint.token;
      ensureLoopbackNoProxy(childEnv);
    }
    const existingRollouts = new Set(listRecentRolloutFiles(codexHome));

    if (readEnvValue(this.binding.env, "AGENT_TEAM_CODEX_PTY_FALLBACK")?.trim() === "1") {
      return { codexHome, existingRollouts, fallbackImmediate: true };
    }

    let bridge: ChildProcess;
    let initPayload: Record<string, unknown>;
    if (WINDOWS) {
      const cmdLine = buildWindowsCommandLine(codexBin, codexArgs);
      if (cmdLine === null) {
        return { codexHome, existingRollouts, fallbackImmediate: true };
      }
      const psBin = readEnvValue(this.binding.env, "AGENT_TEAM_POWERSHELL_BIN")?.trim() || "powershell.exe";
      const encoded = Buffer.from(WINDOWS_CONPTY_BRIDGE, "utf16le").toString("base64");
      bridge = spawn(psBin, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        cwd: this.binding.cwd,
        env: childEnv,
        detached: false,
        windowsHide: true,
      });
      initPayload = { cmdLine, cwd: this.binding.cwd };
    } else {
      const cmd = /\.[cm]?js$/iu.test(codexBin) ? [process.execPath, codexBin, ...codexArgs] : [codexBin, ...codexArgs];
      const pythonBin = readEnvValue(this.binding.env, "AGENT_TEAM_PYTHON_BIN")?.trim() || "python3";
      bridge = spawn(pythonBin, ["-u", "-c", PYTHON_PTY_BRIDGE], {
        cwd: this.binding.cwd,
        env: childEnv,
        detached: true,
        windowsHide: true,
      });
      initPayload = { cmd, cwd: this.binding.cwd, env: childEnv };
    }

    this.bridge = bridge;
    this.bridgeReady = false;
    this.launchedModelId = modelId;
    this.launchedEffort = reasoningEffort;
    this.ptyTail = "";

    let bridgeStderr = "";
    bridge.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.bridge !== bridge) return;
      bridgeStderr = (bridgeStderr + chunk).slice(-2048);
    });
    if (bridge.stdout) {
      readLines(
        bridge.stdout,
        (line) => this.handleBridgeLine(bridge, line),
        () => { /* ignore oversize pty chunk */ },
      );
    }
    bridge.on("error", (error) => {
      if (this.bridge !== bridge) return;
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        if (!this.bridgeReady && this.allowExecFallback()) {
          turn.resolve({ status: "pty_unavailable", errorMessage: this.redactOutput(error.message) });
          return;
        }
        const hint = !WINDOWS && (error as NodeJS.ErrnoException).code === "ENOENT" ? ` ${PYTHON_PTY_HINT}` : "";
        turn.resolve({ status: "failed", errorMessage: `Codex TUI PTY error: ${this.redactOutput(error.message)}${hint}` });
      }
    });
    bridge.on("close", (code, signal) => {
      if (this.bridge !== bridge) return;
      const wasReady = this.bridgeReady;
      this.bridge = null;
      this.bridgeReady = false;
      this.drainRolloutFile();
      if (this.pollTimer !== null) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      if (this.rolloutPath !== null) {
        claimedRolloutFiles.delete(this.rolloutPath);
        this.rolloutPath = null;
      }
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        if (!wasReady && this.allowExecFallback()) {
          turn.resolve({ status: "pty_unavailable" });
          return;
        }
        const tail = this.redactOutput(stripAnsi(this.ptyTail).trim().slice(-1500));
        const errDetail = [tail, this.redactOutput(bridgeStderr.trim())].filter(Boolean).join("\n");
        const suffix = errDetail ? `\n${errDetail}` : "";
        turn.resolve({
          status: "failed",
          errorMessage: `Codex CLI TUI exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
        });
      }
    });

    bridge.stdin?.on("error", () => { /* handled by close */ });
    bridge.stdin?.write(JSON.stringify(initPayload) + "\n");
    return { codexHome, existingRollouts };
  }

  private handleBridgeLine(bridge: ChildProcess, line: string): void {
    if (this.bridge !== bridge) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isJsonObject(parsed)) return;
    if (parsed.type === "ready") {
      this.bridgeReady = true;
      return;
    }
    if (parsed.type === "pty_unavailable") {
      const turn = this.activeTurn;
      if (turn && !turn.settled && this.allowExecFallback()) {
        turn.settled = true;
        const reason = typeof parsed.reason === "string" ? this.binding.redact(parsed.reason) : undefined;
        turn.resolve({ status: "pty_unavailable", ...(reason ? { errorMessage: reason } : {}) });
      }
      return;
    }
    if (parsed.type === "pty_out" && typeof parsed.text === "string") {
      this.ptyTail = (this.ptyTail + parsed.text).slice(-8192);
    }
  }

  private startRolloutPoller(codexHome: string, existingRollouts: Set<string>, expectedPrompt: string): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    const targetCwd = canonicalDir(this.binding.cwd);
    const startedAt = Date.now();
    const promptPrefix = expectedPrompt.slice(0, 120);

    const tick = (): void => {
      if (this.disposed) return;
      if (this.rolloutPath === null) {
        const candidates = listRecentRolloutFiles(codexHome)
          .filter((file) => !existingRollouts.has(file) && !claimedRolloutFiles.has(file));
        const matchingCwd: Array<{ file: string; threadId: string; firstUserText?: string }> = [];
        for (const file of candidates) {
          const info = inspectRolloutHeader(file);
          if (!info?.threadId) continue;
          if (info.cwd && canonicalDir(info.cwd) !== targetCwd) continue;
          matchingCwd.push({ file, threadId: info.threadId, firstUserText: info.firstUserText });
        }
        let chosen: { file: string; threadId: string } | undefined;
        const promptNorm = expectedPrompt.trim();
        const prefixNorm = promptPrefix.trim();
        for (const candidate of matchingCwd) {
          if (!candidate.firstUserText) continue;
          const got = candidate.firstUserText.trim();
          if (got === promptNorm || (prefixNorm.length > 0 && got.startsWith(prefixNorm))) {
            chosen = candidate;
            break;
          }
        }
        // Fallback only after waiting >3s if a stub/older Codex emits session_meta without UserMessage.
        if (!chosen && Date.now() - startedAt > 3000 && matchingCwd.length === 1 && !matchingCwd[0]!.firstUserText) {
          chosen = matchingCwd[0];
        }
        if (chosen) {
          claimedRolloutFiles.add(chosen.file);
          this.rolloutPath = chosen.file;
          this.rolloutOffset = 0;
          this.rolloutPartial = "";
          if (/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(chosen.threadId)) {
            this.threadId = chosen.threadId;
            this.binding.onThreadId?.(chosen.threadId);
          }
        } else if (Date.now() - startedAt > ROLLOUT_DISCOVERY_TIMEOUT_MS) {
          const turn = this.activeTurn;
          if (turn && !turn.settled) {
            turn.settled = true;
            const tail = this.binding.redact(stripAnsi(this.ptyTail).trim().slice(-1500));
            turn.resolve({
              status: "failed",
              errorMessage: `Timed out waiting for Codex CLI TUI session rollout.${tail ? `\n${tail}` : ""}`,
            });
            void this.resetProcess();
          }
          return;
        }
      }
      if (this.rolloutPath !== null) {
        this.drainRolloutFile();
      }
    };

    this.pollTimer = setInterval(tick, ROLLOUT_POLL_MS);
    this.pollTimer.unref();
    tick();
  }

  private drainRolloutFile(): void {
    const file = this.rolloutPath;
    if (!file) return;
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size <= this.rolloutOffset) return;

    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
      const toRead = size - this.rolloutOffset;
      const chunk = Buffer.allocUnsafe(toRead);
      const bytes = readSync(fd, chunk, 0, toRead, this.rolloutOffset);
      if (bytes <= 0) return;
      this.rolloutOffset += bytes;
      const text = this.rolloutPartial + chunk.subarray(0, bytes).toString("utf8");
      const lines = text.split("\n");
      this.rolloutPartial = lines.pop() ?? "";
      if (this.rolloutPartial.length > MAX_LINE_BYTES) {
        this.rolloutPartial = "";
        if (this.activeTurn) this.activeTurn.malformedEvent = true;
      }
      for (const raw of lines) {
        if (!raw.trim()) continue;
        this.handleRolloutLine(raw);
      }
    } catch {
      // Transient read race while Codex appends; retry on next poll tick.
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private emitAssistantBlock(block: JsonObject): void {
    this.binding.onTranscriptMessage?.(
      { role: "assistant", content: [block], timestamp: Date.now() },
      block.type === "text",
    );
  }

  private flushProgress(turn: ActiveTurn): void {
    if (!turn.pendingReply) return;
    this.emitAssistantBlock({ type: "text", text: this.binding.redact(turn.pendingReply) });
    turn.pendingReply = "";
  }

  private triggerBudgetCutoff(turn: ActiveTurn): void {
    if (turn.budgetCutOff || turn.settled) return;
    turn.budgetCutOff = true;
    this.flushProgress(turn);
    try {
      this.sendBridge({ type: "key", data: "\x1b" });
    } catch { /* ignore */ }
    const timer = setTimeout(() => {
      if (!turn.settled) {
        turn.settled = true;
        turn.resolve({ status: "budget_reached" });
        void this.resetProcess();
      }
    }, INTERRUPT_GRACE_MS);
    timer.unref();
  }

  private recordTokenTotals(turn: ActiveTurn | null, totals: TokenTotals): void {
    this.threadTokenTotals = totals;
    if (!turn) return;
    turn.latestTokens = totals;
    const stepDelta = usageFromTokenDelta(totals, turn.meteredTokens, turn.model.cost);
    if (stepDelta.totalTokens === 0 && (stepDelta.cacheWrite ?? 0) === 0) return;
    turn.meteredTokens = { ...totals };
    const sawTool = turn.sawToolInStep;
    turn.sawToolInStep = false;
    if (this.binding.onStepMetered?.(stepDelta, sawTool) === true) {
      this.triggerBudgetCutoff(turn);
    }
  }

  private handleRolloutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (this.activeTurn) this.activeTurn.malformedEvent = true;
      return;
    }
    if (!isJsonObject(parsed)) return;

    const topType = parsed.type;
    const payload = isJsonObject(parsed.payload) ? parsed.payload : undefined;
    if (!payload) return;

    if (topType === "token_usage_record") {
      const totals = parseTokenTotals(payload.thread_token_usage);
      if (totals) this.recordTokenTotals(this.activeTurn, totals);
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;
    const redact = this.binding.redact;

    if (topType === "event_msg") {
      const evType = payload.type;
      if (evType === "task_started") {
        if (typeof payload.turn_id === "string") turn.turnId = payload.turn_id;
        this.binding.onActivity?.("thinking");
        return;
      }

      if (evType === "token_count") {
        const info = isJsonObject(payload.info) ? payload.info : undefined;
        const totals = parseTokenTotals(info?.total_token_usage);
        if (totals) this.recordTokenTotals(turn, totals);
        return;
      }

      if (evType === "item_completed" && isJsonObject(payload.item)) {
        this.handleCompletedItem(turn, payload.item);
        return;
      }

      if (evType === "task_complete") {
        if (turn.settled) return;
        if (turn.budgetCutOff) {
          turn.settled = true;
          turn.resolve({ status: "budget_reached" });
          return;
        }
        if (isJsonObject(payload.error)) {
          turn.settled = true;
          const errMsg = typeof payload.error.message === "string"
            ? redact(payload.error.message)
            : "Codex CLI TUI turn failed.";
          turn.resolve({ status: "failed", errorMessage: errMsg });
          return;
        }
        if (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim().length > 0) {
          turn.reply = payload.last_agent_message;
          turn.terminalReply = true;
        }
        turn.settled = true;
        turn.resolve({ status: "completed" });
        return;
      }

      if (evType === "turn_aborted") {
        if (turn.settled) return;
        turn.settled = true;
        if (turn.budgetCutOff) {
          turn.resolve({ status: "budget_reached" });
          return;
        }
        const reason = typeof payload.reason === "string" ? payload.reason : "interrupted";
        turn.resolve({
          status: reason === "interrupted" ? "interrupted" : "failed",
          errorMessage: reason === "interrupted" ? "Request was aborted" : `Codex CLI TUI turn aborted: ${redact(reason)}`,
        });
        void this.resetProcess();
        return;
      }

      if (evType === "error") {
        if (turn.settled) return;
        const rawMsg = typeof payload.message === "string" ? payload.message : "";
        const isTransientRetry = payload.will_retry === true
          || (payload.will_retry !== false && /\b(?:reconnecting|retrying)\b/iu.test(rawMsg));
        if (isTransientRetry) {
          this.binding.onActivity?.("thinking");
          return;
        }
        const errMsg = rawMsg ? redact(rawMsg) : "Codex CLI TUI error.";
        turn.settled = true;
        turn.resolve({ status: "failed", errorMessage: errMsg });
        void this.resetProcess();
        return;
      }
    }

    if (topType === "response_item") {
      const itemType = payload.type;
      if (itemType === "function_call" || itemType === "custom_tool_call") {
        const callName = typeof payload.name === "string" ? payload.name : "tool";
        const callId = typeof payload.call_id === "string" ? sliceSurrogateSafe(redact(payload.call_id), 0, 128) : "tui-" + (++turn.sequence);
        if (!turn.seenToolCalls.has(callId)) {
          turn.seenToolCalls.add(callId);
          turn.responseToolNames.set(callId, callName);
          turn.sawToolInStep = true;
          turn.terminalReply = false;
          this.flushProgress(turn);
          const isDirectShell = itemType === "function_call"
            && (callName === "exec_command" || callName === "shell" || callName === "shell_command" || callName === "local_shell");
          const isCmd = isDirectShell || callName === "exec" || callName === "shell" || callName === "exec_command";
          const isEdit = callName === "apply_patch" || callName === "write_file" || callName === "edit_file";
          if (isDirectShell) turn.unpairedDirectCommands += 1;
          if (isEdit) turn.unpairedDirectEdits += 1;
          this.binding.onActivity?.(isCmd ? "running_cmd" : isEdit ? "coding" : "reading", callName);
          const rawInput = itemType === "custom_tool_call" ? payload.input : payload.arguments;
          let argsObj: JsonObject = {};
          if (typeof rawInput === "string") {
            const trimmed = rawInput.trim();
            if (trimmed.startsWith("{")) {
              try {
                const parsedArgs = JSON.parse(trimmed);
                argsObj = isJsonObject(parsedArgs) ? (redactPayload(parsedArgs, redact) as JsonObject) : { input: redact(sliceSurrogateSafe(trimmed, 0, 4096)) };
              } catch {
                argsObj = { input: redact(sliceSurrogateSafe(trimmed, 0, 4096)) };
              }
            } else if (trimmed.length > 0) {
              argsObj = { input: redact(sliceSurrogateSafe(trimmed, 0, 4096)) };
            }
          } else if (rawInput !== undefined) {
            argsObj = redactPayload({ input: rawInput }, redact) as JsonObject;
          }
          this.emitAssistantBlock({
            type: "toolCall",
            name: callName,
            id: callId,
            arguments: argsObj,
          });
          if (this.binding.onToolBudgetCheck?.() === true) {
            this.triggerBudgetCutoff(turn);
          }
        }
        return;
      }

      if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        const callId = typeof payload.call_id === "string" ? sliceSurrogateSafe(redact(payload.call_id), 0, 128) : undefined;
        if (callId && turn.responseToolNames.has(callId)) {
          const toolName = turn.responseToolNames.get(callId) ?? "tool";
          const outRaw = payload.output;
          const outText = typeof outRaw === "string"
            ? redact(outRaw)
            : Array.isArray(outRaw)
              ? redact(messageText(outRaw) || outputText(outRaw, redact))
              : outputText(outRaw, redact);
          this.binding.onTranscriptMessage?.({
            role: "toolResult",
            toolCallId: callId,
            toolName,
            isError: false,
            timestamp: Date.now(),
            content: [{ type: "text", text: sliceSurrogateSafe(outText, 0, 8192) }],
          });
          this.binding.onActivity?.("thinking");
        }
      }
    }
  }

  private handleCompletedItem(turn: ActiveTurn, item: JsonObject): void {
    const redact = this.binding.redact;
    const rawType = typeof item.type === "string" ? item.type : "";
    const normType = rawType.toLowerCase();

    if (normType === "reasoning") {
      turn.terminalReply = false;
      this.flushProgress(turn);
      const summary = Array.isArray(item.summary_text)
        ? item.summary_text.filter((s): s is string => typeof s === "string").join("\n")
        : "";
      const raw = Array.isArray(item.raw_content)
        ? item.raw_content.filter((s): s is string => typeof s === "string").join("\n")
        : "";
      const text = [summary, raw].filter(Boolean).join("\n").trim() || messageText(item.text ?? item.content);
      if (text) this.emitAssistantBlock({ type: "thinking", thinking: redact(text) });
      this.binding.onActivity?.("thinking");
      return;
    }

    if (normType === "agentmessage" || normType === "agent_message") {
      const text = typeof item.text === "string" ? item.text : messageText(item.content);
      if (text.length > 0) {
        this.flushProgress(turn);
        turn.reply = text;
        if (item.phase === "commentary") {
          this.emitAssistantBlock({ type: "text", text: redact(text) });
          turn.pendingReply = "";
          turn.terminalReply = false;
        } else {
          turn.pendingReply = text;
          turn.terminalReply = true;
        }
      }
      return;
    }

    if (normType === "commandexecution" || normType === "command_execution") {
      turn.sawToolInStep = true;
      turn.terminalReply = false;
      this.flushProgress(turn);
      const id = typeof item.id === "string" && item.id ? sliceSurrogateSafe(redact(item.id), 0, 128) : "codex-" + (++turn.sequence);
      const exitCode = typeof item.exit_code === "number" ? item.exit_code
        : typeof item.exitCode === "number" ? item.exitCode : undefined;
      const isError = exitCode !== undefined && exitCode !== 0;
      if (isError) turn.failedTool = true;
      if (turn.seenToolCalls.has(id) || turn.unpairedDirectCommands > 0) {
        if (turn.unpairedDirectCommands > 0) turn.unpairedDirectCommands -= 1;
        this.binding.onActivity?.("thinking");
        return;
      }
      const command = typeof item.command === "string"
        ? item.command
        : Array.isArray(item.command)
          ? item.command.filter((part): part is string => typeof part === "string").join(" ")
          : "";
      this.binding.onActivity?.("running_cmd", "run_command");
      this.emitAssistantBlock({
        type: "toolCall",
        name: "run_command",
        id,
        arguments: redactPayload({ command }, redact) as JsonObject,
      });
      const out = item.aggregated_output ?? item.aggregatedOutput ?? "";
      this.binding.onTranscriptMessage?.({
        role: "toolResult",
        toolCallId: id,
        toolName: "run_command",
        isError,
        timestamp: Date.now(),
        content: [{ type: "text", text: sliceSurrogateSafe(`Exit code: ${exitCode ?? "unknown"}\n${outputText(out, redact)}`, 0, 8192) }],
      });
      this.binding.onActivity?.("thinking");
      return;
    }

    if (normType === "filechange" || normType === "file_change") {
      turn.sawToolInStep = true;
      turn.terminalReply = false;
      this.flushProgress(turn);
      const id = typeof item.id === "string" && item.id ? sliceSurrogateSafe(redact(item.id), 0, 128) : "codex-" + (++turn.sequence);
      const files = new Set<string>();
      const changes = Array.isArray(item.changes) ? item.changes : [];
      for (const change of changes) {
        const file = changedFile(this.binding.cwd, change);
        if (file) files.add(file);
      }
      const isError = item.status === "failed" || item.status === "declined";
      if (isError) turn.failedTool = true;
      else {
        for (const file of files) this.binding.onModifiedFile?.(file);
      }
      if (turn.seenToolCalls.has(id) || turn.unpairedDirectEdits > 0) {
        if (turn.unpairedDirectEdits > 0) turn.unpairedDirectEdits -= 1;
        this.binding.onActivity?.("thinking");
        return;
      }
      this.binding.onActivity?.("coding", "edit_file");
      this.emitAssistantBlock({
        type: "toolCall",
        name: "edit_file",
        id,
        arguments: redactPayload({ files: [...files] }, redact) as JsonObject,
      });
      this.binding.onTranscriptMessage?.({
        role: "toolResult",
        toolCallId: id,
        toolName: "edit_file",
        isError,
        timestamp: Date.now(),
        content: [{ type: "text", text: sliceSurrogateSafe([String(item.status ?? "completed"), ...files].join("\n"), 0, 8192) }],
      });
      this.binding.onActivity?.("thinking");
    }
  }

  private async executeExecFallbackTurn(
    model: Model<Api>,
    reasoningEffort: ReasoningEffort | undefined,
    promptText: string,
    partial: AssistantMessage,
    stream: ReturnType<typeof createAssistantMessageEventStream>,
    signal: AbortSignal | undefined,
    mcpEndpoint?: CodexMemberMcpEndpoint,
  ): Promise<void> {
    const redact = (text: string) => this.redactOutput(text);
    const customBaseUrl = this.binding.customBaseUrl && !isCodexInheritBaseUrl(this.binding.customBaseUrl)
      ? this.binding.customBaseUrl
      : undefined;
    const codexHome = ensureIsolatedCodexHome(
      resolveWorkspaceCodexHome({
        env: this.binding.env,
        stateDir: this.binding.codexStateDir,
        workspaceRoot: this.binding.cwd,
      }),
    );
    const mcpServer = mcpEndpoint ? { url: mcpEndpoint.url, bearerTokenEnv: CODEX_MCP_TOKEN_ENV } : undefined;
    const args = buildCodexExecFallbackArgs({
      modelId: model.id,
      reasoningEffort,
      readOnly: this.binding.readOnly || this.binding.reviewer,
      profile: this.binding.profile,
      customBaseUrl,
      hasApiKey: Boolean(this.binding.apiKey),
      mcpServer,
      threadId: this.threadId ?? undefined,
    });
    const extraEnv: Record<string, string> = {};
    if (this.binding.apiKey) extraEnv[CODEX_PROVIDER_KEY_ENV] = this.binding.apiKey;
    if (mcpEndpoint) {
      extraEnv[CODEX_MCP_TOKEN_ENV] = mcpEndpoint.token;
      const noProxyEnv: NodeJS.ProcessEnv = {};
      for (const key of Object.keys(this.binding.env)) {
        if (key.toUpperCase() === "NO_PROXY" && this.binding.env[key]) {
          noProxyEnv[key] = this.binding.env[key];
        }
      }
      ensureLoopbackNoProxy(noProxyEnv);
      for (const [key, val] of Object.entries(noProxyEnv)) {
        if (val) extraEnv[key] = val;
      }
    }
    const child = startCodex(
      this.binding.env,
      this.binding.cwd,
      args,
      Object.keys(extraEnv).length > 0 ? extraEnv : undefined,
      codexHome,
    );
    this.activeExecChild = child;

    let turnError: string | undefined;
    let stderrText = "";
    let meteredInExec = false;
    const turn: ActiveTurn = {
      model,
      baselineTokens: { ...ZERO_TOKENS },
      meteredTokens: { ...ZERO_TOKENS },
      latestTokens: { ...ZERO_TOKENS },
      signal,
      seenToolCalls: new Set(),
      responseToolNames: new Map(),
      unpairedDirectCommands: 0,
      unpairedDirectEdits: 0,
      sawToolInStep: false,
      budgetCutOff: false,
      sequence: 0,
      turnId: null,
      reply: "",
      pendingReply: "",
      terminalReply: false,
      failedTool: false,
      malformedEvent: false,
      settled: false,
      resolve: () => undefined,
      promise: Promise.resolve({ status: "completed" }),
    };

    const onAbort = (): void => {
      void stopTree(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderrText = (stderrText + chunk).slice(-2048);
      });
      if (child.stdout) {
        readLines(
          child.stdout,
          (line) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              turn.malformedEvent = true;
              return;
            }
            if (!isJsonObject(parsed)) return;
            const evType = parsed.type;
            if (evType === "thread.started" && typeof parsed.thread_id === "string") {
              if (/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(parsed.thread_id)) {
                this.threadId = parsed.thread_id;
                this.binding.onThreadId?.(parsed.thread_id);
              }
              return;
            }
            if (evType === "turn.started") {
              this.binding.onActivity?.("thinking");
              return;
            }
            if (evType === "item.completed" && isJsonObject(parsed.item)) {
              this.handleCompletedItem(turn, parsed.item);
              return;
            }
            if (evType === "turn.completed") {
              const totals = parseTokenTotals(parsed.usage);
              if (totals) {
                turn.latestTokens = totals;
                const delta = usageFromTokenDelta(totals, turn.meteredTokens, model.cost);
                if (delta.totalTokens > 0 || (delta.cacheWrite ?? 0) > 0) {
                  turn.meteredTokens = { ...totals };
                  meteredInExec = true;
                  const sawTool = turn.sawToolInStep;
                  turn.sawToolInStep = false;
                  if (this.binding.onStepMetered?.(delta, sawTool) === true) {
                    turn.budgetCutOff = true;
                    void stopTree(child);
                  }
                }
              }
              return;
            }
            if (evType === "turn.failed" && isJsonObject(parsed.error) && typeof parsed.error.message === "string") {
              turnError = redact(parsed.error.message);
              return;
            }
            if (evType === "error" && typeof parsed.message === "string") {
              const isTransientRetry = parsed.will_retry === true
                || (parsed.will_retry !== false && /\b(?:reconnecting|retrying)\b/iu.test(parsed.message));
              if (!isTransientRetry) turnError = redact(parsed.message);
            }
          },
          () => { turn.malformedEvent = true; },
        );
      }

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.once("close", (code) => resolve(code));
        child.stdin?.on("error", () => { /* handled by close */ });
        child.stdin?.end(promptText, "utf8");
      });

      signal?.throwIfAborted();
      if (turn.budgetCutOff) {
        partial.usage = EMPTY_USAGE;
        partial.timestamp = Date.now();
        const reply = redact(turn.reply);
        stream.push({ type: "start", partial });
        partial.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        partial.content[0] = { type: "text", text: reply };
        stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
        stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
        if (reply && !turn.pendingReply) await this.binding.onPublishedReply?.(partial);
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      if (turnError) throw new Error(turnError);
      if (exitCode !== 0) {
        const detail = redact(stderrText.trim());
        throw new Error(`Codex CLI exec fallback failed (code=${exitCode ?? "null"})${detail ? `: ${detail}` : ""}`);
      }
      if (this.binding.reviewer && (turn.malformedEvent || turn.failedTool || !turn.terminalReply || !turn.reply.trim())) {
        throw new Error("Codex CLI review failed: invalid stream, failed tool or missing final reply.");
      }

      partial.usage = meteredInExec || this.binding.onStepMetered
        ? usageFromTokenDelta(turn.latestTokens, turn.meteredTokens, model.cost)
        : usageFromTokenDelta(turn.latestTokens, turn.baselineTokens, model.cost);
      partial.timestamp = Date.now();
      const reply = redact(turn.reply);
      stream.push({ type: "start", partial });
      partial.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      partial.content[0] = { type: "text", text: reply };
      stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
      stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
      if (reply && !turn.pendingReply) await this.binding.onPublishedReply?.(partial);
      stream.push({ type: "done", reason: "stop", message: partial });
      stream.end(partial);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (this.activeExecChild === child) this.activeExecChild = null;
    }
  }

  private async executeTurn(
    model: Model<Api>,
    context: TranscriptContext,
    options: Parameters<StreamFn>[2],
    partial: AssistantMessage,
    stream: ReturnType<typeof createAssistantMessageEventStream>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const redact = (text: string) => this.redactOutput(text);
    let turn: ActiveTurn | null = null;
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      const reasoningEffort = options && Object.hasOwn(options, "reasoning")
        ? options.reasoning
        : this.binding.reasoningEffort;

      // Restart the interactive TUI PTY if the model or reasoning effort changed on switchModel.
      if (this.bridge !== null && (this.launchedModelId !== model.id || this.launchedEffort !== reasoningEffort)) {
        await this.resetProcess();
      }
      if (this.useExecFallback && (this.launchedModelId !== null && (this.launchedModelId !== model.id || this.launchedEffort !== reasoningEffort))) {
        this.threadId = null;
      }

      const alive = !this.useExecFallback && this.bridge !== null && this.bridge.exitCode === null && this.bridge.signalCode === null;
      const boardToolNames = (this.binding.boardTools ?? []).map((tool) => tool.name);
      const promptText = redact(promptFor(
        {
          cwd: this.binding.cwd,
          env: this.binding.env,
          name: this.binding.name,
          rolePrompt: this.binding.rolePrompt,
          allowedTools: this.binding.allowedTools,
          boardTools: boardToolNames,
          readOnly: this.binding.readOnly,
          reviewer: this.binding.reviewer,
          threadId: (alive || this.useExecFallback) && this.threadId ? this.threadId : undefined,
          redact,
        },
        context,
      ));

      const mcpEndpoint = await this.ensureMcpEndpoint();

      if (this.useExecFallback) {
        this.launchedModelId = model.id;
        this.launchedEffort = reasoningEffort;
        await this.executeExecFallbackTurn(model, reasoningEffort, promptText, partial, stream, signal, mcpEndpoint);
        return;
      }

      let resolveTurn!: (outcome: { status: "completed" | "interrupted" | "budget_reached" | "pty_unavailable" | "failed"; errorMessage?: string }) => void;
      const promise = new Promise<{ status: "completed" | "interrupted" | "budget_reached" | "pty_unavailable" | "failed"; errorMessage?: string }>((resolve) => {
        resolveTurn = resolve;
      });
      turn = {
        model,
        baselineTokens: { ...this.threadTokenTotals },
        meteredTokens: { ...this.threadTokenTotals },
        latestTokens: { ...this.threadTokenTotals },
        signal,
        seenToolCalls: new Set(),
        responseToolNames: new Map(),
        unpairedDirectCommands: 0,
        unpairedDirectEdits: 0,
        sawToolInStep: false,
        budgetCutOff: false,
        sequence: 0,
        turnId: null,
        reply: "",
        pendingReply: "",
        terminalReply: false,
        failedTool: false,
        malformedEvent: false,
        settled: false,
        resolve: resolveTurn,
        promise,
      };
      this.activeTurn = turn;

      onAbort = (): void => {
        const active = turn;
        if (!active || active.settled) return;
        try {
          this.sendBridge({ type: "key", data: "\x1b" });
        } catch { /* ignore */ }
        const forceTimer = setTimeout(() => {
          if (!active.settled) {
            active.settled = true;
            active.resolve({ status: "interrupted", errorMessage: "Request was aborted" });
            void this.resetProcess();
          }
        }, INTERRUPT_GRACE_MS);
        forceTimer.unref();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      if (!alive) {
        this.threadTokenTotals = { ...ZERO_TOKENS };
        turn.meteredTokens = { ...ZERO_TOKENS };
        turn.latestTokens = { ...ZERO_TOKENS };
        const launched = this.launchInteractivePty(model.id, reasoningEffort, promptText, mcpEndpoint);
        if (launched.fallbackImmediate) {
          this.activeTurn = null;
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
          this.useExecFallback = true;
          this.launchedModelId = model.id;
          this.launchedEffort = reasoningEffort;
          await this.executeExecFallbackTurn(model, reasoningEffort, promptText, partial, stream, signal, mcpEndpoint);
          return;
        }
        this.startRolloutPoller(launched.codexHome, launched.existingRollouts, promptText);
      } else {
        this.sendBridge({ type: "paste", text: sanitizeForBracketedPaste(promptText) });
      }

      if (signal?.aborted) onAbort();
      const outcome = await turn.promise;
      this.drainRolloutFile();
      signal?.throwIfAborted();

      if (outcome.status === "pty_unavailable" && this.allowExecFallback()) {
        this.activeTurn = null;
        if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        await this.resetProcess();
        this.useExecFallback = true;
        this.launchedModelId = model.id;
        this.launchedEffort = reasoningEffort;
        await this.executeExecFallbackTurn(model, reasoningEffort, promptText, partial, stream, signal, mcpEndpoint);
        return;
      }

      if (outcome.status === "budget_reached") {
        partial.usage = usageFromTokenDelta(turn.latestTokens, turn.meteredTokens, model.cost);
        partial.timestamp = Date.now();
        const reply = redact(turn.reply);
        stream.push({ type: "start", partial });
        partial.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        partial.content[0] = { type: "text", text: reply };
        stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
        stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
        if (reply && !turn.pendingReply) await this.binding.onPublishedReply?.(partial);
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      if (outcome.status !== "completed") {
        throw new Error(outcome.errorMessage ?? "Codex CLI TUI turn failed.");
      }
      if (this.binding.reviewer && (turn.malformedEvent || turn.failedTool || !turn.terminalReply || !turn.reply.trim())) {
        throw new Error("Codex CLI review failed: invalid rollout stream, failed tool or missing final reply.");
      }

      // Report only any unmetered remainder (normally zero when onStepMetered ran live).
      partial.usage = this.binding.onStepMetered
        ? usageFromTokenDelta(turn.latestTokens, turn.meteredTokens, model.cost)
        : usageFromTokenDelta(turn.latestTokens, turn.baselineTokens, model.cost);
      partial.timestamp = Date.now();
      const reply = redact(turn.reply);
      stream.push({ type: "start", partial });
      partial.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      partial.content[0] = { type: "text", text: reply };
      stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
      stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
      if (reply && !turn.pendingReply) await this.binding.onPublishedReply?.(partial);
      stream.push({ type: "done", reason: "stop", message: partial });
      stream.end(partial);
    } catch (error) {
      const reason = signal?.aborted ? "aborted" : "error";
      partial.timestamp = Date.now();
      partial.stopReason = reason;
      partial.errorMessage = reason === "aborted"
        ? "Request was aborted"
        : redact(error instanceof Error ? error.message : "Codex CLI TUI failed.");
      stream.push({ type: "error", reason, error: partial });
      stream.end(partial);
    } finally {
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }
}
