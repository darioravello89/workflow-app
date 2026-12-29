using System.Diagnostics;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Threading;
using WorkflowApp.Core;

namespace WorkflowApp.Desktop;

public partial class MainWindow : Window
{
    private static readonly CultureInfo DisplayCulture = CultureInfo.GetCultureInfo("es-AR");
    private static readonly Regex CardReference = new(
        @"\A(?:[A-Za-z0-9]{8}|[A-Fa-f0-9]{24})\z", RegexOptions.CultureInvariant);
    private static readonly Regex ActionId = new(@"\A[A-Fa-f0-9]{24}\z", RegexOptions.CultureInvariant);

    private readonly ObservationService _observer;
    private readonly PilotOptions _options;
    private readonly WorkflowApprovalClient _approvals;
    private readonly WorkflowShutdownClient _shutdown;
    private readonly WorkflowStatusPublisher? _statusPublisher;
    private readonly string? _publisherSetupWarning;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly DispatcherTimer _pollTimer;
    private bool _ready;
    private bool _closed;
    private bool _busy;
    private bool _updatingSelection;
    private bool _refreshFailed;
    private bool _approvalWindowOpen;
    private bool _readingApprovalBadge;
    private bool _checkingShutdown;
    private WorkflowShutdownState _shutdownState;
    private Task? _approvalRead;
    private CardObservation? _replayedCard;
    private CardObservation? _displayedCard;
    private Uri? _detailsLink;

    internal event Action<int?, string>? ApprovalBadgeChanged;

    public MainWindow(ObservationService observer, PilotOptions options, WorkflowApprovalClient approvals,
        WorkflowShutdownClient shutdown, WorkflowStatusPublisher? statusPublisher = null, string? publisherSetupWarning = null)
    {
        _observer = observer;
        _options = options;
        _approvals = approvals;
        _shutdown = shutdown;
        _statusPublisher = statusPublisher;
        _publisherSetupWarning = publisherSetupWarning;
        _pollTimer = new DispatcherTimer(DispatcherPriority.Background)
        {
            Interval = TimeSpan.FromSeconds(Math.Max(15, options.PollSeconds))
        };
        _pollTimer.Tick += PollTimer_Tick;

        InitializeComponent();
        if (_statusPublisher is not null) ModeLabel.Text = "Publicación de estado";
        Width = Math.Min(Width, Math.Max(MinWidth, SystemParameters.WorkArea.Width));
        Height = Math.Min(Height, Math.Max(MinHeight, SystemParameters.WorkArea.Height));
        _ready = true;
        UpdateControls();
        Render(_observer.Current);
    }

    internal Task StartMonitoringAsync()
    {
        _pollTimer.Start();
        return RefreshAsync();
    }

    private void Window_Closed(object? sender, EventArgs e)
    {
        _closed = true;
        _pollTimer.Stop();
        _pollTimer.Tick -= PollTimer_Tick;
        _lifetime.Cancel();
        DisposeLifetimeIfIdle();
    }

    private async void PollTimer_Tick(object? sender, EventArgs e) => await RefreshAsync();

    private async void RefreshButton_Click(object sender, RoutedEventArgs e) => await RefreshAsync();

    private async void ApprovalsButton_Click(object sender, RoutedEventArgs e) =>
        await ShowApprovalWindowAsync(() => new WorkflowApprovalsWindow(_approvals), refreshBadge: true);

    private async void CardPrototypes_Click(object sender, RoutedEventArgs e)
    {
        if (_displayedCard is { Kind: EntryKind.FirstIteration } card)
            await ShowApprovalWindowAsync(() => new CardPrototypesWindow(_approvals, card), refreshBadge: false);
    }

    private async Task ShowApprovalWindowAsync(Func<Window> createWindow, bool refreshBadge)
    {
        if (_closed || _approvalWindowOpen) return;
        _approvalWindowOpen = true;
        ApprovalsButton.IsEnabled = false;
        try
        {
            if (_approvalRead is { } reading) await reading;
            if (!_closed)
            {
                var window = createWindow();
                window.Owner = this;
                window.ShowDialog();
            }
        }
        finally
        {
            _approvalWindowOpen = false;
            if (!_closed)
            {
                ApprovalsButton.IsEnabled = true;
                if (refreshBadge) await RefreshApprovalBadgeAsync();
            }
        }
    }

    internal Task RefreshAsync() => Task.WhenAll(RefreshCardsAsync(), RefreshApprovalBadgeAsync(), RefreshShutdownAsync());

    private async void ShutdownCheckBox_Click(object sender, RoutedEventArgs e) =>
        await RefreshShutdownAsync(ShutdownCheckBox.IsChecked == true);

    private async Task RefreshShutdownAsync(bool? arm = null)
    {
        if (_closed || _checkingShutdown) return;
        _checkingShutdown = true;
        ShutdownCheckBox.IsEnabled = false;
        try
        {
            _shutdownState = arm is bool requested
                ? await _shutdown.SetArmedAsync(requested, _lifetime.Token)
                : await _shutdown.ReadAsync(_lifetime.Token);
            if (!_closed) ShutdownWarning.Visibility = Visibility.Collapsed;
        }
        catch (Exception error) when (error is IOException or Win32Exception or JsonException or OperationCanceledException)
        {
            if (_closed) return;
            ShutdownWarning.Text = arm switch
            {
                true => "No se pudo confirmar la programación del apagado.",
                false => "No se pudo confirmar la cancelación del apagado.",
                _ => "No se pudo consultar el estado del apagado.",
            };
            ShutdownWarning.Visibility = Visibility.Visible;
        }
        finally
        {
            _checkingShutdown = false;
            if (!_closed)
            {
                ShutdownCheckBox.IsChecked = _shutdownState == WorkflowShutdownState.Armed;
                ShutdownCheckBox.IsEnabled = _shutdownState != WorkflowShutdownState.Unavailable;
                ShutdownCheckBox.ToolTip = _shutdownState == WorkflowShutdownState.Unavailable
                    ? "El supervisor de apagado local no está disponible."
                    : "Programa un solo apagado cuando la cola y las publicaciones estén cerradas.";
            }
        }
    }

    private Task RefreshApprovalBadgeAsync()
    {
        if (_closed || _approvalWindowOpen) return Task.CompletedTask;
        return _approvalRead is { IsCompleted: false } ? _approvalRead : _approvalRead = ReadApprovalBadgeAsync();
    }

    private async Task ReadApprovalBadgeAsync()
    {
        _readingApprovalBadge = true;
        try
        {
            if (!await _approvals.RestoreAsync(_lifetime.Token))
            {
                if (!_closed) RenderApprovalBadge("Por verificar", "Unavailable",
                    "Entrá a Aprobaciones para vincular tu sesión de XPortal a esta PC.");
                return;
            }
            var pending = await _approvals.PendingCountAsync(_lifetime.Token);
            if (_closed) return;
            var label = pending switch
            {
                0 => "Sin pendientes",
                1 => "1 pendiente",
                >= 100 => "100+ pendientes",
                _ => $"{pending} pendientes",
            };
            RenderApprovalBadge(label, pending > 0 ? "Pending" : null, "Aprobaciones pendientes verificadas en la bandeja de XPortal.", pending);
        }
        catch (Exception error) when (error is WorkflowApprovalException or HttpRequestException or OperationCanceledException)
        {
            if (_closed) return;
            RenderApprovalBadge("Por verificar", "Unavailable", "No se pudo actualizar el estado de la bandeja de XPortal.");
        }
        finally
        {
            _readingApprovalBadge = false;
            DisposeLifetimeIfIdle();
        }
    }

    private void RenderApprovalBadge(string label, string? tone, string help, int? pending = null)
    {
        ApprovalsBadgeText.Text = pending switch
        {
            >= 100 => "100+",
            > 0 => pending.Value.ToString(DisplayCulture),
            _ => label,
        };
        ApprovalsBadge.Tag = tone;
        var description = $"{label}. {help}";
        ApprovalsButton.ToolTip = description;
        AutomationProperties.SetHelpText(ApprovalsButton, description);
        ApprovalBadgeChanged?.Invoke(pending, label);
    }

    private async Task RefreshCardsAsync()
    {
        if (_closed || _busy || !_options.HasCredentials)
        {
            return;
        }

        SetBusy(true);
        SyncStatus.Text = "Consultando Trello…";
        try
        {
            var snapshot = await _observer.RefreshAsync(_lifetime.Token);
            if (!_closed)
            {
                _refreshFailed = false;
                _statusPublisher?.Submit(snapshot);
                Render(snapshot);
            }
        }
        catch (OperationCanceledException) when (_closed)
        {
        }
        catch (Exception)
        {
            if (!_closed)
            {
                _refreshFailed = true;
                Render(_observer.Current);
            }
        }
        finally
        {
            SetBusy(false);
        }
    }

    private void SetBusy(bool busy)
    {
        _busy = busy;
        if (!_closed)
        {
            UpdateControls();
        }
        else if (!busy)
        {
            DisposeLifetimeIfIdle();
        }
    }

    private void DisposeLifetimeIfIdle()
    {
        if (_closed && !_busy && !_readingApprovalBadge) _lifetime.Dispose();
    }

    private void UpdateControls()
    {
        RefreshButton.IsEnabled = !_busy;
        ReplayRun.IsEnabled = _options.HasCredentials && !_busy;
        ReplayToggle.IsEnabled = _options.HasCredentials;
    }

    private void Render(PilotSnapshot snapshot)
    {
        SyncStatus.Text = snapshot.LastVerifiedAt is { } verified
            ? $"Última lectura verificada · {FormatTime(verified)}"
            : "Todavía no hay una lectura verificada";
        if (_statusPublisher?.ConfirmedAt is { } confirmed)
            SyncStatus.Text += $" · Estado móvil confirmado · {FormatTime(confirmed)}";
        var warning = !_options.HasCredentials
            ? snapshot.Warning ?? "Configurá el acceso de lectura a Trello y volvé a abrir Workflow App."
            : _refreshFailed
                ? "No se pudo actualizar. La información es de la última lectura disponible."
                : snapshot.Warning;
        ShowMessage(SyncWarning, warning ?? _publisherSetupWarning ?? _statusPublisher?.Warning);
        RenderRows(snapshot);
    }

    private void RenderRows(PilotSnapshot snapshot)
    {
        var selected = (CardsList.SelectedItem as CardRow)?.Observation;
        var showHistory = HistoryFilter.IsChecked == true;
        var rows = snapshot.Cards
            .Where(card => showHistory ? !card.IsInLane : card.IsInLane)
            .OrderByDescending(card => card.EnteredAt)
            .ThenBy(card => card.Name, StringComparer.CurrentCultureIgnoreCase)
            .Select(card => new CardRow(card, _refreshFailed))
            .ToArray();

        _updatingSelection = true;
        CardsList.ItemsSource = rows;
        CardsList.SelectedItem = _replayedCard is not null
            ? null
            : rows.FirstOrDefault(row => selected is not null && row.Observation.CardId == selected.CardId &&
                                         row.Observation.AdmissionId == selected.AdmissionId) ?? rows.FirstOrDefault();
        _updatingSelection = false;

        CardCount.Text = showHistory
            ? rows.Length == 1 ? "1 ingreso" : $"{rows.Length} ingresos"
            : rows.Length == 1 ? "1 tarjeta" : $"{rows.Length} tarjetas";
        ListEmpty.Visibility = rows.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        ListEmpty.Text = showHistory
            ? "Aún no hay ingresos anteriores en el historial local."
            : snapshot.LastVerifiedAt is null ? "Esperando la primera lectura de la columna." : "No hay tarjetas en la columna observada.";

        RenderDetail(_replayedCard ?? (CardsList.SelectedItem as CardRow)?.Observation, showHistory);
    }

    private void RenderDetail(CardObservation? card, bool showHistory = false)
    {
        if (card?.CardId != _displayedCard?.CardId || card?.AdmissionId != _displayedCard?.AdmissionId)
        {
            WorkDetails.IsExpanded = false;
            NextDetails.IsExpanded = false;
            ActivityDetails.IsExpanded = false;
        }
        _displayedCard = card;
        DetailEmpty.Visibility = card is null ? Visibility.Visible : Visibility.Collapsed;
        DetailScroller.Visibility = card is null ? Visibility.Collapsed : Visibility.Visible;

        if (card is null)
        {
            _detailsLink = null;
            DetailEmptyHeading.Text = showHistory ? "Historial local"
                : _observer.Current.LastVerifiedAt is null ? "Esperando la primera lectura" : "Sin tarjetas en columna";
            DetailEmptyText.Text = showHistory
                ? "Acá aparecen los ingresos observados que ya terminaron en esta columna."
                : "Acá vas a ver la etapa y la evidencia de cada tarjeta que se detecte.";
            return;
        }

        var replay = ReferenceEquals(card, _replayedCard);
        DetailTitle.Text = card.Name;
        DetailKind.Text = $"{KindLabel(card.Kind)}{(replay ? " · Consulta histórica" : "")}";
        DetailVersion.Text = card.XGestionVersion ?? "";
        DetailVersionBadge.Visibility = card.XGestionVersion is null ? Visibility.Collapsed : Visibility.Visible;
        var details = CardDetails.From(card);
        DetailWorkHeading.Text = details.WorkHeading;
        DetailWorkSummary.Text = details.Work.Summary;
        DetailWorkText.Text = details.Work.FullText ?? "";
        WorkDetails.Header = details.ShowPrototypes ? "Ver alcance del requerimiento" : "Ver puntos de QA";
        WorkDetails.Visibility = details.Work.FullText is null ? Visibility.Collapsed : Visibility.Visible;
        PrototypesSection.Visibility = details.ShowPrototypes ? Visibility.Visible : Visibility.Collapsed;
        DetailNextSummary.Text = details.Next.Summary;
        DetailPending.Text = details.Next.FullText ?? "";
        NextDetails.Visibility = details.Next.FullText is null ? Visibility.Collapsed : Visibility.Visible;
        var admission = card.EnteredAt is { } entered
            ? $"Ingreso registrado el {FormatTime(entered)}"
            : "Fecha de ingreso sin verificar";
        var origin = card.PreExisting && !replay ? " · Ya estaba en la columna en la primera lectura" : "";
        var entryId = string.IsNullOrWhiteSpace(card.AdmissionId) ? "" : $" · ID {card.AdmissionId}";
        DetailAdmission.Text = $"{admission}{origin}{entryId}";

        var shortLink = CardReferenceFrom(card.ShortLink);
        _detailsLink = shortLink is { Length: 8 }
            ? new Uri($"https://trello.com/c/{shortLink}", UriKind.Absolute)
            : null;
        OpenCard.Visibility = _detailsLink is null ? Visibility.Collapsed : Visibility.Visible;
        var refreshFailed = _refreshFailed && !replay;
        var progress = WorkflowProgress.Describe(card, refreshFailed);
        DetailStatus.Text = progress.Label;
        DetailPhaseBadge.Tag = progress.Tone;
        DetailDuration.Text = FormatElapsedTime(card, refreshFailed);
        DetailProgressText.Text = progress.Percent is { } percent ? FormatPercent(percent) : "";
        DetailProgressText.Visibility = progress.Percent.HasValue ? Visibility.Visible : Visibility.Collapsed;
        DetailProgressBar.Value = progress.Percent ?? 0;
        DetailProgressBar.Visibility = progress.Percent.HasValue ? Visibility.Visible : Visibility.Collapsed;
        DetailBlocker.Text = card.Blocker ?? "";
        DetailBlocker.Visibility = string.IsNullOrWhiteSpace(card.Blocker) ? Visibility.Collapsed : Visibility.Visible;
        DetailOwner.Text = card.Owner switch
        {
            "Operador" => "Quién debe actuar · Vos",
            { Length: > 0 } owner => $"Quién debe actuar · {owner}",
            _ => "Responsable por confirmar",
        };
        var readAt = card.VerifiedAt is { } verified
            ? $"Observación verificada el {FormatTime(verified)}"
            : "Observación sin fecha de verificación";
        DetailVerified.Text = card.IsStale || refreshFailed ? $"{readAt} · Puede estar desactualizada" : readAt;

        EvidenceList.ItemsSource = card.Evidence.Select(item => new EvidenceRow(item)).ToArray();
        EvidenceEmpty.Visibility = card.Evidence.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void Filter_Checked(object sender, RoutedEventArgs e)
    {
        if (!_ready)
        {
            return;
        }

        _replayedCard = null;
        RenderRows(_observer.Current);
        DetailScroller.ScrollToTop();
    }

    private void CardsList_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_updatingSelection || CardsList.SelectedItem is not CardRow row)
        {
            return;
        }

        _replayedCard = null;
        RenderDetail(row.Observation);
        DetailScroller.ScrollToTop();
    }

    private void ReplayToggle_Click(object sender, RoutedEventArgs e)
    {
        var show = ReplayPanel.Visibility != Visibility.Visible;
        ReplayPanel.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
        ReplayToggle.Content = show ? "Cerrar consulta histórica" : "Consultar ingreso anterior";
        if (show)
        {
            ReplayCardInput.Focus();
        }
        else
        {
            _replayedCard = null;
            ShowMessage(ReplayFeedback, null);
            RenderRows(_observer.Current);
            DetailScroller.ScrollToTop();
        }
    }

    private async void ReplayRun_Click(object sender, RoutedEventArgs e) => await ReplayAsync();

    private async void ReplayInput_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter)
        {
            e.Handled = true;
            await ReplayAsync();
        }
    }

    private async Task ReplayAsync()
    {
        if (_closed || _busy || !_options.HasCredentials)
        {
            return;
        }

        var cardReference = CardReferenceFrom(ReplayCardInput.Text.Trim());
        if (cardReference is null)
        {
            ShowMessage(ReplayFeedback, "Ingresá un enlace de tarjeta de Trello o su código.");
            ReplayCardInput.Focus();
            return;
        }

        var entryId = ReplayEntryInput.Text.Trim();
        if (!ActionId.IsMatch(entryId))
        {
            ShowMessage(ReplayFeedback, "Ingresá el ID de 24 caracteres hexadecimales de la acción de ingreso.");
            ReplayEntryInput.Focus();
            return;
        }

        SetBusy(true);
        ShowMessage(ReplayFeedback, "Consultando el ingreso en Trello…");
        try
        {
            var card = await _observer.ReplayAsync(cardReference, entryId, _lifetime.Token);
            if (!_closed && ReplayPanel.Visibility == Visibility.Visible)
            {
                _replayedCard = card;
                CardsList.UnselectAll();
                RenderDetail(card);
                DetailScroller.ScrollToTop();
                ShowMessage(ReplayFeedback, null);
            }
        }
        catch (OperationCanceledException) when (_closed)
        {
        }
        catch (TrelloReadException error)
        {
            if (!_closed && ReplayPanel.Visibility == Visibility.Visible)
            {
                ShowMessage(ReplayFeedback, error.Message);
            }
        }
        catch (Exception)
        {
            if (!_closed && ReplayPanel.Visibility == Visibility.Visible)
            {
                ShowMessage(ReplayFeedback, "No se pudo verificar ese ingreso. Revisá la tarjeta, el ID y el acceso a Trello.");
            }
        }
        finally
        {
            SetBusy(false);
        }
    }

    private void OpenCardLink_Click(object sender, RoutedEventArgs e) => OpenTrello(_detailsLink);

    private void Activity_Click(object sender, RoutedEventArgs e)
    {
        ActivityDetails.IsExpanded = !ActivityDetails.IsExpanded;
        if (ActivityDetails.IsExpanded) ActivityDetails.BringIntoView();
    }

    private void EvidenceLink_Click(object sender, RoutedEventArgs e) => OpenTrello((sender as Hyperlink)?.Tag as Uri);

    private void OpenTrello(Uri? uri)
    {
        if (uri is null)
        {
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            ShowMessage(SyncWarning, "Windows no pudo abrir el enlace de Trello.");
        }
    }

    private static string? CardReferenceFrom(string value)
    {
        if (CardReference.IsMatch(value))
        {
            return value;
        }

        var uri = TrelloLinkFrom(value);
        var segments = uri?.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return segments is [ "c", { Length: 8 } shortLink, .. ] && CardReference.IsMatch(shortLink) ? shortLink : null;
    }

    private static Uri? TrelloLinkFrom(string? value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            uri.Scheme != Uri.UriSchemeHttps || !uri.Host.Equals("trello.com", StringComparison.OrdinalIgnoreCase) ||
            !uri.IsDefaultPort || !string.IsNullOrEmpty(uri.UserInfo))
        {
            return null;
        }

        var segments = uri.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return segments is [ "c", { Length: 8 } shortLink, .. ] && CardReference.IsMatch(shortLink)
            ? new UriBuilder(uri) { Query = "" }.Uri
            : null;
    }

    private static void ShowMessage(TextBlock target, string? text)
    {
        target.Text = text ?? "";
        target.Visibility = string.IsNullOrWhiteSpace(text) ? Visibility.Collapsed : Visibility.Visible;
    }

    private static string FormatTime(DateTimeOffset at) => at.ToLocalTime().ToString("dd/MM/yyyy HH:mm", DisplayCulture);

    private static string FormatPercent(int percent) => $"{percent.ToString(DisplayCulture)} %";

    private static string FormatProgress(WorkflowCardProgress progress) => progress.Percent is { } percent
        ? $"{FormatPercent(percent)} · {progress.CompletedSteps} de {progress.TotalSteps} pasos verificados"
        : "Avance por verificar";

    private static string FormatElapsedTime(CardObservation card, bool refreshFailed)
    {
        if (card.IsStale || refreshFailed || card.CoordinatorUncertain)
            return "Duración por verificar";
        if (card.PhaseStartedAt is { } started && ElapsedSince(started) is { } phaseElapsed)
            return $"En esta etapa hace {phaseElapsed}";
        if (card.CycleOpenedAt is { } opened && ElapsedSince(opened) is { } cycleElapsed)
            return $"Tanda abierta hace {cycleElapsed} · Inicio de etapa por confirmar";
        if (card.IsInLane && card.EnteredAt is { } entered && ElapsedSince(entered) is { } admissionElapsed)
            return $"Entró hace {admissionElapsed} · Inicio de etapa por confirmar";
        return "Inicio de etapa por confirmar";
    }

    private static string? ElapsedSince(DateTimeOffset started)
    {
        var elapsed = DateTimeOffset.UtcNow - started;
        if (elapsed < TimeSpan.Zero) return null;
        if (elapsed.TotalMinutes < 1) return "menos de 1 min";
        if (elapsed.TotalHours < 1) return $"{elapsed.Minutes} min";
        if (elapsed.TotalDays < 1) return $"{elapsed.Hours} h {elapsed.Minutes} min";
        return $"{elapsed.Days} d {elapsed.Hours} h";
    }

    private static string KindLabel(EntryKind kind) => kind switch
    {
        EntryKind.FirstIteration => "Primera iteración",
        EntryKind.QaCorrection => "Devolución de QA",
        EntryKind.QaDiagnostic => "Diagnóstico de QA",
        _ => "Revisar historial"
    };

    private sealed class CardRow(CardObservation observation, bool refreshFailed)
    {
        private readonly WorkflowCardProgress _progress = WorkflowProgress.Describe(observation, refreshFailed);

        public CardObservation Observation { get; } = observation;
        public string KindLabel => MainWindow.KindLabel(Observation.Kind);
        public Visibility VersionVisibility => Observation.XGestionVersion is null ? Visibility.Collapsed : Visibility.Visible;
        public string PhaseBadge => _progress.Label;
        public string PhaseTone => _progress.Tone;
        public int ProgressValue => _progress.Percent ?? 0;
        public Visibility ProgressVisibility => _progress.Percent.HasValue ? Visibility.Visible : Visibility.Collapsed;
        public string ProgressText => _progress.Percent is { } percent ? FormatPercent(percent) : "";
        public string AccessibleName => Observation.XGestionVersion is { } version
            ? $"{Observation.Name}. XGestión {version}. {PhaseBadge}. {FormatProgress(_progress)}"
            : $"{Observation.Name}. {PhaseBadge}. {FormatProgress(_progress)}";
        public string? StatusDetail => Observation.IsStale || refreshFailed
            ? "Último estado conocido · puede estar desactualizado"
            : _progress.Tone is "Blocked" or "Paused" or "Waiting" ? Observation.Blocker : null;
        public bool HasStatusDetail => !string.IsNullOrWhiteSpace(StatusDetail);
    }

    private sealed class EvidenceRow(ObservationEvidence evidence)
    {
        public ObservationEvidence Evidence { get; } = evidence;
        public Uri? Link => TrelloLinkFrom(Evidence.Url);
        public Visibility LinkVisibility => Link is null ? Visibility.Collapsed : Visibility.Visible;
        public string Caption => Evidence.At is { } at ? $"{Evidence.Source} · {FormatTime(at)}" : Evidence.Source;
    }
}
