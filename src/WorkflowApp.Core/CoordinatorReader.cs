using System.Globalization;
using System.Text.Json;

namespace WorkflowApp.Core;

public interface ICoordinatorReader
{
    Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, CancellationToken ct);

    Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, string? entryActionId, CancellationToken ct) =>
        ReadAsync(cardId, enteredAt, ct);
}

public sealed record CoordinatorReading(
    string? Phase, string? Pending, string? Blocker, string? Owner, DateTimeOffset? At,
    IReadOnlyList<ObservationEvidence> Evidence, bool IsUncertain = false,
    DateTimeOffset? PhaseStartedAt = null, DateTimeOffset? CycleOpenedAt = null, string? OperationalStep = null);

public sealed class CoordinatorReader(string? workflowRoot) : ICoordinatorReader
{
    private const int MaxCheckpointBytes = 48 * 1024 * 1024;
    private const int MaxReceiptBytes = 12 * 1024 * 1024;
    private const int MaxIntakeBytes = 1024 * 1024;
    private static readonly TimeSpan IntakeMaxAge = TimeSpan.FromMinutes(5);
    private const string Coordinator = "Coordinador actual";
    private const string Source = "Checkpoints del coordinador";
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Snapshot? _snapshot;

    public Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, CancellationToken ct) =>
        ReadAsync(cardId, enteredAt, null, ct);

    public async Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, string? entryActionId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(workflowRoot))
            return Uncertain("Falta configurar la lectura de los checkpoints locales.");

        await _gate.WaitAsync(ct);
        try
        {
            var root = Path.GetFullPath(workflowRoot);
            var snapshot = await ReadSnapshotAsync(root, ct);
            var primary = Select(snapshot.Primary, cardId, enteredAt, entryActionId);
            var mirror = Select(snapshot.Mirror, cardId, enteredAt, entryActionId);

            if (primary != mirror)
                return Uncertain("Los dos checkpoints difieren para esta entrada. Hace falta una nueva lectura.");
            if (primary is null)
                return await ReadIntakeAsync(root, cardId, enteredAt, entryActionId, ct)
                    ?? Uncertain("Los checkpoints aún no tienen una etapa atribuible a esta entrada de Trello.");

            var evidence = new List<ObservationEvidence> { new(Source, primary.Summary, primary.At) };
            if (primary.Receipt is not null)
            {
                var receipt = await VerifyReceiptAsync(root, cardId, enteredAt, primary, ct);
                evidence.Add(new ObservationEvidence("Recibo local", receipt.Summary, receipt.At));
                if (!receipt.Verified)
                    return new(primary.Phase, primary.Pending, primary.Blocker, primary.Owner, primary.At, evidence, true);
                if (receipt.Changes is not null)
                    primary = receipt.Changes;
            }
            return new(primary.Phase, primary.Pending, primary.Blocker, primary.Owner, primary.At, evidence, primary.IsUncertain,
                PhaseStartedAt: primary.IsUncertain ? null : primary.PhaseStartedAt,
                CycleOpenedAt: primary.IsUncertain ? null : primary.CycleOpenedAt,
                OperationalStep: primary.IsUncertain ? null : primary.OperationalStep);
        }
        catch (Exception ex) when (IsReadFailure(ex))
        {
            return Uncertain("No se pudo verificar una lectura coherente de los checkpoints locales.");
        }
        finally
        {
            _gate.Release();
        }
    }

    private static async Task<CoordinatorReading?> ReadIntakeAsync(string root, string cardId, DateTimeOffset? enteredAt,
        string? entryActionId, CancellationToken ct)
    {
        if (enteredAt is null || !IsTrelloId(cardId) || !IsTrelloId(entryActionId))
            return null;

        try
        {
            var path = CheckedPath(root, Path.Combine(root, "local-coordinator", "intake-latest.json"));
            var stamp = GetStamp(path);
            var intake = await ReadJsonAsync(path, MaxIntakeBytes, ct);
            var now = DateTimeOffset.UtcNow;
            if (stamp != GetStamp(path) || Number(intake, "schemaVersion") != 1 ||
                Date(intake, "observedAt") is not { } observedAt || observedAt < enteredAt ||
                observedAt < now - IntakeMaxAge || observedAt > now)
                return null;

            var matches = Items(Get(intake, "cards"))
                .Where(row => String(row, "cardId") == cardId && String(row, "entryActionId") == entryActionId)
                .Take(2).ToArray();
            if (matches.Length != 1)
                return null;

            var card = matches[0];
            var cardObservedAt = Date(card, "observedAt");
            if (cardObservedAt is null && Get(card, "observedAt").ValueKind != JsonValueKind.Undefined)
                return null;
            var at = cardObservedAt ?? observedAt;
            var owner = IntakeText(card, "owner", 80);
            var nextAction = IntakeText(card, "nextAction", 400);
            if (at < enteredAt || at > observedAt || owner is null || nextAction is null)
                return null;

            var status = String(card, "status");
            var reason = IntakeText(card, "reason", 500);
            if (status == "pending" &&
                await ReadDispatchBlockAsync(root, cardId, entryActionId, enteredAt.Value, ct) is { } blockedAt)
            {
                const string blocker = "El coordinador debe verificar cómo terminó una ejecución anterior antes de iniciar esta tarjeta.";
                return new("Ingreso bloqueado", "Conciliar el envío anterior y asignar este ingreso.", blocker, Coordinator, blockedAt,
                    [new ObservationEvidence("Admisión del coordinador", reason ?? "En cola", at),
                     new ObservationEvidence("Supervisor del coordinador", blocker, blockedAt)]);
            }

            var phase = status switch
            {
                "blocked" when reason is not null => "Ingreso bloqueado",
                "pending" => "En cola",
                "dispatched" => "Derivación por confirmar",
                "recorded" => "Admisión registrada",
                _ => null
            };
            return phase is null ? null : new(phase, nextAction, status == "blocked" ? reason : null, owner, at,
                [new ObservationEvidence("Admisión del coordinador", reason ?? phase, at)]);
        }
        catch (Exception ex) when (IsReadFailure(ex))
        {
            return null;
        }
    }

    private static async Task<DateTimeOffset?> ReadDispatchBlockAsync(string root, string cardId, string? entryActionId,
        DateTimeOffset enteredAt, CancellationToken ct)
    {
        try
        {
            var path = CheckedPath(root, Path.Combine(root, "local-coordinator", "state.json"));
            var stamp = GetStamp(path);
            var state = await ReadJsonAsync(path, MaxIntakeBytes, ct);
            var now = DateTimeOffset.UtcNow;
            if (stamp != GetStamp(path) || Number(state, "schemaVersion") != 1 ||
                !IsTrue(state, "nativeDispatchUncertain") || Date(state, "heartbeatAt") is not { } heartbeat ||
                heartbeat < enteredAt || heartbeat < now - IntakeMaxAge || heartbeat > now)
                return null;

            return Items(Get(state, "pending")).Any(item =>
                String(item, "cardId") == cardId && String(item, "entryActionId") == entryActionId) ? heartbeat : null;
        }
        catch (Exception ex) when (IsReadFailure(ex))
        {
            return null;
        }
    }

    private static bool IsTrelloId(string? value) => value is { Length: 24 } && value.All(Uri.IsHexDigit);

    private static string? IntakeText(JsonElement row, string property, int maximum)
    {
        var value = String(row, property)?.Trim();
        return value is { Length: > 0 } && value.Length <= maximum && !value.Any(char.IsControl) ? value : null;
    }

    private async Task<Snapshot> ReadSnapshotAsync(string root, CancellationToken ct)
    {
        var primaryPath = CheckedPath(root, Path.Combine(root, "setup-state.json"));
        var mirrorPath = CheckedPath(root, Path.Combine(root, "branch-patches", "integration-checkpoint.json"));

        for (var attempt = 0; attempt < 2; attempt++)
        {
            var primaryStamp = GetStamp(primaryPath);
            var mirrorStamp = GetStamp(mirrorPath);
            if (_snapshot is { } cached && cached.PrimaryStamp == primaryStamp && cached.MirrorStamp == mirrorStamp)
                return cached;

            var primary = await ReadJsonAsync(primaryPath, MaxCheckpointBytes, ct);
            var mirror = await ReadJsonAsync(mirrorPath, MaxCheckpointBytes, ct);
            if (primaryStamp == GetStamp(primaryPath) && mirrorStamp == GetStamp(mirrorPath))
                return _snapshot = new Snapshot(primary, mirror, primaryStamp, mirrorStamp);
        }

        throw new IOException("Checkpoint changed during read.");
    }

    private static Candidate? Select(JsonElement root, string cardId, DateTimeOffset? enteredAt, string? entryActionId)
    {
        var monitor = Get(root, "lastDirectMonitor");
        var cycle = Get(monitor, "deliveryCycle");
        var owner = Get(monitor, "activeJavaCheckoutOwner");
        var active = FromCycle(Get(cycle, "active"), owner, cardId, enteredAt, active: true);
        var completed = FromCycle(Get(cycle, "lastCompletedCycle"), default, cardId, enteredAt, active: false);
        var link = Get(Get(root, "cardThreadLinks"), cardId);
        var cardLink = String(link, "cardId") == cardId ? link : default;

        // A pre-existing thread or approval does not establish progress on a later Trello entry.
        return new[] { FromOwnedStage(owner, cardId, enteredAt, entryActionId), active,
                FromMobile(cardLink, enteredAt), FromSourceIntegration(cardLink, enteredAt),
                FromQueue(cycle, cardId, enteredAt), completed,
                FromAssignedDevelopment(Get(Get(monitor, "intakeOutcomes"), cardId), link, cardId, enteredAt, entryActionId) }
            .OfType<Candidate>()
            .OrderByDescending(candidate => candidate.At)
            .FirstOrDefault();
    }

    private static Candidate? FromOwnedStage(JsonElement owner, string cardId, DateTimeOffset? entry, string? actionId)
    {
        var recordedAction = String(owner, "entryActionId");
        var ownerStartedAt = Date(owner, "startedAt");
        var phaseStartedAt = Date(owner, "phaseStartedAt");
        var observedAt = Latest(phaseStartedAt, ownerStartedAt);
        if (entry is null || !BelongsToEntry(observedAt, entry) || String(owner, "cardId") != cardId ||
            (recordedAction is not null && recordedAction != actionId))
            return null;

        (string Phase, string Pending, string Step)? stage = String(owner, "phase") switch
        {
            "developing" => ("Desarrollo", "Completar los cambios de la tarjeta.", "developing"),
            "preparing_tests" => ("Preparación de pruebas", "Completar las pruebas del cambio.", "preparing_tests"),
            "validating" or "running_tests" => ("Ejecución de pruebas", "Verificar los resultados de las pruebas.", "running_tests"),
            "fat_running" => ("Generación del FAT JAR", "Esperar el resultado de la validación y del generador local.", "fat_pipeline"),
            "building" or "packaging" => ("Compilación", "Verificar que el artefacto esté listo y conservar su recibo.", "building"),
            "publishing" or "drive_running" or "drive_publishing" or "ftps_running" or "ftps_publishing" or "deploying" =>
                ("Publicación", "Verificar los destinos y preparar el pase a QA.", "publishing"),
            _ => null
        };
        if (stage is not { } recorded || (recorded.Step is not ("developing" or "preparing_tests") &&
            (String(owner, "commit") is not { Length: 40 } commit || !commit.All(Uri.IsHexDigit))))
            return null;

        // The owner can retain the FAT start timestamp while the same delivery publishes its artifact.
        var stageStart = phaseStartedAt ?? (recorded.Step == "fat_pipeline" ? ownerStartedAt : null);
        return new(recorded.Phase, recorded.Pending, null, recorded.Step is "developing" or "preparing_tests" ? "Desarrollo" : Coordinator,
            observedAt, "Los checkpoints registran esta etapa para la tarjeta.",
            PhaseStartedAt: BelongsToEntry(stageStart, entry) ? stageStart : null,
            OperationalStep: recorded.Step);
    }

    private static Candidate? FromAssignedDevelopment(JsonElement outcome, JsonElement link, string cardId,
        DateTimeOffset? entry, string? actionId)
    {
        var at = Date(outcome, "observedAt");
        var handoff = Get(link, "intakeHandoff");
        var fingerprint = String(outcome, "intakeFingerprint");
        var thread = String(outcome, "threadId");
        var turn = String(outcome, "turnId");
        var pending = IntakeText(outcome, "nextAction", 400);
        if (entry is null || !BelongsToEntry(at, entry) || !IsTrelloId(actionId) ||
            String(outcome, "cardId") != cardId || String(outcome, "status") != "dispatched" ||
            String(outcome, "entryActionId") != actionId || String(handoff, "entryActionId") != actionId ||
            fingerprint is not { Length: 64 } || !fingerprint.All(Uri.IsHexDigit) ||
            String(handoff, "intakeFingerprint") != fingerprint || !Guid.TryParse(thread, out _) ||
            String(link, "threadId") != thread || String(handoff, "threadId") != thread ||
            !Guid.TryParse(turn, out _) || String(handoff, "turnId") != turn || pending is null)
            return null;

        return new("Desarrollo asignado", pending, null, "Desarrollo", at,
            "Los checkpoints confirman que la implementación se asignó al chat de la tarjeta.",
            OperationalStep: "developing");
    }

    private static Candidate? FromSourceIntegration(JsonElement cardLink, DateTimeOffset? entry)
    {
        var integration = Get(cardLink, "latestSourceIntegration");
        var at = Date(integration, "at");
        var branch = String(integration, "branch");
        var commit = String(integration, "commit");
        if (entry is null || !BelongsToEntry(at, entry) || branch is not { Length: > 0 and <= 120 } ||
            branch.Any(character => char.IsControl(character) || char.IsWhiteSpace(character)) ||
            commit is not { Length: 40 } || !commit.All(Uri.IsHexDigit) ||
            String(integration, "phase") != "source_pushed_artifact_pending")
            return null;

        return new("Código publicado · artefacto pendiente", "Verificar el artefacto y el pase a QA de esta corrección.", null,
            Coordinator, at, $"Los checkpoints registran el commit {commit[..9]} en {branch} para este ingreso.",
            PhaseStartedAt: at);
    }

    private static Candidate? FromCycle(JsonElement cycle, JsonElement owner, string cardId, DateTimeOffset? entry, bool active)
    {
        if (!Items(Get(cycle, "cardIds")).Any(item => item.ValueKind == JsonValueKind.String && item.GetString() == cardId))
            return null;
        var cycleId = String(cycle, "id");
        if (string.IsNullOrWhiteSpace(cycleId))
            return null;

        var qaReleasedAt = Date(cycle, "qaReleasedAt");
        var openedAt = Date(cycle, "openedAt");
        var actualOwner = String(owner, "cardId") == cardId && String(owner, "cycleId") == cycleId ? owner : default;
        var nativeValidation = Get(actualOwner, "nativeValidation");
        var nativeStartedAt = Date(nativeValidation, "startedAt");
        var at = active ? Latest(openedAt, qaReleasedAt, nativeStartedAt)
            : Latest(qaReleasedAt, Date(cycle, "completedAt"));
        if (!BelongsToEntry(at, entry) || active && !BelongsToEntry(openedAt, entry))
            return null;

        var phase = String(cycle, "phase");
        var uncertain = entry is null;
        // The launcher can start before the coordinator writes the cycle checkpoint.
        var nativeCommit = String(nativeValidation, "commit");
        var verifiedEarlyLaunch = entry is not null && BelongsToEntry(nativeStartedAt, entry) &&
            String(nativeValidation, "owner") == cycleId && Number(nativeValidation, "pid") is > 0 &&
            nativeCommit is { Length: 40 } && nativeCommit.All(Uri.IsHexDigit) && nativeCommit == String(actualOwner, "commit");
        Candidate candidate = phase switch
        {
            "developing" when active => new("Desarrollo en tanda", "Completar los cambios y las pruebas focales.", null,
                Coordinator, at, "La tarjeta integra una tanda de desarrollo.", IsUncertain: uncertain,
                PhaseStartedAt: openedAt, OperationalStep: "developing"),
            "validating" when active => new("Validación de la tanda", "Verificar el resultado de la validación y el artefacto aplicable.", null,
                Coordinator, at, "La última etapa registrada para esta tarjeta es validación.", IsUncertain: uncertain,
                PhaseStartedAt: BelongsToEntry(nativeStartedAt, openedAt) || verifiedEarlyLaunch ? nativeStartedAt : null,
                OperationalStep: verifiedEarlyLaunch ? "running_tests" : null),
            "publishing" when active => new("Publicación de la tanda", "Verificar los destinos y publicar la guía de QA.", null,
                Coordinator, at, "La última etapa registrada para esta tarjeta es publicación.", IsUncertain: uncertain,
                OperationalStep: "publishing"),
            "post-qa-installer" when active => FromQaClosure(cycle, cardId, at, uncertain, installer: true),
            "delivered" when !active => FromQaClosure(cycle, cardId, at, uncertain, installer: false),
            _ => new(null, "Conciliar la etapa registrada.", "El checkpoint contiene una etapa que el piloto no reconoce.",
                Coordinator, at, "La tarjeta figura en una tanda con una etapa sin interpretar.", IsUncertain: true)
        };
        return active ? candidate with { CycleOpenedAt = openedAt } : candidate;
    }

    private static Candidate FromQaClosure(JsonElement cycle, string cardId, DateTimeOffset? at, bool uncertain, bool installer)
    {
        var delivery = Items(Get(cycle, "receipts")).FirstOrDefault(row => String(row, "cardId") == cardId);
        var receipt = String(delivery, "receipt");
        if (!IsTrue(delivery, "qaVerified") || !IsTrue(delivery, "deliveryVerified") || receipt is null)
            return new("Cierre de tanda registrado", "Conciliar la entrega y el pase a QA de esta tarjeta.", null,
                Coordinator, at, "La tanda tiene un cierre registrado y falta su comprobante individual.", IsUncertain: true);

        return installer
            ? new("Pase a QA registrado · instalador posterior", "Completar y verificar los destinos pendientes del instalador.", null,
                Coordinator, at, "Ambos checkpoints registran el pase a QA individual y el instalador posterior.", new(receipt), uncertain)
            : new("Pase a QA registrado", "Ejecutar o registrar el QA funcional pendiente, si corresponde.", null,
                "QA", at, "Ambos checkpoints registran el cierre de entrega y el pase a QA individual.", new(receipt), uncertain);
    }

    private static Candidate? FromMobile(JsonElement cardLink, DateTimeOffset? entry)
    {
        if (cardLink.ValueKind != JsonValueKind.Object)
            return null;

        return cardLink.EnumerateObject()
            .Select(property => property.Value)
            .Where(value => String(value, "phase") is "pending" or "published" or "awaiting_mobile_decision" or
                "supplemental_qa_evidence_requested" or "PUBLISHED_WAITING_FOR_RESPONSE")
            .Select(value => MobileCandidate(value, entry))
            .OfType<Candidate>()
            .OrderByDescending(candidate => candidate.At)
            .FirstOrDefault();
    }

    private static Candidate? MobileCandidate(JsonElement question, DateTimeOffset? entry)
    {
        var at = Date(question, "publishedAt");
        var receipt = String(question, "receipt");
        var questionId = String(question, "questionId");
        var key = String(question, "key");
        var hash = String(question, "hash");
        var threadId = String(question, "threadId");
        var revision = Number(question, "revision");
        if (!BelongsToEntry(at, entry) || receipt is null || questionId is null || key is null || hash is null ||
            threadId is null || revision is not > 0)
            return null;

        return new("Consulta móvil registrada", "Verificar la revisión y el estado de la respuesta móvil.", null,
            Coordinator, at, "La tarea de esta tarjeta registra una consulta móvil asociada.",
            new(receipt, questionId, key, hash, threadId, revision), entry is null);
    }

    private static Candidate? FromQueue(JsonElement cycle, string cardId, DateTimeOffset? entry)
    {
        var item = Items(Get(cycle, "queue")).FirstOrDefault(row => String(row, "id") == cardId);
        var queuedAt = Date(item, "queuedAt");
        var at = Latest(queuedAt, Date(item, "observedAt"), Date(item, "updatedAt"), Date(item, "at"));
        if (!BelongsToEntry(at, entry))
            return null;

        if (IsTrue(item, "humanPaused"))
            return new("Pausa registrada", "Esperar la reanudación autorizada.", "Pausa explícita de esta tarjeta.",
                "Operador", at, "La cola registra una pausa de esta tarjeta.", IsUncertain: entry is null);
        return new("En cola", "Verificar si puede entrar en la próxima tanda.", null,
            Coordinator, at, "La cola registra esta entrada de la tarjeta.", IsUncertain: entry is null,
            PhaseStartedAt: BelongsToEntry(queuedAt, entry) ? queuedAt : null);
    }

    private static async Task<ReceiptProof> VerifyReceiptAsync(string root, string cardId, DateTimeOffset? enteredAt,
        Candidate candidate, CancellationToken ct)
    {
        var expected = candidate.Receipt!;
        try
        {
            var path = CheckedPath(root, expected.Path);
            var stamp = GetStamp(path);
            var receipt = await ReadJsonAsync(path, MaxReceiptBytes, ct);
            if (stamp != GetStamp(path))
                return new(false, "El recibo cambió durante la lectura.");

            if (expected.QuestionId is null)
            {
                var at = Latest(Date(receipt, "verifiedAt"), Date(receipt, "at"));
                var verified = String(receipt, "cardId") == cardId && BelongsToEntry(at, enteredAt) &&
                    String(receipt, "listId") is not null && String(receipt, "commentId") is not null &&
                    (IsTrue(receipt, "verified") || IsTrue(receipt, "qaVerified") && IsTrue(receipt, "deliveryVerified"));
                return verified
                    ? new(true, "El recibo local acredita el pase a QA de la tarjeta.", at)
                    : new(false, "El recibo local carece de confirmación inequívoca del pase a QA de esta tarjeta.");
            }

            return VerifyMobile(receipt, candidate, expected);
        }
        catch (Exception ex) when (IsReadFailure(ex))
        {
            return new(false, "El recibo no está disponible dentro de la carpeta de estado autorizada.");
        }
    }

    private static ReceiptProof VerifyMobile(JsonElement receipt, Candidate candidate, ReceiptIdentity expected)
    {
        var question = Get(receipt, "question");
        var result = Get(receipt, "result");
        if (String(receipt, "id") != expected.QuestionId || String(receipt, "hash") != expected.Hash ||
            String(question, "key") != expected.Key || String(question, "threadId") != expected.ThreadId ||
            Number(question, "revision") != expected.Revision || String(result, "id") != expected.QuestionId ||
            String(result, "hash") != expected.Hash || String(result, "key") != expected.Key ||
            String(result, "threadId") != expected.ThreadId || Number(result, "revision") != expected.Revision ||
            Number(result, "currentRevision") != expected.Revision)
            return new(false, "La revisión del recibo móvil difiere del checkpoint.");

        var answeredAt = Date(result, "answeredAt");
        var validAnswer = answeredAt is not null && String(Get(result, "answer"), "decision") is "approve" or "request_changes";
        var at = Latest(answeredAt, Date(receipt, "publishedAt"), candidate.At);
        var receiptPhase = String(receipt, "phase");
        return (receiptPhase, String(result, "state")) switch
        {
            ("published", "pending") => new(true, "La última lectura local de la revisión registró una respuesta pendiente.", at,
                candidate with { Phase = "Respuesta móvil pendiente", Pending = "Responder en la bandeja móvil.",
                    Blocker = "La revisión espera respuesta del operador.", Owner = "Operador", At = at, PhaseStartedAt = candidate.At }),
            ("answered" or "consumed", "answered") when validAnswer => new(true, "El recibo local registra una respuesta en esta revisión.", at,
                candidate with { Phase = "Respuesta móvil registrada", At = at,
                    Pending = receiptPhase == "consumed"
                        ? "El coordinador ya tomó la respuesta. Verificar el siguiente paso."
                        : "Conciliar la respuesta antes de continuar.",
                    PhaseStartedAt = BelongsToEntry(answeredAt, candidate.At) ? answeredAt : null }),
            _ => new(false, "El estado del recibo móvil requiere verificación con la bandeja.", at)
        };
    }

    private static string CheckedPath(string root, string requestedPath)
    {
        var path = Path.GetFullPath(requestedPath, root);
        var relative = Path.GetRelativePath(root, path);
        if (relative == "." || relative == ".." || Path.IsPathRooted(relative) ||
            relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) ||
            !Path.GetExtension(path).Equals(".json", StringComparison.OrdinalIgnoreCase))
            throw new IOException("Path is outside the JSON state directory.");

        var directory = root;
        RequireRegularPath(directory);
        foreach (var part in relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
        {
            directory = Path.Combine(directory, part);
            RequireRegularPath(directory);
        }
        return path;
    }

    private static void RequireRegularPath(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("State path contains a reparse point.");
    }

    private static async Task<JsonElement> ReadJsonAsync(string path, int maxBytes, CancellationToken ct)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete,
            bufferSize: 64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        if (stream.Length is 0 || stream.Length > maxBytes)
            throw new IOException("State file size is outside bounds.");

        // Some legacy checkpoint writers use a UTF-8 byte-order mark.
        var prefix = new byte[3];
        var count = await stream.ReadAtLeastAsync(prefix, prefix.Length, false, ct);
        if (count != 3 || prefix[0] != 0xEF || prefix[1] != 0xBB || prefix[2] != 0xBF)
            stream.Position = 0;
        var json = await JsonSerializer.DeserializeAsync<JsonElement>(stream, new JsonSerializerOptions { MaxDepth = 128 }, ct);
        if (json.ValueKind != JsonValueKind.Object)
            throw new JsonException("State file is not a JSON object.");
        return json;
    }

    private static Stamp GetStamp(string path)
    {
        var file = new FileInfo(path);
        return new(file.Length, file.LastWriteTimeUtc);
    }

    private static bool IsReadFailure(Exception exception) => exception is IOException or UnauthorizedAccessException or
        ArgumentException or NotSupportedException or JsonException or System.Security.SecurityException;

    private static CoordinatorReading Uncertain(string reason) => new(null, null, null, null, null,
        [new ObservationEvidence(Source, reason, null)], true);

    private static JsonElement Get(JsonElement element, string property) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(property, out var value) ? value : default;

    private static string? String(JsonElement element, string property) =>
        Get(element, property) is { ValueKind: JsonValueKind.String } value ? value.GetString() : null;

    private static int? Number(JsonElement element, string property) =>
        Get(element, property) is { ValueKind: JsonValueKind.Number } value && value.TryGetInt32(out var result) ? result : null;

    private static bool IsTrue(JsonElement element, string property) => Get(element, property).ValueKind == JsonValueKind.True;

    private static IEnumerable<JsonElement> Items(JsonElement element) => element.ValueKind == JsonValueKind.Array
        ? element.EnumerateArray() : [];

    private static DateTimeOffset? Date(JsonElement item, string property) =>
        DateTimeOffset.TryParse(String(item, property), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) ? at : null;

    private static DateTimeOffset? Latest(params DateTimeOffset?[] dates) => dates.Max();

    private static bool BelongsToEntry(DateTimeOffset? observed, DateTimeOffset? entry) =>
        observed is not null && (entry is null || observed >= entry);

    private sealed record ReceiptIdentity(string Path, string? QuestionId = null, string? Key = null, string? Hash = null,
        string? ThreadId = null, int? Revision = null);

    private sealed record Candidate(string? Phase, string Pending, string? Blocker, string Owner, DateTimeOffset? At,
        string Summary, ReceiptIdentity? Receipt = null, bool IsUncertain = false,
        DateTimeOffset? PhaseStartedAt = null, DateTimeOffset? CycleOpenedAt = null, string? OperationalStep = null);

    private sealed record ReceiptProof(bool Verified, string Summary, DateTimeOffset? At = null, Candidate? Changes = null);
    private sealed record Stamp(long Length, DateTime LastWriteUtc);
    private sealed record Snapshot(JsonElement Primary, JsonElement Mirror, Stamp PrimaryStamp, Stamp MirrorStamp);
}
