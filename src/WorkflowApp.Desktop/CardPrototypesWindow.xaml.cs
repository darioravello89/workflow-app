using System.IO;
using System.Net.Http;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media.Imaging;
using WorkflowApp.Core;

namespace WorkflowApp.Desktop;

public partial class CardPrototypesWindow : Window
{
    private readonly WorkflowApprovalClient _client;
    private readonly CardObservation _card;
    private readonly CancellationTokenSource _lifetime = new();
    private WorkflowApprovalDetail? _question;
    private bool _closed;

    public CardPrototypesWindow(WorkflowApprovalClient client, CardObservation card)
    {
        _client = client;
        _card = card;
        InitializeComponent();
        CardTitle.Text = card.Name;
    }

    private void Window_Closed(object? sender, EventArgs e)
    {
        _closed = true;
        _lifetime.Cancel();
        _lifetime.Dispose();
    }

    private async void Window_Loaded(object sender, RoutedEventArgs e)
    {
        if (!_client.IsSignedIn)
        {
            Feedback.Text = "Ingresá a XPortal desde Aprobaciones para ver los prototipos.";
            return;
        }
        await ReadAsync("Buscando prototipos del ingreso…", async token =>
        {
            _question = await _client.CardPrototypesAsync(_card, token);
            if (_closed) return;
            if (_question is null)
            {
                Feedback.Text = "No se encontraron prototipos vinculados a este ingreso en la bandeja de XPortal.";
                return;
            }
            Images.ItemsSource = _question.Images;
            await LoadImageAsync(_question.Images[0], token);
        });
    }

    private async void Image_Click(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: WorkflowApprovalImage image })
            await ReadAsync("Abriendo el prototipo…", token => LoadImageAsync(image, token));
    }

    private async Task LoadImageAsync(WorkflowApprovalImage image, CancellationToken token)
    {
        if (_question is not { } question) return;
        Preview.Source = null;
        var bytes = await _client.ImageAsync(question, image, token);
        if (_closed) return;
        Preview.Source = Decode(bytes);
        AutomationProperties.SetName(Preview, image.Name);
        Feedback.Text = $"R{question.Revision} · {image.Name}";
    }

    private async Task ReadAsync(string status, Func<CancellationToken, Task> operation)
    {
        if (_closed || !Images.IsEnabled) return;
        Feedback.Text = status;
        Images.IsEnabled = false;
        try
        {
            await operation(_lifetime.Token);
        }
        catch (WorkflowApprovalException error)
        {
            if (!_closed) Feedback.Text = error.Message;
        }
        catch (Exception error) when (error is OperationCanceledException or HttpRequestException or IOException or
            ArgumentException or FormatException or NotSupportedException)
        {
            if (!_closed) Feedback.Text = "No se pudo cargar el prototipo.";
        }
        finally
        {
            if (!_closed) Images.IsEnabled = true;
        }
    }

    internal static BitmapImage Decode(byte[] data)
    {
        using var bytes = new MemoryStream(data, writable: false);
        var preview = new BitmapImage();
        preview.BeginInit();
        preview.CacheOption = BitmapCacheOption.OnLoad;
        preview.DecodePixelWidth = 1280;
        preview.StreamSource = bytes;
        preview.EndInit();
        preview.Freeze();
        return preview;
    }
}
