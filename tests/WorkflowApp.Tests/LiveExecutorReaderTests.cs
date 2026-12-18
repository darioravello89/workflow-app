using System.Text.Json;
using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class LiveExecutorReaderTests
{
    [Theory]
    [InlineData("diagnosing", null, "Diagnóstico de QA", "Ejecutor de Workflow App", "diagnosing_qa")]
    [InlineData("diagnosed", "Desarrollo", "Diagnóstico registrado", "Desarrollo", null)]
    [InlineData("waiting", "QA", "Ingreso bloqueado", "QA", null)]
    public async Task ReadsDiagnosticStateAndVerifiedOwner(string phase, string? responsible, string title,
        string owner, string? step)
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase,
                    responsible, next = "Contrastá el informe de QA.", updatedAt = now.AddSeconds(-5) } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);
            Assert.Equal(title, current.Phase);
            Assert.Equal(owner, current.Owner);
            Assert.Equal(step, current.OperationalStep);
            Assert.Equal("Contrastá el informe de QA.", current.Pending);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData("waiting", "El checkout de esta rama está reservado por la tarjeta #25404.", "Espera de rama", false)]
    [InlineData("waiting", "El checkout de esta rama está reservado por otra tarjeta, fuera de Desarrollo.", "Espera de rama", false)]
    [InlineData("waiting", "Esta devolución espera el cierre de la publicación anterior.", "Espera de publicación", false)]
    [InlineData("waiting", "La entrega vinculada todavía tiene pasos de publicación pendientes.", "Espera de publicación", false)]
    [InlineData("waiting", "El checkout de esta rama aún no está identificado.", "Ingreso bloqueado", true)]
    [InlineData("retry_wait", "No se pudo verificar la rama.", "Ingreso bloqueado", true)]
    public async Task DistinguishesResourceWaitsFromFailures(string runnerPhase, string reason, string phase, bool blocked)
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            const string next = "Workflow App vuelve a comprobar este ingreso.";
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase = runnerPhase, reason, next } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);

            Assert.Equal(phase, current.Phase);
            Assert.Equal(blocked ? reason : null, current.Blocker);
            Assert.Equal(blocked ? next : reason + " " + next, current.Pending);
            Assert.Equal(reason, Assert.Single(current.Evidence).Summary);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public async Task IdentifiesTheDeliveryBlockerOfAnAlreadyPreparedCorrection()
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                publicationAuthorized = false,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase = "prepared" } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);
            Assert.Equal("Correctivo local preparado", current.Phase);
            Assert.Equal("Falta verificar el plan de entrega de esta tarjeta.", current.Blocker);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData("delivery-checking", "Verificación de entrega", null)]
    [InlineData("delivery-testing", "Validación de XPortal", null)]
    [InlineData("delivery-chrome", "Correctivo local preparado", "Falta la revisión de Drive en Chrome Dario.")]
    public async Task ReadsTheCurrentDeliveryStep(string runnerPhase, string expectedPhase, string? reason)
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase = runnerPhase, reason } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);
            Assert.Equal(expectedPhase, current.Phase);
            Assert.Equal(reason, current.Blocker);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData("approval_sending", "Enviando propuesta", "Ejecutor de Workflow App", null)]
    [InlineData("approval_pending", "Respuesta móvil pendiente", "Operador", null)]
    [InlineData("approval_approved", "Propuesta aprobada", "Ejecutor de Workflow App", null)]
    [InlineData("approval_changes", "Cambios solicitados", "Ejecutor de Workflow App", null)]
    [InlineData("approval_blocked", "Propuesta local preparada", "Ejecutor de Workflow App", "Falta verificar la publicación.")]
    public async Task ReadsApprovalWorkflowPhase(string runnerPhase, string expectedPhase, string expectedOwner,
        string? expectedBlocker)
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            var updatedAt = now.AddSeconds(-5);
            const string next = "Siguiente paso de esta revisión.";
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase = runnerPhase,
                    reason = expectedBlocker, next, updatedAt } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);
            Assert.Equal(expectedPhase, current.Phase);
            Assert.Equal(expectedOwner, current.Owner);
            Assert.Equal(expectedBlocker, current.Blocker);
            Assert.Equal(next, current.Pending);
            Assert.Equal(updatedAt, current.PhaseStartedAt);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData("current-entry", 0, "Diagnóstico de QA")]
    [InlineData("previous-entry", 0, "Historial")]
    [InlineData("current-entry", -10, "Historial")]
    public async Task ReadsOnlyAFreshExecutorRecordForTheCurrentAdmission(string storedAction, int heartbeatOffset, string phase)
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            var enteredAt = now.AddMinutes(-12);
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now.AddMinutes(heartbeatOffset),
                cards = new[] { new { cardId = "fixture", entryActionId = storedAction, phase = "adopting",
                    reason = "La tarea ya asignada sigue en curso.", updatedAt = now.AddMinutes(-1) } }
            }));
            var reader = new LiveExecutorReader(path, new History());
            var current = await reader.ReadAsync("fixture", enteredAt, "current-entry", default);
            Assert.Equal(phase, current.Phase);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public async Task ReadsRecordedPauseAndPreservesItsDetails()
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            var updatedAt = now.AddSeconds(-5);
            const string reason = "Pausa explícita en Trello.";
            const string next = "Quitar la etiqueta Pausa Workflow para reanudar.";
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase = "paused",
                    reason, next, responsible = "Operador", updatedAt, operationalStep = "developing" } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);
            Assert.Equal("Pausa registrada", current.Phase);
            Assert.Equal(reason, current.Blocker);
            Assert.Equal(next, current.Pending);
            Assert.Equal("Operador", current.Owner);
            Assert.Equal(updatedAt, current.PhaseStartedAt);
            Assert.Equal("developing", current.OperationalStep);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public async Task PreservesAnExtendedBlockReasonAndNextStep()
    {
        var path = Path.GetTempFileName();
        try
        {
            var now = DateTimeOffset.UtcNow;
            var reason = string.Concat(Enumerable.Repeat("Falta verificar el resultado con QA. ", 24)).TrimEnd();
            var next = string.Concat(Enumerable.Repeat("Confirmar la revisión y los datos del caso. ", 23)).TrimEnd();
            await File.WriteAllTextAsync(path, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now,
                cards = new[] { new { cardId = "fixture", entryActionId = "current-entry", phase = "blocked", reason, next } }
            }));
            var current = await new LiveExecutorReader(path, new History()).ReadAsync("fixture", now.AddMinutes(-1),
                "current-entry", default);
            Assert.Equal(reason, current.Blocker);
            Assert.Equal(next, current.Pending);
        }
        finally { File.Delete(path); }
    }

    private sealed class History : ICoordinatorReader
    {
        public Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, CancellationToken ct) =>
            Task.FromResult(new CoordinatorReading("Historial", null, null, null, null, []));
    }
}
