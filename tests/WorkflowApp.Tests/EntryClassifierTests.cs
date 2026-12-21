using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public class EntryClassifierTests
{
    private const string Dev = "dev";
    private const string Qa = "qa";
    private static readonly TrelloCard Card = new("card", "Prueba", "example", Dev, "board", null);
    private static readonly EntryClassifier Classifier = new(Dev, [Qa]);

    [Fact]
    public void ReplayWithLaterQaHistoryUsesEvidenceAtEachAdmission()
    {
        TrelloAction[] history = [Event(1, "createCard", to: "intake"), Event(2, "updateCard", "intake", Dev),
            Event(3, "commentCard", text: "```text\nQA Manual — Iteración 1\nNovedades para verificar\n```"),
            Event(4, "updateCard", Dev, Qa), Event(5, "commentCard", text: "**QA 1**\nE1.1 FAIL"),
            Event(6, "updateCard", Qa, Dev), Event(7, "commentCard", text: "QA Manual — Iteración 2"),
            Event(8, "updateCard", Dev, Qa)];

        var initial = Classifier.Classify(Card, history, "action-2");
        var correction = Classifier.Classify(Card, history, "action-6");

        Assert.Equal(EntryKind.FirstIteration, initial.Kind);
        Assert.Equal(EntryKind.QaCorrection, correction.Kind);
        Assert.Null(initial.QaFeedback);
        Assert.Contains("E1.1 FAIL", correction.QaFeedback);
        Assert.True(correction.FeedbackResolved);
        Assert.Contains(correction.Evidence, item => item.Url?.EndsWith("action-action-5") == true);
        Assert.DoesNotContain(initial.Evidence, item => item.Url?.EndsWith("action-action-5") == true);
    }

    [Fact]
    public void UnnumberedQaFeedbackWithoutManagedBaselineIsDiagnostic()
    {
        TrelloAction[] history = [Event(1, "createCard", to: Dev), Event(2, "updateCard", Dev, Qa),
            Event(3, "commentCard", text: "**QA – Resultado de la consulta**\nSe adjunta la evidencia."),
            Event(4, "updateCard", Qa, Dev)];

        var result = Classifier.Classify(Card, history);

        Assert.Equal(EntryKind.QaDiagnostic, result.Kind);
        Assert.False(result.FeedbackResolved);
        Assert.Equal("action-4", result.AdmissionId);
        Assert.Contains(result.Evidence, item => item.Url?.EndsWith("action-action-3") == true);
    }

    [Fact]
    public void MissingCreationAndManagedGuideAloneNeverImplyFirstIterationOrCorrection()
    {
        var result = Classifier.Classify(Card,
            [Event(2, "commentCard", text: "QA Manual — Iteración 1"), Event(3, "updateCard", "intake", Dev)]);

        Assert.Equal(EntryKind.NeedsReview, result.Kind);
    }

    [Fact]
    public void FeedbackAfterQaMoveRefinesCurrentReadingWithoutRewritingHistoricalReplay()
    {
        TrelloAction[] history = [Event(1, "createCard", to: Dev), Event(2, "updateCard", Dev, Qa),
            Event(3, "updateCard", Qa, Dev), Event(4, "commentCard", text: "QA 2\nE1.1 FAIL")];

        var current = Classifier.Classify(Card, history);
        var replay = Classifier.Classify(Card, history, "action-3", asOfEntry: true);
        Assert.Equal(EntryKind.QaCorrection, current.Kind);
        Assert.Contains("E1.1 FAIL", current.QaFeedback);
        Assert.Equal(EntryKind.QaDiagnostic, replay.Kind);
        Assert.Null(replay.QaFeedback);
        Assert.Equal(EntryKind.FirstIteration, Classifier.Classify(Card, history, "action-1", asOfEntry: true).Kind);
    }

    [Fact]
    public void PassedQaWithoutOutstandingErrorsIsNotACorrection()
    {
        TrelloAction[] history = [Event(1, "createCard", to: Dev), Event(2, "updateCard", Dev, Qa),
            Event(3, "commentCard", text: "QA 2 · PASS. Sin errores ni pendientes."), Event(4, "updateCard", Qa, Dev)];
        Assert.Equal(EntryKind.QaDiagnostic, Classifier.Classify(Card, history).Kind);
    }

    [Fact]
    public void NumberedQaWithConcreteReconciliationIssueIsACorrection()
    {
        TrelloAction[] history = [Event(1, "createCard", to: Dev), Event(2, "updateCard", Dev, Qa),
            Event(3, "commentCard", text: "## QA 2\nSe observa una inconsistencia. El desglose de IVA no concilia."),
            Event(4, "updateCard", Qa, Dev)];

        Assert.Equal(EntryKind.QaCorrection, Classifier.Classify(Card, history).Kind);
    }

    [Theory]
    [InlineData(false, "qa_review", false)]
    [InlineData(true, "qa", true)]
    public void QaLaneWithoutManagedDeliveryDoesNotConfirmCompletion(bool publishedGuide, string step, bool complete)
    {
        TrelloAction[] history = [Event(1, "createCard", to: Dev),
            Event(2, "commentCard", text: publishedGuide ? "QA Manual — Iteración 1" : "QA, confirmar versión"),
            Event(3, "updateCard", Dev, Qa)];

        var observation = Classifier.Classify(Card with { ListId = Qa }, history);

        Assert.Equal(step, observation.OperationalStep);
        Assert.Equal(complete, observation.FeedbackResolved);
        Assert.Equal("QA", observation.Owner);
    }

    private static TrelloAction Event(int step, string type, string? from = null, string? to = null, string? text = null) =>
        new($"action-{step}", Card.Id, type, DateTimeOffset.UnixEpoch.AddMinutes(step), from, to, text);
}
