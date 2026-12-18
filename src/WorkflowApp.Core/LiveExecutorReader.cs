using System.Text.Json;
using System.Text.RegularExpressions;

namespace WorkflowApp.Core;

public sealed class LiveExecutorReader(string statusPath, ICoordinatorReader history) : ICoordinatorReader
{
    private static readonly TimeSpan StatusMaxAge = TimeSpan.FromMinutes(3);
    private const int MaxStageDetailLength = 2_000;

    public Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, CancellationToken ct) =>
        ReadAsync(cardId, enteredAt, null, ct);

    public async Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, string? entryActionId,
        CancellationToken ct)
    {
        var live = enteredAt is { } admission && entryActionId is not null
            ? await TryReadAsync(cardId, admission, entryActionId, ct).ConfigureAwait(false) : null;
        return live ?? await history.ReadAsync(cardId, enteredAt, entryActionId, ct).ConfigureAwait(false);
    }

    private async Task<CoordinatorReading?> TryReadAsync(string cardId, DateTimeOffset enteredAt, string action, CancellationToken ct)
    {
        try
        {
            using var stream = new FileStream(statusPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete,
                bufferSize: 4096, useAsync: true);
            if (stream.Length > 1024 * 1024) return null;
            using var document = await JsonDocument.ParseAsync(stream, cancellationToken: ct).ConfigureAwait(false);
            var root = document.RootElement;
            var now = DateTimeOffset.UtcNow;
            if (root.GetProperty("schemaVersion").GetInt32() != 1 ||
                !root.GetProperty("heartbeatAt").TryGetDateTimeOffset(out var at) ||
                at < enteredAt || at < now - StatusMaxAge || at > now) return null;

            var matching = root.GetProperty("cards").EnumerateArray().Where(row =>
                Text(row, "cardId") == cardId && Text(row, "entryActionId") == action).Take(2).ToArray();
            if (matching.Length != 1) return null;
            var card = matching[0];
            var owner = Text(card, "responsible") switch
            {
                "Desarrollo" => "Desarrollo",
                "QA" => "QA",
                _ => "Ejecutor de Workflow App"
            };
            var reason = Text(card, "reason", MaxStageDetailLength);
            reason = reason switch
            {
                "WORKER_CHECKOUT_DIRTY" => "El checkout tiene cambios de otra operación.",
                "WORKER_UPSTREAM_CHANGED" => "La rama local y el remoto registran revisiones distintas.",
                "WORKER_SCOPE_UNVERIFIED" => "Falta verificar el alcance de la tarjeta o la devolución.",
                _ when reason?.StartsWith("LIVE_", StringComparison.Ordinal) == true ||
                    reason?.StartsWith("WORKER_", StringComparison.Ordinal) == true =>
                        "No se pudo verificar la rama o el entorno de ejecución local.",
                _ => reason,
            };
            var next = Text(card, "next", MaxStageDetailLength);
            var evidence = new ObservationEvidence("Ejecutor de Workflow App", reason ?? "Estado local comprobado.", at);
            var stageAt = card.TryGetProperty("updatedAt", out var time) && time.TryGetDateTimeOffset(out var stage) &&
                stage >= enteredAt && stage <= at ? stage : (DateTimeOffset?)null;
            var deliveryEnabled = root.TryGetProperty("publicationAuthorized", out var authority) &&
                authority.ValueKind == JsonValueKind.True;
            return Text(card, "phase") switch
            {
                "adopting" when reason == "La tarea ya asignada sigue en curso." =>
                    new("Diagnóstico de QA", next, null, "Trabajo en curso de la tarjeta", at, [evidence],
                        OperationalStep: "diagnosing_qa"),
                "running" => new("Desarrollo local", next, null, owner, at, [evidence],
                    PhaseStartedAt: stageAt, OperationalStep: "developing"),
                "diagnosing" => new("Diagnóstico de QA", next, null, owner, at, [evidence],
                    PhaseStartedAt: stageAt, OperationalStep: "diagnosing_qa"),
                "diagnosed" => new("Diagnóstico registrado", next, null, owner, at, [evidence], PhaseStartedAt: stageAt),
                "prepared" => new("Correctivo local preparado",
                    deliveryEnabled ? next : "Registrar el commit, los destinos y el pase a QA de esta revisión.",
                    deliveryEnabled ? null : "Falta verificar el plan de entrega de esta tarjeta.", owner, at, [evidence]),
                "approval_wait" => new("Propuesta local preparada", next,
                    "Falta registrar la propuesta en la bandeja de aprobaciones.", owner, at, [evidence]),
                "approval_sending" => new("Enviando propuesta", next ?? "Verificar la publicación en la bandeja móvil.",
                    null, owner, at, [evidence], PhaseStartedAt: stageAt),
                "approval_pending" => new("Respuesta móvil pendiente", next ?? "Responder en la bandeja móvil.",
                    null, "Operador", at, [evidence], PhaseStartedAt: stageAt),
                "approval_approved" => new("Propuesta aprobada", next ?? "Preparar la implementación de la revisión aprobada.",
                    null, owner, at, [evidence], PhaseStartedAt: stageAt),
                "approval_changes" => new("Cambios solicitados", next ?? "Preparar una nueva revisión de la propuesta.",
                    null, owner, at, [evidence], PhaseStartedAt: stageAt),
                "approval_blocked" => new("Propuesta local preparada", next ?? "Verificar la publicación de la propuesta.",
                    reason ?? "No se pudo verificar la propuesta en la bandeja móvil.", owner, at, [evidence],
                    PhaseStartedAt: stageAt),
                "delivery-checking" => new("Verificación de entrega", next, null, owner, at, [evidence]),
                "delivery-building" => new("Compilación de entrega", next, null, owner, at, [evidence],
                    PhaseStartedAt: stageAt, OperationalStep: "fat_pipeline"),
                "delivery-testing" => new("Validación de XPortal", next, null, owner, at, [evidence],
                    PhaseStartedAt: stageAt, OperationalStep: "running_tests"),
                "delivery-publishing" => new("Publicación de la tanda", next, null, owner, at, [evidence],
                    OperationalStep: "publishing"),
                "delivery-chrome" or "delivery-build" or "delivery-blocked" =>
                    new("Correctivo local preparado", next, reason ?? "Falta verificar esta entrega.", owner, at, [evidence]),
                "post-qa-installer" => new("Pase a QA registrado · instalador posterior", next, null, owner, at, [evidence]),
                "delivered" => new("Pase a QA verificado", next, null, "QA", at, [evidence]),
                "paused" => new("Pausa registrada", next ?? "Esperar la reanudación autorizada.",
                    reason ?? "Pausa explícita de esta tarjeta.", Text(card, "responsible") ?? "Operador", at, [evidence],
                    PhaseStartedAt: stageAt, OperationalStep: Text(card, "operationalStep")),
                "waiting" when IsBranchWait(reason) =>
                    new("Espera de rama", next is null ? reason : $"{reason} {next}", null, owner, at, [evidence]),
                "waiting" when reason is "Esta devolución espera el cierre de la publicación anterior." or
                    "La entrega vinculada todavía tiene pasos de publicación pendientes." =>
                    new("Espera de publicación", next is null ? reason : $"{reason} {next}", null, owner, at, [evidence]),
                "waiting" or "retry_wait" or "blocked" or "uncertain" or "adopting" =>
                    new("Ingreso bloqueado", next, reason ?? "Falta verificar el trabajo local.", owner, at, [evidence]),
                "queued" => new("En cola", next ?? "Asignar el próximo paso comprobado.", Text(root, "authorityWarning"),
                    owner, at, [evidence]),
                _ => null
            };
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or
            InvalidOperationException or KeyNotFoundException or FormatException)
        {
            return null;
        }
    }

    internal static bool IsBranchWait(string? reason) => reason is not null &&
        Regex.IsMatch(reason, @"\AEl checkout de esta rama está reservado por (la tarjeta #[0-9]{4,9}|otra tarjeta)(, fuera de Desarrollo)?\.\z");

    private static string? Text(JsonElement row, string name, int maximumLength = 500) =>
        row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String &&
        value.GetString() is { Length: > 0 } text && text.Length <= maximumLength && !text.Any(char.IsControl) ? text : null;
}
