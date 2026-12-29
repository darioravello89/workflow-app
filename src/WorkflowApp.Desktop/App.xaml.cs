using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;
using Microsoft.Win32.SafeHandles;
using WorkflowApp.Core;
using WinForms = System.Windows.Forms;
using WpfApplication = System.Windows.Application;

namespace WorkflowApp.Desktop;

public partial class App : WpfApplication
{
    private const byte OpenWindowCommand = 1;
    private const byte QuitCommand = 2;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private Mutex? _instance;
    private bool _ownsInstance;
    private bool _exiting;
    private HttpClient? _http;
    private HttpClient? _statusHttp;
    private HttpClient? _approvalHttp;
    private WorkflowStatusPublisher? _statusPublisher;
    private MainWindow? _window;
    private WinForms.NotifyIcon? _notificationIcon;
    private WinForms.ContextMenuStrip? _notificationMenu;
    private System.Drawing.Icon? _appIcon;
    private System.Drawing.Icon? _pendingApprovalIcon;
    private CancellationTokenSource? _activationStop;
    private Task? _activationListener;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        var startInTray = e.Args.Contains("--tray", StringComparer.OrdinalIgnoreCase);
        var requestExit = e.Args.Contains("--quit", StringComparer.OrdinalIgnoreCase);
        var activationPipe = GetActivationPipeName();
        _instance = new Mutex(false, @"Local\WorkflowApp.ReadOnlyPilot");
        if (!TryAcquireInstance())
        {
            if (requestExit)
            {
                Shutdown(TrySendActivation(activationPipe, QuitCommand) || TryAcquireInstance() ? 0 : 1);
                return;
            }
            if (startInTray || TrySendActivation(activationPipe, OpenWindowCommand))
            {
                Shutdown();
                return;
            }
            if (!TryAcquireInstance())
            {
                MessageBox.Show("Workflow App sigue activo. No se pudo abrir su ventana en esta sesión.", "Workflow App");
                Shutdown(1);
                return;
            }
        }

        if (requestExit)
        {
            Shutdown();
            return;
        }

        var local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "WorkflowApp");
        var configOverride = Environment.GetEnvironmentVariable("WORKFLOWAPP_CONFIG");
        var configPath = string.IsNullOrWhiteSpace(configOverride) ? Path.Combine(local, "pilot.local.json") : configOverride;
        var (options, warning) = ReadOptions(configPath);
        var credentials = WindowsCredential.Read();
        options = options with { HasCredentials = warning is null && credentials is not null };
        if (warning is null && credentials is null)
            warning = "Falta la credencial de solo lectura WorkflowApp/Trello en Windows.";

        ITrelloSource? trello = null;
        if (options.HasCredentials && credentials is not null)
        {
            _http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
            {
                Timeout = TimeSpan.FromSeconds(20)
            };
            trello = new TrelloClient(_http, options.BoardId, options.LaneId, credentials.ApiKey, credentials.Token);
        }

        string? publisherWarning = null;
        if (options.PublishStatus && trello is not null)
        {
            var serviceSecret = WindowsCredential.ReadStatusSecret();
            if (serviceSecret is null)
            {
                publisherWarning = "Falta configurar la credencial de Windows para la publicación de estado.";
            }
            else
            {
                _statusHttp = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false });
                _statusPublisher = new WorkflowStatusPublisher(_statusHttp, serviceSecret);
            }
        }

        var cache = new ObservationCache(Path.Combine(local, "observations.json"), options);
        var progressReader = new LiveExecutorReader(Path.Combine(local, "live", "status.json"),
            new CoordinatorReader(options.CoordinatorRoot));
        var service = new ObservationService(trello, progressReader, options, cache, warning);
        _approvalHttp = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false })
        {
            Timeout = TimeSpan.FromSeconds(20),
            MaxResponseContentBufferSize = 3 * 1024 * 1024
        };
        _window = new MainWindow(service, options,
            new WorkflowApprovalClient(_approvalHttp, new WindowsCredential.ApprovalSessionStore()),
            new WorkflowShutdownClient(local), _statusPublisher, publisherWarning);
        MainWindow = _window;
        _window.Closing += Window_Closing;
        SessionEnding += (_, _) => _exiting = true;
        CreateTray(options.HasCredentials);
        _window.ApprovalBadgeChanged += UpdateTrayApprovalBadge;
        _activationStop = new CancellationTokenSource();
        _activationListener = ListenForActivationAsync(activationPipe, _activationStop.Token);
        if (!startInTray)
        {
            OpenWindow();
        }
        _ = _window.StartMonitoringAsync();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        _exiting = true;
        _activationStop?.Cancel();
        _activationListener?.GetAwaiter().GetResult();
        _activationStop?.Dispose();
        if (_window is not null) _window.ApprovalBadgeChanged -= UpdateTrayApprovalBadge;
        if (_notificationIcon is not null)
        {
            _notificationIcon.Visible = false;
            _notificationIcon.Dispose();
        }
        _notificationMenu?.Dispose();
        _pendingApprovalIcon?.Dispose();
        _appIcon?.Dispose();
        if (_statusPublisher is not null) _statusPublisher.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _statusHttp?.Dispose();
        _approvalHttp?.Dispose();
        _http?.Dispose();
        if (_ownsInstance) _instance?.ReleaseMutex();
        _instance?.Dispose();
        base.OnExit(e);
    }

    private bool TryAcquireInstance()
    {
        try { _ownsInstance = _instance!.WaitOne(0); }
        catch (AbandonedMutexException) { _ownsInstance = true; }
        return _ownsInstance;
    }

    private void CreateTray(bool canRefresh)
    {
        _appIcon = LoadTrayIcon("WorkflowApp.ico");
        _pendingApprovalIcon = LoadTrayIcon("WorkflowApp.Pending.ico");

        _notificationMenu = new WinForms.ContextMenuStrip { ShowImageMargin = false };
        _notificationMenu.Items.Add("Abrir Workflow App", null, (_, _) => OpenWindow());
        var refresh = _notificationMenu.Items.Add("Actualizar", null, async (_, _) => await _window!.RefreshAsync());
        refresh.Enabled = canRefresh;
        _notificationMenu.Items.Add(new WinForms.ToolStripSeparator());
        _notificationMenu.Items.Add("Salir", null, (_, _) => ExitFromTray());

        _notificationIcon = new WinForms.NotifyIcon
        {
            Text = _statusPublisher is null ? "Workflow App · Solo lectura" : "Workflow App · Publica estado",
            Icon = _appIcon,
            ContextMenuStrip = _notificationMenu,
            Visible = true
        };
        _notificationIcon.MouseDoubleClick += (_, args) =>
        {
            if (args.Button == WinForms.MouseButtons.Left) OpenWindow();
        };
    }

    private static System.Drawing.Icon LoadTrayIcon(string fileName)
    {
        var uri = new Uri($"pack://application:,,,/WorkflowApp;component/Assets/{fileName}", UriKind.Absolute);
        using var stream = GetResourceStream(uri).Stream;
        using var icon = new System.Drawing.Icon(stream);
        return (System.Drawing.Icon)icon.Clone();
    }

    private void UpdateTrayApprovalBadge(int? pending, string label)
    {
        if (_exiting || _notificationIcon is not { } tray) return;
        var image = pending > 0 ? _pendingApprovalIcon : _appIcon;
        if (!ReferenceEquals(tray.Icon, image)) tray.Icon = image;

        var status = label == "Ingresá" ? "Iniciá sesión en XPortal" : $"Aprobaciones: {label}";
        var tooltip = $"Workflow App · {status}";
        if (tray.Text != tooltip) tray.Text = tooltip;
    }

    private void Window_Closing(object? sender, CancelEventArgs e)
    {
        if (_exiting) return;
        e.Cancel = true;
        _window?.Hide();
    }

    private void OpenWindow()
    {
        if (_exiting || _window is null) return;
        if (!_window.IsVisible) _window.Show();
        if (_window.WindowState == WindowState.Minimized) _window.WindowState = WindowState.Normal;
        _window.Activate();
    }

    private void ExitFromTray()
    {
        if (_exiting) return;
        _exiting = true;
        Shutdown();
    }

    private static string GetActivationPipeName()
    {
        using var identity = WindowsIdentity.GetCurrent();
        using var process = Process.GetCurrentProcess();
        return $"WorkflowApp.Pilot.{process.SessionId}.{identity.User?.Value}";
    }

    private static bool TrySendActivation(string pipeName, byte command)
    {
        try
        {
            using var client = new NamedPipeClientStream(".", pipeName, PipeDirection.Out, PipeOptions.CurrentUserOnly);
            client.Connect(3000);
            if (command == OpenWindowCommand && GetNamedPipeServerProcessId(client.SafePipeHandle, out var processId))
                _ = AllowSetForegroundWindow(processId);
            client.WriteByte(command);
            client.Flush();
            return true;
        }
        catch (Exception error) when (error is IOException or TimeoutException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    private async Task ListenForActivationAsync(string pipeName, CancellationToken stop)
    {
        var command = new byte[1];
        try
        {
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    using var pipe = new NamedPipeServerStream(pipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte,
                        PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                    await pipe.WaitForConnectionAsync(stop).ConfigureAwait(false);
                    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    timeout.CancelAfter(TimeSpan.FromSeconds(2));
                    if (await pipe.ReadAsync(command, timeout.Token).ConfigureAwait(false) != 1) continue;

                    Action? handle = command[0] switch
                    {
                        OpenWindowCommand => OpenWindow,
                        QuitCommand => ExitFromTray,
                        _ => null
                    };
                    if (handle is not null) _ = Dispatcher.InvokeAsync(handle, DispatcherPriority.Normal, stop);
                }
                catch (OperationCanceledException) when (!stop.IsCancellationRequested)
                {
                    // Another launch can connect after an incomplete message times out.
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    await Task.Delay(250, stop).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AllowSetForegroundWindow(uint processId);

    private static (PilotOptions Options, string? Warning) ReadOptions(string path)
    {
        try
        {
            if (!File.Exists(path))
                return (new PilotOptions(), "Falta configurar pilot.local.json. Consultá la guía del piloto.");
            using var file = File.OpenRead(path);
            var options = JsonSerializer.Deserialize<PilotOptions>(file, JsonOptions);
            if (options is null || !IsTrelloId(options.BoardId) || !IsTrelloId(options.LaneId) ||
                options.QaLaneIds is null || options.QaLaneIds.Length == 0 ||
                options.QaLaneIds.Any(id => !IsTrelloId(id) || id == options.LaneId) ||
                options.PollSeconds is < 30 or > 600 ||
                (options.CoordinatorRoot is not null && !Path.IsPathFullyQualified(options.CoordinatorRoot)))
                return (new PilotOptions(), "La configuración del tablero, las listas o la carpeta de recibos es inválida.");

            return (options, null);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or ArgumentException)
        {
            return (new PilotOptions(), "No se pudo leer la configuración local del piloto.");
        }
    }

    private static bool IsTrelloId(string? id) => id is { Length: 24 } && id.All(Uri.IsHexDigit);
}
