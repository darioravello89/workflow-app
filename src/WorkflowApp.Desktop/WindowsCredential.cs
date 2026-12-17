using System.Runtime.InteropServices;
using WorkflowApp.Core;

namespace WorkflowApp.Desktop;

internal sealed class WindowsCredential(string apiKey, string token)
{
    private const string TrelloTarget = "WorkflowApp/Trello";
    private const string StatusTarget = "WorkflowApp/Status";
    private const string ApprovalTarget = "WorkflowApp/XPortalReviewSession";
    private const int Generic = 1;

    public string ApiKey { get; } = apiKey;
    public string Token { get; } = token;

    public static WindowsCredential? Read()
    {
        var key = Environment.GetEnvironmentVariable("WORKFLOWAPP_TRELLO_KEY");
        var token = Environment.GetEnvironmentVariable("WORKFLOWAPP_TRELLO_TOKEN");
        if (TryCreate(key, token) is { } transient) return transient;

        var stored = ReadGenericCredential(TrelloTarget, includeUserName: true);
        return TryCreate(stored.UserName, stored.Password);
    }

    public static string? ReadStatusSecret()
    {
        var secret = ReadGenericCredential(StatusTarget, includeUserName: false).Password;
        return secret is { Length: > 0 and <= 512 } &&
            secret.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_' or '.' or '~' or '+' or '/' or '=')
            ? secret
            : null;
    }

    public sealed class ApprovalSessionStore : IWorkflowApprovalSessionStore
    {
        public string? Read() => ReadGenericCredential(ApprovalTarget, includeUserName: false).Password;

        public void Save(string refreshToken)
        {
            if (refreshToken.Length is 0 or > 1280) return;
            var target = Marshal.StringToCoTaskMemUni(ApprovalTarget);
            var blob = Marshal.StringToCoTaskMemUni(refreshToken);
            try
            {
                var credential = new NativeCredential
                {
                    Type = Generic, TargetName = target, Blob = blob,
                    BlobSize = refreshToken.Length * sizeof(char), Persist = 2
                };
                _ = CredWrite(ref credential, 0);
            }
            finally
            {
                Marshal.ZeroFreeCoTaskMemUnicode(blob);
                Marshal.FreeCoTaskMem(target);
            }
        }

        public void Clear() => _ = CredDelete(ApprovalTarget, Generic, 0);
    }

    private static (string? UserName, string? Password) ReadGenericCredential(string target, bool includeUserName)
    {
        if (!CredRead(target, Generic, 0, out var pointer)) return default;
        try
        {
            var credential = Marshal.PtrToStructure<NativeCredential>(pointer);
            if (credential.Blob == IntPtr.Zero || credential.BlobSize is 0 or > 2560 || credential.BlobSize % 2 != 0)
                return default;
            return (includeUserName ? Marshal.PtrToStringUni(credential.UserName) : null,
                Marshal.PtrToStringUni(credential.Blob, credential.BlobSize / 2)?.TrimEnd('\0'));
        }
        finally { CredFree(pointer); }
    }

    private static WindowsCredential? TryCreate(string? key, string? token) => IsCredential(key) && IsCredential(token)
        ? new WindowsCredential(key!, token!) : null;

    private static bool IsCredential(string? value) => value is { Length: > 0 and <= 512 } &&
        value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_' or '.' or '=');

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeCredential
    {
        public int Flags;
        public int Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public int BlobSize;
        public IntPtr Blob;
        public int Persist;
        public int AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredRead(string target, int type, int flags, out IntPtr credential);

    [DllImport("Advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredWrite(ref NativeCredential credential, int flags);

    [DllImport("Advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredDelete(string target, int type, int flags);

    [DllImport("Advapi32.dll")]
    private static extern void CredFree(IntPtr credential);
}
