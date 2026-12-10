using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using WorkflowApp.Core;

namespace WorkflowApp.Desktop;

public partial class WorkflowApprovalsWindow : Window
{
    private static readonly CultureInfo DisplayCulture = CultureInfo.GetCultureInfo("es-AR");
    private const string WorkingMessage = "Consultando Backend…";
    private const string WaitToCloseMessage = "Esperá que termine la consulta para cerrar la bandeja.";
    private readonly WorkflowApprovalClient _client;
    private readonly CancellationTokenSource _lifetime = new();
    private bool _closed;
    private bool _busy;
    private bool _history;
    private bool _replacingList;
    private bool _decisionRequiresRefresh;
    private WorkflowApprovalDetail? _question;

    public WorkflowApprovalsWindow(WorkflowApprovalClient client)
    {
        _client = client;
        InitializeComponent();
        Width = Math.Min(Width, Math.Max(MinWidth, SystemParameters.WorkArea.Width));
        Height = Math.Min(Height, Math.Max(MinHeight, SystemParameters.WorkArea.Height));
        UpdateControls();
    }

    private async void Window_Loaded(object sender, RoutedEventArgs e)
    {
        if (_client.IsSignedIn)
            await RefreshAsync();
        else
            UsernameInput.Focus();
    }

    private void Window_Closed(object? sender, EventArgs e)
    {
        _closed = true;
        _lifetime.Cancel();
        if (!_busy) _lifetime.Dispose();
    }

    private void Window_Closing(object? sender, CancelEventArgs e)
    {
        if (!_busy) return;
        e.Cancel = true;
        ShowFeedback(WaitToCloseMessage);
    }

    private async void SignInButton_Click(object sender, RoutedEventArgs e)
    {
        if (_busy || _closed) return;
        var username = UsernameInput.Text.Trim();
        var password = PasswordInput.Password;
        if (username.Length == 0 || password.Length == 0)
        {
            ShowFeedback("Completá el usuario y la contraseña.", warning: true);
            if (username.Length == 0) UsernameInput.Focus();
            else PasswordInput.Focus();
            return;
        }

        PasswordInput.Clear();
        await RunAsync(async token =>
        {
            await _client.SignInAsync(username, password, token);
            await LoadQuestionsAsync(token);
        });
    }

    private async void SignOutButton_Click(object sender, RoutedEventArgs e) =>
        await RunAsync(async token =>
        {
            await _client.SignOutAsync(token);
            if (_closed) return;
            ClearInbox();
            UsernameInput.Clear();
            PasswordInput.Clear();
            ShowFeedback("Sesión cerrada.");
        });

    private async void ReloadButton_Click(object sender, RoutedEventArgs e) => await RefreshAsync();

    private Task RefreshAsync() => RunAsync(token => LoadQuestionsAsync(token, _question?.Id));

    private async void PendingTab_Click(object sender, RoutedEventArgs e) => await SwitchScopeAsync(history: false);

    private async void HistoryTab_Click(object sender, RoutedEventArgs e) => await SwitchScopeAsync(history: true);

    private async Task SwitchScopeAsync(bool history)
    {
        if (_closed || _busy || _history == history) return;
        _history = history;
        await RunAsync(async token =>
        {
            ClearInbox();
            await LoadQuestionsAsync(token);
        });
    }

    private async void QuestionsList_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_replacingList || _busy || _closed || QuestionsList.SelectedItem is not ApprovalRow selected) return;
        await RunAsync(token => LoadDetailAsync(selected.Item.Id, token));
    }

    private async Task LoadQuestionsAsync(CancellationToken token, Guid? preferred = null, bool openFirst = true)
    {
        var items = await _client.ListAsync(_history, token);
        if (_closed) return;
        var rows = items.Select(item => new ApprovalRow(item)).ToArray();
        var selected = rows.FirstOrDefault(row => row.Item.Id == preferred);
        if (selected is null && openFirst) selected = rows.FirstOrDefault();
        SetRows(rows, selected);

        if (selected is null)
        {
            RenderQuestion(null);
            return;
        }

        await LoadDetailAsync(selected.Item.Id, token);
    }

    private async Task LoadDetailAsync(Guid id, CancellationToken token)
    {
        _decisionRequiresRefresh = true;
        if (_question?.Id != id) RenderQuestion(null);
        var question = await _client.DetailAsync(id, token);
        if (_closed) return;
        _decisionRequiresRefresh = false;
        RenderQuestion(question);
    }

    private void SetRows(ApprovalRow[] rows, ApprovalRow? selected)
    {
        _replacingList = true;
        QuestionsList.ItemsSource = rows;
        QuestionsList.SelectedItem = selected;
        _replacingList = false;
        if (!_history) PendingTab.Content = rows.Length >= 100 ? "_Pendientes (100+)" : $"_Pendientes ({rows.Length})";
        EmptyList.Text = rows.Length > 0 ? "" : _history ? "Aún no hay respuestas en el historial." : "No hay consultas pendientes.";
    }

    private void ClearInbox()
    {
        _replacingList = true;
        QuestionsList.ItemsSource = null;
        _replacingList = false;
        EmptyList.Text = "";
        RenderQuestion(null);
    }

    private void RenderQuestion(WorkflowApprovalDetail? question)
    {
        var sameRevision = _question is not null && question is not null && _question.Id == question.Id &&
            _question.Revision == question.Revision && string.Equals(_question.Hash, question.Hash, StringComparison.Ordinal);
        _question = question;
        EmptyDetail.Visibility = question is null ? Visibility.Visible : Visibility.Collapsed;
        DetailView.Visibility = question is null ? Visibility.Collapsed : Visibility.Visible;

        if (!sameRevision)
        {
            CommentInput.Clear();
            PrototypePreview.Source = null;
            PrototypeFrame.Visibility = Visibility.Collapsed;
            DetailView.ScrollToTop();
        }
        if (question is null)
        {
            Prototypes.ItemsSource = null;
            DecisionPanel.Visibility = Visibility.Collapsed;
            return;
        }

        DetailClassification.Text = Classification(question.Kind, question.Revision);
        DetailTitle.Text = question.Title;
        DetailState.Text = question.CurrentRevision != question.Revision
            ? "La revisión cambió. Abrí la vigente desde Pendientes."
            : StateLabel(question.State);
        SummaryText.Text = question.Summary;
        FlowText.Text = question.Flow;
        DataChangesText.Text = question.DataChanges;
        PrototypePanel.Visibility = question.Images.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        Prototypes.ItemsSource = question.Images;

        AnswerHistory.Visibility = question.Answer is null ? Visibility.Collapsed : Visibility.Visible;
        AnswerDecision.Text = question.Answer?.Decision switch
        {
            "approve" => "Revisión aprobada",
            "request_changes" => "Cambios solicitados",
            _ => "Respuesta registrada"
        };
        if (question.Answer is not null && question.AnsweredAt is { } answeredAt)
            AnswerDecision.Text += $" · {answeredAt.ToLocalTime().ToString("dd/MM/yyyy HH:mm", DisplayCulture)}";
        AnswerComment.Text = question.Answer?.Comment ?? "";
        AnswerComment.Visibility = string.IsNullOrWhiteSpace(AnswerComment.Text) ? Visibility.Collapsed : Visibility.Visible;
        ApproveButton.Content = $"_Aprobar R{question.Revision}";
        DecisionPanel.Visibility = IsPendingCurrent ? Visibility.Visible : Visibility.Collapsed;
    }

    private async void PrototypeButton_Click(object sender, RoutedEventArgs e)
    {
        if (_question is not { } question || sender is not Button { Tag: WorkflowApprovalImage image }) return;
        await RunAsync(async token =>
        {
            PrototypePreview.Source = null;
            PrototypeFrame.Visibility = Visibility.Collapsed;
            var data = await _client.ImageAsync(question, image, token);
            if (_closed) return;
            try
            {
                using var bytes = new MemoryStream(data, writable: false);
                var preview = new BitmapImage();
                preview.BeginInit();
                preview.CacheOption = BitmapCacheOption.OnLoad;
                preview.DecodePixelWidth = 1280;
                preview.StreamSource = bytes;
                preview.EndInit();
                preview.Freeze();
                PrototypePreview.Source = preview;
                AutomationProperties.SetName(PrototypePreview, image.Name);
                PrototypeFrame.Visibility = Visibility.Visible;
                PrototypeFrame.BringIntoView();
            }
            catch (Exception error) when (error is IOException or NotSupportedException or ArgumentException or FormatException)
            {
                PrototypePreview.Source = null;
                PrototypeFrame.Visibility = Visibility.Collapsed;
                ShowFeedback("No se pudo abrir la imagen del prototipo.", warning: true);
            }
        });
    }

    private async void ApproveButton_Click(object sender, RoutedEventArgs e) => await SubmitAsync("approve");

    private async void RequestChangesButton_Click(object sender, RoutedEventArgs e) => await SubmitAsync("request_changes");

    private async Task SubmitAsync(string decision)
    {
        if (_closed || _busy || _decisionRequiresRefresh || !IsPendingCurrent || _question is not { } reviewed) return;
        var comment = CommentInput.Text.Trim();
        if (decision == "request_changes" && comment.Length == 0)
        {
            ShowFeedback("Indicá qué cambios necesitás antes de enviar la respuesta.", warning: true);
            CommentInput.Focus();
            return;
        }

        await RunAsync(async token =>
        {
            _decisionRequiresRefresh = true;
            var result = await _client.AnswerAsync(reviewed, decision, comment, token);
            if (_closed) return;

            if (result.Status == WorkflowAnswerStatus.Confirmed)
            {
                ShowAnsweredQuestion(reviewed.Id, result.Current);
                ShowFeedback($"Respuesta confirmada para R{reviewed.Revision} de «{reviewed.Title}».");
                return;
            }
            if (result.Current is { Answer: not null } alreadyAnswered)
            {
                ShowAnsweredQuestion(reviewed.Id, alreadyAnswered);
                ShowFeedback("La consulta ya tenía una respuesta. Se muestra la decisión registrada en el historial.");
                return;
            }
            if (result.Status == WorkflowAnswerStatus.Changed)
            {
                await LoadQuestionsAsync(token, preferred: null, openFirst: false);
                if (!_closed) ShowFeedback("La consulta cambió. Abrí la revisión vigente desde Pendientes.", warning: true);
                return;
            }

            var current = result.Current ?? await _client.DetailAsync(reviewed.Id, token);
            if (_closed) return;
            RenderQuestion(current);
            ShowFeedback(result.Status == WorkflowAnswerStatus.Pending
                ? "La consulta sigue pendiente. Actualizá la revisión antes de decidir de nuevo."
                : "La respuesta sigue sin confirmación. Actualizá la consulta antes de otro envío.", warning: true);
        });
    }

    private void ShowAnsweredQuestion(Guid previousId, WorkflowApprovalDetail? answered)
    {
        var remaining = (QuestionsList.ItemsSource as ApprovalRow[] ?? [])
            .Where(row => row.Item.Id != previousId).ToArray();
        SetRows(remaining, selected: null);
        RenderQuestion(answered);
    }

    private async Task RunAsync(Func<CancellationToken, Task> operation)
    {
        if (_closed || _busy) return;
        _busy = true;
        UpdateControls();
        ShowFeedback(WorkingMessage);
        try
        {
            await operation(_lifetime.Token);
            if (!_closed && Feedback.Text is WorkingMessage or WaitToCloseMessage) ShowFeedback(null);
        }
        catch (WorkflowApprovalException error)
        {
            if (!_closed) ShowFeedback(error.Message, warning: true);
        }
        catch (OperationCanceledException) when (_closed)
        {
        }
        catch (OperationCanceledException)
        {
            if (!_closed) ShowFeedback("La consulta tardó demasiado. Actualizá la bandeja para verificar su estado.", warning: true);
        }
        catch (HttpRequestException)
        {
            if (!_closed) ShowFeedback("No se pudo conectar con Backend. Actualizá la bandeja para verificar el estado.", warning: true);
        }
        finally
        {
            _busy = false;
            if (_closed) _lifetime.Dispose();
            else UpdateControls();
        }
    }

    private bool IsPendingCurrent => !_history && _question is { State: "pending", Answer: null } question &&
        question.Revision > 0 && question.Revision == question.CurrentRevision &&
        question.Hash is { Length: 64 } && question.Hash.All(Uri.IsHexDigit);

    private void UpdateControls()
    {
        var signedIn = _client.IsSignedIn;
        SignInPanel.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        InboxPanel.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        SignInButton.IsEnabled = !_busy;
        SignOutButton.IsEnabled = !_busy;
        ReloadButton.IsEnabled = !_busy;
        UsernameInput.IsEnabled = !_busy;
        PasswordInput.IsEnabled = !_busy;
        QuestionsList.IsEnabled = !_busy;
        PendingTab.IsEnabled = !_busy;
        HistoryTab.IsEnabled = !_busy;
        Prototypes.IsEnabled = !_busy;
        CommentInput.IsEnabled = !_busy;
        ApproveButton.IsEnabled = !_busy && !_decisionRequiresRefresh && IsPendingCurrent;
        RequestChangesButton.IsEnabled = ApproveButton.IsEnabled;

        if (!signedIn && !_busy)
        {
            _history = false;
            PendingTab.Content = "_Pendientes";
            PendingTab.IsChecked = true;
            ClearInbox();
        }
    }

    private void ShowFeedback(string? message, bool warning = false)
    {
        Feedback.Text = message ?? "";
        Feedback.Foreground = (Brush)FindResource(warning ? "Warning" : "Muted");
        FeedbackBar.Visibility = message is null ? Visibility.Collapsed : Visibility.Visible;
    }

    private static string Classification(string kind, int revision) =>
        $"{(kind == "definition" ? "Definición inicial" : "Decisión nueva")} · R{revision}";

    private static string StateLabel(string state) => state switch
    {
        "pending" => "Pendiente de respuesta",
        "answered" => "Respondida",
        "superseded" => "Revisión reemplazada",
        _ => "Estado por verificar"
    };

    private sealed record ApprovalRow(WorkflowApprovalItem Item)
    {
        public string Classification => WorkflowApprovalsWindow.Classification(Item.Kind, Item.Revision);
    }
}
