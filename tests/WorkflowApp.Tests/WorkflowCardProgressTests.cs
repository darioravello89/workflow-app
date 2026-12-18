using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class WorkflowCardProgressTests
{
    [Theory]
    [InlineData("developing", "Desarrollo", "Development", 2, 29)]
    [InlineData("preparing_tests", "Testing", "TestPreparation", 3, 43)]
    [InlineData("running_tests", "Testing QA", "Testing", 4, 57)]
    [InlineData("fat_pipeline", "Compilando", "Building", 4, 57)]
    [InlineData("building", "Compilando", "Building", 5, 71)]
    [InlineData("publishing", "Desplegando", "Publishing", 6, 86)]
    [InlineData("qa", "En QA", "Qa", 7, 100)]
    public void UsesConfirmedMilestonesForSpecificOperationalStates(
        string step, string label, string tone, int completed, int percent)
    {
        var progress = WorkflowProgress.Describe(Card() with { OperationalStep = step });

        Assert.Equal(label, progress.Label);
        Assert.Equal(tone, progress.Tone);
        Assert.Equal(completed, progress.CompletedSteps);
        Assert.Equal(7, progress.TotalSteps);
        Assert.Equal(percent, progress.Percent);
    }

    [Theory]
    [InlineData("En cola", "En cola", "Queued", 14)]
    [InlineData("Espera de rama", "En espera · Rama", "Waiting", 14)]
    [InlineData("Espera de publicación", "En espera · Publicación", "Waiting", 14)]
    [InlineData("Respuesta móvil pendiente", "Espera tu aprobación", "Approval", 14)]
    [InlineData("Desarrollo en tanda", "Desarrollo", "Development", 29)]
    [InlineData("Código publicado · artefacto pendiente", "Pendiente de entrega", "Waiting", 43)]
    [InlineData("Validación de la tanda", "Validación", "Testing", 43)]
    [InlineData("Publicación de la tanda", "Desplegando", "Publishing", 86)]
    [InlineData("Pase a QA verificado", "Entregada a QA", "Finished", 100)]
    [InlineData("Pase a QA registrado · instalador posterior", "En QA · Instalador pendiente", "Qa", 100)]
    public void ExistingObservationsKeepAConservativePresentation(
        string phase, string label, string tone, int percent)
    {
        var progress = WorkflowProgress.Describe(Card() with { Phase = phase });

        Assert.Equal(label, progress.Label);
        Assert.Equal(tone, progress.Tone);
        Assert.Equal(percent, progress.Percent);
    }

    [Fact]
    public void QaEvidenceRequestDoesNotClaimThatADeliveryWasVerified()
    {
        var progress = WorkflowProgress.Describe(Card() with { OperationalStep = "qa_review", IsInLane = false });

        Assert.Equal("En QA", progress.Label);
        Assert.Equal("Qa", progress.Tone);
        Assert.Null(progress.Percent);
    }

    [Theory]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    [InlineData(false, false, true)]
    public void DoesNotPresentStaleOrUncertainEstimate(bool stale, bool uncertain, bool refreshFailed)
    {
        var card = Card() with { OperationalStep = "qa", IsStale = stale, CoordinatorUncertain = uncertain };
        var progress = WorkflowProgress.Describe(card, refreshFailed);

        Assert.Equal("Por confirmar", progress.Label);
        Assert.Null(progress.Percent);
        Assert.Equal(0, progress.CompletedSteps);
    }

    [Fact]
    public void ShowsAnExplicitBlockerWithoutDiscardingTheLastVerifiedStep()
    {
        var progress = WorkflowProgress.Describe(Card() with { OperationalStep = "publishing", Blocker = "Drive sin sesión" });

        Assert.Equal("Bloqueada", progress.Label);
        Assert.Equal("Blocked", progress.Tone);
        Assert.Equal(86, progress.Percent);
    }

    [Fact]
    public void PausingWithoutVerifiableMilestonesDoesNotShowZeroPercent()
    {
        var progress = WorkflowProgress.Describe(Card() with { Phase = "Pausa registrada", OperationalStep = "qa_review" });

        Assert.Equal("Pausada", progress.Label);
        Assert.Null(progress.Percent);
    }

    [Fact]
    public void SeeingACardInDevelopmentDoesNotEstablishThatWorkHasStarted()
    {
        var progress = WorkflowProgress.Describe(Card());

        Assert.Equal("Por confirmar", progress.Label);
        Assert.Null(progress.Percent);
    }

    private static CardObservation Card() => new(
        "card", "Tarjeta", "abcd1234", "entry", DateTimeOffset.UnixEpoch, EntryKind.FirstIteration,
        true, false, false, "Desarrollo", "", null, null, DateTimeOffset.UnixEpoch, []);
}
