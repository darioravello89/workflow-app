using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Threading.Channels;

namespace WorkflowApp.Core;

public sealed class WorkflowStatusPublisher : IAsyncDisposable
{
    private static readonly Uri Endpoint = new("https://backend.xsoft-sistemas.com/api/internal/workflow/status");
    private static readonly JsonSerializerOptions JsonFormat = new(JsonSerializerDefaults.Web);
    private static readonly TimeSpan MinimumInterval = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan HeartbeatInterval = TimeSpan.FromMinutes(2);
    private const int MaximumItems = 100;
    private const int MaximumReplyBytes = 4096;
    private readonly Channel<Snapshot> _pending = Channel.CreateBounded<Snapshot>(new BoundedChannelOptions(1)
    {
        SingleReader = true,
        FullMode = BoundedChannelFullMode.DropOldest
    });
    private readonly CancellationTokenSource _stop = new();
    private readonly HttpClient _http;
    private readonly AuthenticationHeaderValue _authorization;
    private readonly Task _worker;
    private volatile string? _warning;
    private long _confirmedTicks;

    // The dedicated client must use platform TLS validation and disable redirects.
    public WorkflowStatusPublisher(HttpClient http, string serviceSecret)
    {
        _http = http;
        _authorization = new AuthenticationHeaderValue("Bearer", serviceSecret);
        _worker = RunAsync(_stop.Token);
    }

    public string? Warning => _warning;

    public DateTimeOffset? ConfirmedAt
    {
        get
        {
            var ticks = Interlocked.Read(ref _confirmedTicks);
            return ticks == 0 ? null : new DateTimeOffset(ticks, TimeSpan.Zero);
        }
    }

    public bool Submit(PilotSnapshot snapshot)
    {
        if (!snapshot.BaselineRead || snapshot.LastVerifiedAt is not { } observedAt ||
            snapshot.Warning is not null || snapshot.PendingEntries is { Count: > 0 })
            return false;

        var current = snapshot.Cards.Where(card => card.IsInLane).Take(MaximumItems + 1)
            .OrderBy(card => card.CardId, StringComparer.Ordinal).ToArray();
        if (current.Length > MaximumItems || current.Any(card => card.IsStale || !IsCardId(card.CardId) ||
                !IsShortLink(card.ShortLink)) ||
            current.Select(card => card.CardId).Distinct(StringComparer.OrdinalIgnoreCase).Count() != current.Length)
            return false;

        return _pending.Writer.TryWrite(new(new WireSnapshot(FormatTime(observedAt), current.Select(Project).ToArray()), observedAt));
    }

    public async ValueTask DisposeAsync()
    {
        if (!_pending.Writer.TryComplete()) return;
        await _stop.CancelAsync().ConfigureAwait(false);
        await _worker.ConfigureAwait(false);
        _stop.Dispose();
    }

    private async Task RunAsync(CancellationToken stop)
    {
        Snapshot? confirmed = null;
        var nextAttemptAt = DateTimeOffset.MinValue;
        try
        {
            while (await _pending.Reader.WaitToReadAsync(stop).ConfigureAwait(false))
            {
                if (!_pending.Reader.TryRead(out var snapshot) || IsRedundant(snapshot, confirmed)) continue;

                var wait = nextAttemptAt - DateTimeOffset.UtcNow;
                if (wait > TimeSpan.Zero) await Task.Delay(wait, stop).ConfigureAwait(false);
                while (_pending.Reader.TryRead(out var newer))
                {
                    if (newer.At >= snapshot.At) snapshot = newer;
                }
                if (IsRedundant(snapshot, confirmed) || DateTimeOffset.UtcNow - snapshot.At > HeartbeatInterval) continue;

                nextAttemptAt = DateTimeOffset.UtcNow + MinimumInterval;
                var result = await SendAsync(snapshot.Wire, stop).ConfigureAwait(false);
                if (result.RetryAfter is { } retryAfter && retryAfter > nextAttemptAt) nextAttemptAt = retryAfter;
                _warning = result.Warning;
                confirmed = result.Warning is null ? snapshot : null;
                if (confirmed is not null) Interlocked.Exchange(ref _confirmedTicks, confirmed.At.UtcTicks);
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
        }
    }

    private async Task<PublishResult> SendAsync(WireSnapshot snapshot, CancellationToken stop)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint)
        {
            Content = JsonContent.Create(snapshot, options: JsonFormat)
        };
        request.Headers.Authorization = _authorization;
        try
        {
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token)
                .ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
            {
                var now = DateTimeOffset.UtcNow;
                var maximumRetry = now.AddMinutes(10);
                var retryAfter = response.Headers.RetryAfter?.Date;
                if (response.Headers.RetryAfter?.Delta is { } delay)
                    retryAfter = now + (delay > TimeSpan.FromMinutes(10) ? TimeSpan.FromMinutes(10) : delay);
                return new("Backend limitó temporalmente las publicaciones de estado.",
                    retryAfter > maximumRetry ? maximumRetry : retryAfter);
            }
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                return new("Backend rechazó el acceso del publicador de estado.");
            if (!response.IsSuccessStatusCode)
                return new("Backend no confirmó la publicación de estado.");

            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
            var bytes = new byte[MaximumReplyBytes + 1];
            var length = await stream.ReadAtLeastAsync(bytes, bytes.Length, false, timeout.Token)
                .ConfigureAwait(false);
            if (length <= MaximumReplyBytes &&
                JsonSerializer.Deserialize<Reply>(bytes.AsSpan(0, length), JsonFormat)?.Data is { Accepted: true } data &&
                DateTimeOffset.TryParseExact(snapshot.ObservedAt, TimestampFormat, CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal, out var observedAt) && data.ObservedAt == observedAt)
                return new(null);

            return new("Backend devolvió un recibo de estado sin confirmar.");
        }
        catch (OperationCanceledException) when (!stop.IsCancellationRequested)
        {
            return new("La publicación de estado agotó el tiempo de espera.");
        }
        catch (JsonException)
        {
            return new("Backend devolvió un recibo de estado sin confirmar.");
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            return new("No se pudo conectar el publicador de estado con Backend.");
        }
    }

    private static bool IsRedundant(Snapshot snapshot, Snapshot? confirmed) =>
        confirmed is not null && (snapshot.At <= confirmed.At ||
            snapshot.At - confirmed.At < HeartbeatInterval &&
            snapshot.Wire.Items.Select(item => item with { VerifiedAt = null })
                .SequenceEqual(confirmed.Wire.Items.Select(item => item with { VerifiedAt = null })));

    private static StatusItem Project(CardObservation card)
    {
        var kind = card.Kind switch
        {
            EntryKind.FirstIteration => "first_iteration",
            EntryKind.QaCorrection => "qa_correction",
            EntryKind.QaDiagnostic => "qa_diagnostic",
            _ => "unknown"
        };
        var stage = StageFor(card);
        var coordinatorAt = card.Evidence.Where(item => item.Source is "Checkpoints del coordinador" or "Recibo local" or "Ejecutor de Workflow App")
            .MaxBy(item => item.At)?.At;
        var verifiedAt = card.CoordinatorUncertain ? null : stage.Owner is null ? card.VerifiedAt : coordinatorAt;
        return new(card.CardId.ToLowerInvariant(), card.ShortLink, IsCardId(card.AdmissionId) ? card.AdmissionId.ToLowerInvariant() : null,
            NormalizeTitle(card.Name), kind, stage.Phase, stage.Pending, stage.Owner, stage.Blocker,
            verifiedAt is { } at ? FormatTime(at) : null);
    }

    private static Stage StageFor(CardObservation card)
    {
        const string coordinator = "Coordinador actual";
        if (card.CoordinatorUncertain)
            return new("Estado por confirmar", "Conciliar la etapa registrada con el coordinador.", coordinator);

        return card.Phase switch
        {
            "Diagnóstico de QA" => new("Diagnóstico de QA", "Verificar la devolución y el correctivo en curso.", "Workflow App"),
            "Desarrollo local" => new("Desarrollo local", "Preparar y verificar el correctivo.", "Workflow App"),
            "Verificación de entrega" => new("Verificando entrega", "Verificar el plan y sus recibos.", "Workflow App"),
            "Compilación de entrega" => new("Compilando", "Verificar los tests y el archivo generado.", "Workflow App"),
            "Correctivo local preparado" when card.Blocker == "Falta la revisión de Drive en Chrome Dario." =>
                new("Bloqueada · Drive", "Subir la revisión sellada y verificar su descarga.", "Workflow App",
                    "Falta la revisión de Drive en Chrome Dario."),
            "Correctivo local preparado" when card.Blocker == "Falta un JAR sellado para este commit." =>
                new("Bloqueada · Compilación", "Verificar la compilación y su recibo.", "Workflow App",
                    "Falta un JAR sellado para este commit."),
            "Correctivo local preparado" when card.Blocker == "Falta verificar el plan de entrega de esta tarjeta." =>
                new("Bloqueada · Entrega", "Registrar el commit, los destinos y el pase a QA de esta revisión.", "Workflow App",
                    "Falta verificar el plan de entrega de esta tarjeta."),
            "Correctivo local preparado" when card.Blocker is not null =>
                new("Bloqueada · Entrega", "Conciliar los recibos de esta revisión.", "Workflow App",
                    "Falta verificar esta entrega."),
            "Correctivo local preparado" => new("Listo para validar", "Verificar la preparación de esta revisión.", "Workflow App"),
            "Enviando propuesta" => new("Enviando propuesta", "Verificar la publicación en la bandeja móvil.", "Workflow App"),
            "Propuesta aprobada" => new("Propuesta aprobada", "Preparar la implementación de la revisión aprobada.", "Workflow App"),
            "Cambios solicitados" => new("Cambios solicitados", "Preparar una nueva revisión de la propuesta.", "Workflow App"),
            "Propuesta local preparada" when card.Blocker == "Falta un prototipo verificado para publicar la propuesta." =>
                new("Bloqueada · Revisión", "Adjuntar el prototipo a esta revisión.", "Workflow App",
                    "Falta un prototipo verificado para publicar la propuesta."),
            "Propuesta local preparada" => new("Bloqueada · Revisión", "Verificar la publicación de la propuesta.", "Workflow App",
                "No se pudo verificar la propuesta en la bandeja móvil."),
            "Desarrollo en tanda" => new("Desarrollo en tanda", "Completar los cambios y las pruebas focales.", coordinator),
            "Validación de la tanda" => new("Validación de la tanda", "Verificar la validación y el artefacto aplicable.", coordinator),
            "Publicación de la tanda" => new("Publicación de la tanda", "Verificar los destinos y publicar la guía de QA.", coordinator),
            "Código publicado · artefacto pendiente" => new("Código publicado · artefacto pendiente",
                "Verificar el artefacto y el pase a QA de esta corrección.", coordinator),
            "Pase a QA registrado · instalador posterior" => new("Pase a QA registrado · instalador posterior",
                "Completar y verificar los destinos pendientes del instalador.", coordinator),
            "Pase a QA registrado" => new("Pase a QA registrado", "Registrar el resultado del QA funcional.", "QA"),
            "Cierre de tanda registrado" => new("Cierre de tanda registrado", "Conciliar la entrega y el pase a QA.", coordinator),
            "Consulta móvil registrada" => new("Consulta móvil registrada", "Conciliar la revisión vigente en la bandeja móvil.", coordinator),
            "Respuesta móvil pendiente" => new("Respuesta móvil pendiente", "Responder en la bandeja móvil.", "Operador",
                card.Blocker is null ? null : "La revisión espera respuesta del operador."),
            "Respuesta móvil registrada" => new("Respuesta móvil registrada", "Conciliar la respuesta antes de continuar.", coordinator),
            "Pausa registrada" => new("Pausa registrada", "Esperar la reanudación autorizada.", "Operador",
                "Pausa explícita de esta tarjeta."),
            "Espera de rama" => new("Espera de rama",
                card.Evidence.FirstOrDefault(item => item.Source == "Ejecutor de Workflow App" &&
                    LiveExecutorReader.IsBranchWait(item.Summary))?.Summary ??
                    "Workflow App vuelve a comprobar si la rama quedó libre.", "Workflow App"),
            "Espera de publicación" => new("Espera de publicación",
                "Workflow App retoma la tarjeta cuando verifique el cierre de la publicación anterior.", "Workflow App"),
            "Ingreso bloqueado" => new("Ingreso bloqueado",
                "Verificar el motivo del bloqueo en Workflow App.", "Workflow App", "Falta resolver el ingreso."),
            "En cola" => new("En cola", "Verificar si puede entrar en la próxima tanda.", coordinator),
            "Desarrollo · avance por confirmar" => new("Desarrollo · avance por confirmar",
                "Conciliar el avance con el coordinador.", coordinator),
            _ => new("Desarrollo", card.Kind switch
            {
                EntryKind.FirstIteration => "Verificar el estado de la propuesta inicial.",
                EntryKind.QaCorrection => "Verificar el avance de la devolución de QA.",
                EntryKind.QaDiagnostic => "Revisar la evidencia del regreso desde QA.",
                _ => "Confirmar el historial y la iteración de la tarjeta."
            })
        };
    }

    private static string NormalizeTitle(string value)
    {
        var clean = new string(value.Select(character => char.IsControl(character) ? ' ' : character).ToArray()).Trim();
        if (clean.Length == 0) return "Tarjeta de Trello";
        const int maximum = 180;
        if (clean.Length <= maximum) return clean;
        return clean[..(char.IsHighSurrogate(clean[maximum - 1]) ? maximum - 1 : maximum)].TrimEnd();
    }

    private static bool IsCardId(string? id) => id is { Length: 24 } && id.All(Uri.IsHexDigit);
    private static bool IsShortLink(string? link) => link is { Length: 8 } && link.All(char.IsAsciiLetterOrDigit);
    private const string TimestampFormat = "yyyy-MM-ddTHH:mm:ss.fff'Z'";
    private static string FormatTime(DateTimeOffset date) =>
        date.UtcDateTime.ToString(TimestampFormat, CultureInfo.InvariantCulture);

    private sealed record Stage(string Phase, string Pending, string? Owner = null, string? Blocker = null);
    private sealed record StatusItem(string CardId, string ShortLink, string? AdmissionId, string Title, string Kind,
        string Phase, string Pending, string? Owner, string? Blocker, string? VerifiedAt);
    private sealed record Snapshot(WireSnapshot Wire, DateTimeOffset At);
    private sealed record WireSnapshot(string ObservedAt, IReadOnlyList<StatusItem> Items);
    private sealed record PublishResult(string? Warning, DateTimeOffset? RetryAfter = null);
    private sealed record Reply(Confirmation? Data);
    private sealed record Confirmation(DateTimeOffset ObservedAt, bool Accepted);
}
