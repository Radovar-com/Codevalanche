using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class CodevalancheCodexJobLauncher
{
    private const int ExitUsage = 64;
    private const int ExitJob = 65;
    private const int ExitHandles = 66;
    private const int ExitCreate = 67;
    private const int ExitMembership = 68;
    private const int ExitResume = 69;
    private const int ExitWait = 70;
    private const int ExitInternal = 71;

    private const uint DUPLICATE_SAME_ACCESS = 0x00000002;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectExtendedLimitInformationClass = 9;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint STD_INPUT_HANDLE = unchecked((uint)-10);
    private const uint STD_OUTPUT_HANDLE = unchecked((uint)-11);
    private const uint STD_ERROR_HANDLE = unchecked((uint)-12);
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint WAIT_FAILED = 0xFFFFFFFF;
    private const uint INFINITE = 0xFFFFFFFF;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);
    private static readonly IntPtr ProcThreadAttributeJobList = new IntPtr(0x0002000D);
    private static readonly IntPtr ProcThreadAttributeHandleList = new IntPtr(0x00020002);

    private sealed class LauncherFailure : Exception
    {
        internal readonly int ExitCode;
        internal readonly string StableName;

        internal LauncherFailure(int exitCode, string stableName)
        {
            ExitCode = exitCode;
            StableName = stableName;
        }
    }

    private sealed class Options
    {
        internal string WorkingDirectory;
        internal string TargetExecutable;
        internal string[] TargetArguments;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        internal ulong ReadOperationCount;
        internal ulong WriteOperationCount;
        internal ulong OtherOperationCount;
        internal ulong ReadTransferCount;
        internal ulong WriteTransferCount;
        internal ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectBasicLimitInformation
    {
        internal long PerProcessUserTimeLimit;
        internal long PerJobUserTimeLimit;
        internal uint LimitFlags;
        internal UIntPtr MinimumWorkingSetSize;
        internal UIntPtr MaximumWorkingSetSize;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass;
        internal uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectExtendedLimitInformation
    {
        internal JobObjectBasicLimitInformation BasicLimitInformation;
        internal IoCounters IoInfo;
        internal UIntPtr ProcessMemoryLimit;
        internal UIntPtr JobMemoryLimit;
        internal UIntPtr PeakProcessMemoryUsed;
        internal UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        internal int cb;
        internal string lpReserved;
        internal string lpDesktop;
        internal string lpTitle;
        internal int dwX;
        internal int dwY;
        internal int dwXSize;
        internal int dwYSize;
        internal int dwXCountChars;
        internal int dwYCountChars;
        internal int dwFillAttribute;
        internal uint dwFlags;
        internal short wShowWindow;
        internal short cbReserved2;
        internal IntPtr lpReserved2;
        internal IntPtr hStdInput;
        internal IntPtr hStdOutput;
        internal IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfoEx
    {
        internal StartupInfo StartupInfo;
        internal IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal IntPtr hProcess;
        internal IntPtr hThread;
        internal uint dwProcessId;
        internal uint dwThreadId;
    }

    private static int Main(string[] args)
    {
        try
        {
            return Run(ParseOptions(args));
        }
        catch (LauncherFailure failure)
        {
            Console.Error.WriteLine("[codevalanche-codex-job-launcher] " + failure.StableName);
            return failure.ExitCode;
        }
        catch
        {
            Console.Error.WriteLine("[codevalanche-codex-job-launcher] internal_failure");
            return ExitInternal;
        }
    }

    private static int Run(Options options)
    {
        IntPtr jobHandle = IntPtr.Zero;
        IntPtr attributeList = IntPtr.Zero;
        IntPtr jobListValue = IntPtr.Zero;
        IntPtr handleListValue = IntPtr.Zero;
        IntPtr originalInputHandle = IntPtr.Zero;
        IntPtr originalOutputHandle = IntPtr.Zero;
        IntPtr originalErrorHandle = IntPtr.Zero;
        IntPtr inputHandle = IntPtr.Zero;
        IntPtr outputHandle = IntPtr.Zero;
        IntPtr errorHandle = IntPtr.Zero;
        ProcessInformation target = new ProcessInformation();
        try
        {
            jobHandle = CreateJobObjectW(IntPtr.Zero, null);
            if (!IsValidHandle(jobHandle)) Fail(ExitJob, "job_create_failed");
            ConfigureKillOnClose(jobHandle);

            originalInputHandle = GetStdHandle(STD_INPUT_HANDLE);
            originalOutputHandle = GetStdHandle(STD_OUTPUT_HANDLE);
            originalErrorHandle = GetStdHandle(STD_ERROR_HANDLE);
            inputHandle = DuplicateInheritedHandle(originalInputHandle);
            outputHandle = DuplicateInheritedHandle(originalOutputHandle);
            errorHandle = DuplicateInheritedHandle(originalErrorHandle);

            attributeList = CreateAttributeList(2);
            jobListValue = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobListValue, jobHandle);
            if (!UpdateProcThreadAttribute(
                attributeList,
                0,
                ProcThreadAttributeJobList,
                jobListValue,
                new IntPtr(IntPtr.Size),
                IntPtr.Zero,
                IntPtr.Zero))
            {
                Fail(ExitJob, "job_attribute_failed");
            }

            handleListValue = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handleListValue, 0, inputHandle);
            Marshal.WriteIntPtr(handleListValue, IntPtr.Size, outputHandle);
            Marshal.WriteIntPtr(handleListValue, IntPtr.Size * 2, errorHandle);
            if (!UpdateProcThreadAttribute(
                attributeList,
                0,
                ProcThreadAttributeHandleList,
                handleListValue,
                new IntPtr(IntPtr.Size * 3),
                IntPtr.Zero,
                IntPtr.Zero))
            {
                Fail(ExitHandles, "handle_attribute_failed");
            }

            StartupInfoEx startup = new StartupInfoEx();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = inputHandle;
            startup.StartupInfo.hStdOutput = outputHandle;
            startup.StartupInfo.hStdError = errorHandle;
            startup.lpAttributeList = attributeList;
            StringBuilder commandLine = new StringBuilder(BuildCommandLine(
                options.TargetExecutable,
                options.TargetArguments));
            uint creationFlags = CREATE_SUSPENDED
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT
                | CREATE_NO_WINDOW;
            if (!CreateProcessW(
                options.TargetExecutable,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                creationFlags,
                IntPtr.Zero,
                options.WorkingDirectory,
                ref startup,
                out target))
            {
                Fail(ExitCreate, "target_create_failed");
            }
            CloseRequiredHandle(ref inputHandle);
            CloseRequiredHandle(ref outputHandle);
            CloseRequiredHandle(ref errorHandle);

            bool processInJob;
            if (!IsProcessInJob(target.hProcess, jobHandle, out processInJob) || !processInJob)
            {
                Fail(ExitMembership, "target_membership_failed");
            }
            uint suspendCount = ResumeThread(target.hThread);
            if (suspendCount != 1) Fail(ExitResume, "target_resume_failed");
            CloseHandleValue(ref target.hThread);
            ReleaseOriginalStandardHandles(
                ref originalInputHandle,
                ref originalOutputHandle,
                ref originalErrorHandle);

            uint wait = WaitForSingleObject(target.hProcess, INFINITE);
            if (wait != WAIT_OBJECT_0)
            {
                if (wait == WAIT_FAILED) Fail(ExitWait, "target_wait_failed");
                Fail(ExitWait, "target_wait_unexpected");
            }
            uint targetExitCode;
            if (!GetExitCodeProcess(target.hProcess, out targetExitCode))
            {
                Fail(ExitWait, "target_exit_code_failed");
            }
            return unchecked((int)targetExitCode);
        }
        finally
        {
            CloseHandleValue(ref target.hThread);
            CloseHandleValue(ref target.hProcess);
            if (attributeList != IntPtr.Zero)
            {
                DeleteProcThreadAttributeList(attributeList);
                attributeList = IntPtr.Zero;
            }
            if (jobListValue != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(jobListValue);
                jobListValue = IntPtr.Zero;
            }
            if (handleListValue != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(handleListValue);
                handleListValue = IntPtr.Zero;
            }
            CloseHandleValue(ref inputHandle);
            CloseHandleValue(ref outputHandle);
            CloseHandleValue(ref errorHandle);
            CloseHandleValue(ref jobHandle);
        }
    }

    private static Options ParseOptions(string[] args)
    {
        if (args == null || args.Length < 4 || args[0] != "--cwd" || args[2] != "--")
        {
            Fail(ExitUsage, "invalid_arguments");
        }
        string workingDirectory = Path.GetFullPath(args[1]);
        string targetExecutable = Path.GetFullPath(args[3]);
        if (!Path.IsPathRooted(args[1]) || !Directory.Exists(workingDirectory))
        {
            Fail(ExitUsage, "invalid_working_directory");
        }
        if (!Path.IsPathRooted(args[3]) || !File.Exists(targetExecutable))
        {
            Fail(ExitUsage, "invalid_target");
        }
        string[] targetArguments = new string[args.Length - 4];
        Array.Copy(args, 4, targetArguments, 0, targetArguments.Length);
        return new Options
        {
            WorkingDirectory = workingDirectory,
            TargetExecutable = targetExecutable,
            TargetArguments = targetArguments
        };
    }

    private static void ConfigureKillOnClose(IntPtr jobHandle)
    {
        JobObjectExtendedLimitInformation limits = new JobObjectExtendedLimitInformation();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int size = Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(limits, buffer, false);
            if (!SetInformationJobObject(
                jobHandle,
                JobObjectExtendedLimitInformationClass,
                buffer,
                (uint)size))
            {
                Fail(ExitJob, "job_configure_failed");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static IntPtr DuplicateInheritedHandle(IntPtr source)
    {
        if (!IsValidHandle(source)) Fail(ExitHandles, "standard_handle_missing");
        IntPtr duplicate;
        IntPtr current = GetCurrentProcess();
        if (!DuplicateHandle(
            current,
            source,
            current,
            out duplicate,
            0,
            true,
            DUPLICATE_SAME_ACCESS))
        {
            Fail(ExitHandles, "standard_handle_duplicate_failed");
        }
        return duplicate;
    }

    private static IntPtr CreateAttributeList(int count)
    {
        IntPtr size = IntPtr.Zero;
        bool probe = InitializeProcThreadAttributeList(IntPtr.Zero, count, 0, ref size);
        if (probe || Marshal.GetLastWin32Error() != ERROR_INSUFFICIENT_BUFFER || size == IntPtr.Zero)
        {
            Fail(ExitCreate, "attribute_list_probe_failed");
        }
        IntPtr list = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(list, count, 0, ref size))
        {
            Marshal.FreeHGlobal(list);
            Fail(ExitCreate, "attribute_list_create_failed");
        }
        return list;
    }

    private static string BuildCommandLine(string executable, string[] arguments)
    {
        List<string> values = new List<string>();
        values.Add(executable);
        values.AddRange(arguments);
        StringBuilder result = new StringBuilder();
        for (int index = 0; index < values.Count; index += 1)
        {
            if (index > 0) result.Append(' ');
            result.Append(QuoteWindowsArgument(values[index]));
        }
        return result.ToString();
    }

    private static string QuoteWindowsArgument(string value)
    {
        if (value.Length > 0 && value.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
        {
            return value;
        }
        StringBuilder result = new StringBuilder();
        result.Append('"');
        int backslashes = 0;
        foreach (char character in value)
        {
            if (character == '\\')
            {
                backslashes += 1;
                continue;
            }
            if (character == '"')
            {
                result.Append('\\', backslashes * 2 + 1);
                result.Append('"');
                backslashes = 0;
                continue;
            }
            result.Append('\\', backslashes);
            backslashes = 0;
            result.Append(character);
        }
        result.Append('\\', backslashes * 2);
        result.Append('"');
        return result.ToString();
    }

    private static bool IsValidHandle(IntPtr handle)
    {
        return handle != IntPtr.Zero && handle != InvalidHandle;
    }

    private static void CloseHandleValue(ref IntPtr handle)
    {
        if (!IsValidHandle(handle))
        {
            handle = IntPtr.Zero;
            return;
        }
        CloseHandle(handle);
        handle = IntPtr.Zero;
    }

    private static void CloseRequiredHandle(ref IntPtr handle)
    {
        if (!IsValidHandle(handle) || !CloseHandle(handle))
        {
            handle = IntPtr.Zero;
            Fail(ExitHandles, "standard_handle_release_failed");
        }
        handle = IntPtr.Zero;
    }

    private static void ReleaseOriginalStandardHandles(
        ref IntPtr input,
        ref IntPtr output,
        ref IntPtr error)
    {
        SetStdHandle(STD_INPUT_HANDLE, IntPtr.Zero);
        SetStdHandle(STD_OUTPUT_HANDLE, IntPtr.Zero);
        SetStdHandle(STD_ERROR_HANDLE, IntPtr.Zero);
        HashSet<IntPtr> handles = new HashSet<IntPtr>();
        handles.Add(input);
        handles.Add(output);
        handles.Add(error);
        foreach (IntPtr handle in handles)
        {
            if (IsValidHandle(handle) && !CloseHandle(handle))
            {
                input = IntPtr.Zero;
                output = IntPtr.Zero;
                error = IntPtr.Zero;
                Fail(ExitHandles, "standard_handle_release_failed");
            }
        }
        input = IntPtr.Zero;
        output = IntPtr.Zero;
        error = IntPtr.Zero;
    }

    private static void Fail(int exitCode, string stableName)
    {
        throw new LauncherFailure(exitCode, stableName);
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr jobAttributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr job,
        int informationClass,
        IntPtr information,
        uint informationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr attributeList,
        int attributeCount,
        int flags,
        ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr attributeList,
        uint flags,
        IntPtr attribute,
        IntPtr value,
        IntPtr size,
        IntPtr previousValue,
        IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string applicationName,
        StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        [In] ref StartupInfoEx startupInfo,
        out ProcessInformation processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(uint standardHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetStdHandle(uint standardHandle, IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(
        IntPtr sourceProcess,
        IntPtr sourceHandle,
        IntPtr targetProcess,
        out IntPtr targetHandle,
        uint desiredAccess,
        bool inheritHandle,
        uint options);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
