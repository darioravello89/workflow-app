using System.Diagnostics;
using System.Text.Json;

namespace WorkflowApp.Core;

public enum WorkflowShutdownState { Unavailable, Disarmed, Armed }

public sealed class WorkflowShutdownClient(string workflowDirectory)
{
    private readonly string _node = Path.GetFullPath(Path.Combine(workflowDirectory, "..", "Programs", "WorkflowApp", "Runner", "node.exe"));
    private readonly string _watcher = Path.Combine(workflowDirectory, "one-shot-shutdown", "Watch-LiveForcedShutdown.mjs");

    public Task<WorkflowShutdownState> ReadAsync(CancellationToken cancellationToken) =>
        RunAsync("--status", cancellationToken);

    public Task<WorkflowShutdownState> SetArmedAsync(bool armed, CancellationToken cancellationToken) =>
        RunAsync(armed ? "--arm" : "--disarm", cancellationToken);

    private async Task<WorkflowShutdownState> RunAsync(string command, CancellationToken cancellationToken)
    {
        if (!File.Exists(_node) || !File.Exists(_watcher)) return WorkflowShutdownState.Unavailable;

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(45));
        var start = new ProcessStartInfo(_node)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
        };
        start.ArgumentList.Add("--no-warnings");
        start.ArgumentList.Add(_watcher);
        start.ArgumentList.Add(command);

        using var process = Process.Start(start) ?? throw new IOException("No se pudo iniciar el supervisor de apagado.");
        var output = process.StandardOutput.ReadToEndAsync(deadline.Token);
        var error = process.StandardError.ReadToEndAsync(deadline.Token);
        await Task.WhenAll(process.WaitForExitAsync(deadline.Token), output, error);
        if (process.ExitCode != 0) throw new IOException("El supervisor no confirmó el estado de apagado.");

        using var result = JsonDocument.Parse(await output);
        var root = result.RootElement;
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("state", out var state) || state.ValueKind != JsonValueKind.String)
            throw new IOException("El supervisor no devolvió el estado de apagado.");
        return state.GetString() switch
        {
            "armed" => WorkflowShutdownState.Armed,
            "not-armed" or "consumed" => WorkflowShutdownState.Disarmed,
            _ => throw new IOException("El supervisor devolvió un estado de apagado desconocido."),
        };
    }
}
