using System.Net;
using System.Text;
using System.Text.Json;
using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class WorkflowStatusPublisherTests
{
    [Fact]
    public async Task PostsOnlyBoundedSanitizedCurrentLaneStatus()
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var current = Card("680000000000000000000001", now) with
        {
            Name = "Una tarjeta\r\n" + new string('x', 180),
            Phase = "Respuesta móvil pendiente",
            Owner = "Operador",
            Pending = "C:\\private\\checkpoint.json",
            Blocker = "C:\\private\\credentials",
            Evidence = [new("Recibo local", "C:\\private\\question.json", now, "https://private.example")]
        };
        var historical = Card("680000000000000000000002", now) with { IsInLane = false, IsStale = true };

        Assert.True(publisher.Submit(new(now, null, [current, historical], BaselineRead: true)));
        var captured = await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Equal(HttpMethod.Post, captured.Method);
        Assert.Equal("https://backend.xsoft-sistemas.com/api/internal/workflow/status", captured.Url);
        Assert.Equal("Bearer fixture-token", captured.Authorization);
        Assert.DoesNotContain("private", captured.Body);
        Assert.DoesNotContain("fixture-token", captured.Body);

        using var json = JsonDocument.Parse(captured.Body);
        var data = json.RootElement;
        Assert.EndsWith("Z", data.GetProperty("observedAt").GetString());
        var item = Assert.Single(data.GetProperty("items").EnumerateArray());
        Assert.Equal(current.CardId, item.GetProperty("cardId").GetString());
        Assert.Equal("qa_correction", item.GetProperty("kind").GetString());
        Assert.Equal("Respuesta móvil pendiente", item.GetProperty("phase").GetString());
        Assert.Equal("Responder en la bandeja móvil.", item.GetProperty("pending").GetString());
        Assert.Equal("Operador", item.GetProperty("owner").GetString());
        Assert.Equal("La revisión espera respuesta del operador.", item.GetProperty("blocker").GetString());
        Assert.Equal(JsonValueKind.Null, item.GetProperty("admissionId").ValueKind);
        Assert.Equal(180, item.GetProperty("title").GetString()!.Length);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        while (publisher.ConfirmedAt is null) await Task.Delay(10, stop.Token);
        Assert.Equal(now, publisher.ConfirmedAt);
    }

    [Fact]
    public async Task PostsTheSpecificDriveBlockerWithoutLocalPaths()
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var card = Card("680000000000000000000001", now) with
        {
            Phase = "Correctivo local preparado",
            Blocker = "Falta la revisión de Drive en Chrome Dario.",
            Pending = @"C:\private\artifact.jar"
        };
        Assert.True(publisher.Submit(new(now, null, [card], BaselineRead: true)));

        var captured = await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.DoesNotContain("private", captured.Body);
        using var json = JsonDocument.Parse(captured.Body);
        var item = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal("Bloqueada · Drive", item.GetProperty("phase").GetString());
        Assert.Equal(card.Blocker, item.GetProperty("blocker").GetString());
    }

    [Theory]
    [InlineData("Espera de rama", "El checkout de esta rama está reservado por la tarjeta #25849.", true)]
    [InlineData("Espera de rama", "El checkout de esta rama está reservado por otra tarjeta, fuera de Desarrollo.", true)]
    [InlineData("Espera de rama", @"El checkout de esta rama está reservado por C:\private\repo.", false)]
    [InlineData("Espera de publicación", @"C:\private\artifact.jar", false)]
    public async Task PostsResourceWaitsWithoutReportingATechnicalBlock(string phase, string reason, bool knownReservation)
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var card = Card("680000000000000000000001", now) with
        {
            Phase = phase,
            Evidence = [new("Ejecutor de Workflow App", reason, now)],
            Pending = @"C:\private\repo"
        };
        Assert.True(publisher.Submit(new(now, null, [card], BaselineRead: true)));

        var captured = await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.DoesNotContain("private", captured.Body);
        using var json = JsonDocument.Parse(captured.Body);
        var item = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal(phase, item.GetProperty("phase").GetString());
        Assert.Equal("Workflow App", item.GetProperty("owner").GetString());
        Assert.Equal(JsonValueKind.Null, item.GetProperty("blocker").ValueKind);
        if (knownReservation) Assert.Equal(reason, item.GetProperty("pending").GetString());
    }

    [Fact]
    public async Task PostsWaitingForAnOperatorWithoutReportingATechnicalBlock()
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var pending = Card("680000000000000000000001", now) with { Phase = "Respuesta móvil pendiente" };
        Assert.True(publisher.Submit(new(now, null, [pending], BaselineRead: true)));

        using var json = JsonDocument.Parse((await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3))).Body);
        var item = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal("Respuesta móvil pendiente", item.GetProperty("phase").GetString());
        Assert.Equal("Operador", item.GetProperty("owner").GetString());
        Assert.Equal(JsonValueKind.Null, item.GetProperty("blocker").ValueKind);
    }

    [Fact]
    public async Task KeepsTechnicalFailuresVisibleWithoutForwardingLocalDetails()
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var card = Card("680000000000000000000001", now) with
        {
            Phase = "Ingreso bloqueado",
            Blocker = @"No se pudo verificar C:\private\repo."
        };
        Assert.True(publisher.Submit(new(now, null, [card], BaselineRead: true)));

        var captured = await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.DoesNotContain("private", captured.Body);
        using var json = JsonDocument.Parse(captured.Body);
        var item = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal("Ingreso bloqueado", item.GetProperty("phase").GetString());
        Assert.Equal("Falta resolver el ingreso.", item.GetProperty("blocker").GetString());
    }

    [Theory]
    [InlineData("Enviando propuesta")]
    [InlineData("Propuesta aprobada")]
    [InlineData("Cambios solicitados")]
    public async Task PostsApprovalLifecyclePhaseWithoutForwardingPrivateText(string phase)
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var card = Card("680000000000000000000001", now) with { Phase = phase, Pending = @"C:\private\repo" };
        Assert.True(publisher.Submit(new(now, null, [card], BaselineRead: true)));

        var captured = await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.DoesNotContain("private", captured.Body);
        using var json = JsonDocument.Parse(captured.Body);
        var item = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal(phase, item.GetProperty("phase").GetString());
        Assert.Equal("Workflow App", item.GetProperty("owner").GetString());
        Assert.Equal(JsonValueKind.Null, item.GetProperty("blocker").ValueKind);
    }

    [Fact]
    public async Task SkipsStalePartialAndOversizeSnapshots()
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        var now = DateTimeOffset.UtcNow;
        var card = Card("680000000000000000000001", now);

        Assert.False(publisher.Submit(new(now, "Lectura parcial", [card], BaselineRead: true)));
        Assert.False(publisher.Submit(new(now, null, [card with { IsStale = true }], BaselineRead: true)));
        Assert.False(publisher.Submit(new(now, null, [card], BaselineRead: false)));
        Assert.False(publisher.Submit(new(now, null,
            Enumerable.Range(1, 101).Select(number => Card(number.ToString("x24"), now)).ToArray(), BaselineRead: true)));
        Assert.False(handler.Captured.Task.IsCompleted);
    }

    [Fact]
    public async Task EmptySuccessfulObservationCanClearTheCurrentLane()
    {
        using var handler = new CaptureHandler();
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        Assert.True(publisher.Submit(new(DateTimeOffset.UtcNow, null, [], BaselineRead: true)));

        using var payload = JsonDocument.Parse((await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3))).Body);
        Assert.Empty(payload.RootElement.GetProperty("items").EnumerateArray());
    }

    [Fact]
    public async Task ARejectedWriteSurfacesOnlySafeStatus()
    {
        using var handler = new CaptureHandler(HttpStatusCode.Forbidden);
        using var client = new HttpClient(handler);
        await using var publisher = new WorkflowStatusPublisher(client, "fixture-token");
        Assert.True(publisher.Submit(new(DateTimeOffset.UtcNow, null, [], BaselineRead: true)));
        await handler.Captured.Task.WaitAsync(TimeSpan.FromSeconds(3));

        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        while (publisher.Warning is null) await Task.Delay(10, stop.Token);
        Assert.Equal("Backend rechazó el acceso del publicador de estado.", publisher.Warning);
        Assert.Null(publisher.ConfirmedAt);
    }

    private static CardObservation Card(string id, DateTimeOffset now) =>
        new(id, "Tarjeta sintética", "aBc12345", "observed:" + id, now, EntryKind.QaCorrection, true, false, false,
            "Desarrollo", "Revisar esta etapa.", null, null, now, []);

    private sealed record CapturedRequest(HttpMethod Method, string Url, string? Authorization, string Body);

    private sealed class CaptureHandler(HttpStatusCode status = HttpStatusCode.OK) : HttpMessageHandler
    {
        public TaskCompletionSource<CapturedRequest> Captured { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var text = await request.Content!.ReadAsStringAsync(cancellationToken);
            using var sent = JsonDocument.Parse(text);
            var observedAt = sent.RootElement.GetProperty("observedAt").GetString();
            Captured.TrySetResult(new(request.Method, request.RequestUri!.AbsoluteUri,
                request.Headers.Authorization?.ToString(), text));
            var reply = JsonSerializer.Serialize(new { data = new { observedAt, accepted = true } });
            return new HttpResponseMessage(status)
            {
                Content = new StringContent(reply, Encoding.UTF8, "application/json")
            };
        }
    }
}
