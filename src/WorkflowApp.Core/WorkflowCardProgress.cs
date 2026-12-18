namespace WorkflowApp.Core;

public sealed class WorkflowCardProgress
{
    internal WorkflowCardProgress(string label, string tone, int? confirmedSteps)
    {
        Label = label;
        Tone = tone;
        ConfirmedSteps = confirmedSteps;
    }

    public string Label { get; }
    public string Tone { get; }
    internal int? ConfirmedSteps { get; }
    public int CompletedSteps => ConfirmedSteps.GetValueOrDefault();
    public int TotalSteps => 7;
    public int? Percent => ConfirmedSteps is { } completed ? (completed * 100 + TotalSteps / 2) / TotalSteps : null;
}

public static class WorkflowProgress
{
    // Hitos de la iteración: ingreso, definición, código, preparación de pruebas,
    // ejecución aprobada, artefacto listo para publicar y pase a QA.
    public static WorkflowCardProgress Describe(CardObservation card, bool refreshFailed = false)
    {
        if (card.IsStale || refreshFailed || card.CoordinatorUncertain)
            return Unconfirmed();

        var observed = FromOperationalStep(card.OperationalStep);
        return card.Phase switch
        {
            "Pase a QA registrado · instalador posterior" => new("En QA · Instalador pendiente", "Qa", 7),
            "Pase a QA registrado" or "Pase a QA verificado" => new("Entregada a QA", "Finished", 7),
            "Pausa registrada" => new("Pausada", "Paused", observed?.ConfirmedSteps),
            "Respuesta móvil pendiente" => new("Espera tu aprobación", "Approval", 1),
            "Correctivo local preparado" when !string.IsNullOrWhiteSpace(card.Blocker) => new("Bloqueada · Entrega", "Blocked", 3),
            "Propuesta local preparada" when !string.IsNullOrWhiteSpace(card.Blocker) => new("Bloqueada · Revisión", "Blocked", 1),
            "Ingreso bloqueado" => new("Bloqueada", "Blocked", observed?.ConfirmedSteps ?? 1),
            _ when !string.IsNullOrWhiteSpace(card.Blocker) => new("Bloqueada", "Blocked", observed?.ConfirmedSteps),
            _ => observed ?? FromRecordedPhase(card.Phase)
        };
    }

    private static WorkflowCardProgress? FromOperationalStep(string? step) => step switch
    {
        "developing" => new("Desarrollo", "Development", 2),
        "preparing_tests" => new("Testing", "TestPreparation", 3),
        "running_tests" => new("Testing QA", "Testing", 4),
        "fat_pipeline" => new("Compilando", "Building", 4),
        "building" => new("Compilando", "Building", 5),
        "publishing" => new("Desplegando", "Publishing", 6),
        "diagnosing_qa" => new("Diagnóstico de QA", "Testing", 1),
        "qa" => new("En QA", "Qa", 7),
        "qa_review" => new("En QA", "Qa", null),
        _ => null
    };

    private static WorkflowCardProgress FromRecordedPhase(string phase) => phase switch
    {
        "Desarrollo en tanda" => new("Desarrollo", "Development", 2),
        "Validación de la tanda" => new("Validación", "Testing", 3),
        "Publicación de la tanda" => new("Desplegando", "Publishing", 6),
        "Verificación de entrega" => new("Verificando entrega", "Testing", 3),
        "Diagnóstico registrado" => new("Diagnóstico registrado", "Waiting", 1),
        "Enviando propuesta" => new("Enviando propuesta", "Waiting", 1),
        "Propuesta aprobada" => new("Propuesta aprobada", "Waiting", 2),
        "Cambios solicitados" => new("Cambios solicitados", "Waiting", 1),
        "Código publicado · artefacto pendiente" => new("Pendiente de entrega", "Waiting", 3),
        "Consulta móvil registrada" => new("Consulta registrada", "Approval", 1),
        "Propuesta local preparada" => new("Propuesta preparada", "Waiting", 1),
        "Correctivo local preparado" => new("Listo para validar", "Waiting", 3),
        "Respuesta móvil registrada" => new("Respuesta registrada", "Waiting", 1),
        "Admisión registrada" => new("Admitida", "Queued", 1),
        "En cola" => new("En cola", "Queued", 1),
        "Espera de rama" => new("En espera · Rama", "Waiting", 1),
        "Espera de publicación" => new("En espera · Publicación", "Waiting", 1),
        "Cierre de tanda registrado" => new("Pase a QA por verificar", "Waiting", null),
        "Fuera de Desarrollo" => new("Fuera de Desarrollo", "Unknown", null),
        _ => Unconfirmed()
    };

    private static WorkflowCardProgress Unconfirmed() => new("Por confirmar", "Unknown", null);
}
