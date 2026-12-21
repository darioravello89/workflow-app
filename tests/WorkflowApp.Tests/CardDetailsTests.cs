using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class CardDetailsTests
{
    private static readonly TrelloCard Card = new("card", "Prueba", "Abc12345", "dev", "board", null);
    private static readonly TrelloAction Created = new("entry", Card.Id, "createCard", DateTimeOffset.UnixEpoch, null, "dev", null);

    [Theory]
    [InlineData("v189", "189")]
    [InlineData("189-lts", "189 LTS")]
    [InlineData("v190", "190")]
    [InlineData("XPortal", null)]
    [InlineData("Urgente 189", null)]
    public void UsesOnlyKnownVersionLabels(string label, string? version)
    {
        var card = Card with { Labels = [new("label", label)] };
        Assert.Equal(version, new EntryClassifier("dev", []).Classify(card, [Created]).XGestionVersion);
    }

    [Fact]
    public void UsesExplicitRoutesAndDoesNotGuessFromConflictingLabels()
    {
        var card = Card with { Labels = [new("a", "v190"), new("b", "189-LTS")] };
        Assert.Null(new EntryClassifier("dev", []).Classify(card, [Created]).XGestionVersion);
        Assert.Null(new EntryClassifier("dev", [], [new("b", "xportal", "master")])
            .Classify(card, [Created]).XGestionVersion);
        Assert.Equal("189", new EntryClassifier("dev", [], [new("b", "xgestion", "release/189")])
            .Classify(card, [Created]).XGestionVersion);
    }

    [Fact]
    public void FirstIterationShowsRequirementSummaryAndFullText()
    {
        var card = Card with { Description = "# Requerimiento\n\nConfigurar exclusiones por forma de cobro.\n\nAplicar por artículo." };
        var observation = new EntryClassifier("dev", []).Classify(card, [Created]);
        var detail = CardDetails.From(observation);

        Assert.Equal("Requerimiento", detail.WorkHeading);
        Assert.Equal("Configurar exclusiones por forma de cobro.", detail.Work.Summary);
        Assert.Contains("Aplicar por artículo.", detail.Work.FullText);
        Assert.True(detail.ShowPrototypes);
    }

    [Fact]
    public void QaShowsCurrentFeedbackAndRecordedNextStep()
    {
        var observation = new EntryClassifier("dev", ["qa"]).Classify(Card,
        [
            Created,
            new("qa-entry", Card.Id, "updateCard", Created.At.AddMinutes(1), "dev", "qa", null),
            new("qa-comment", Card.Id, "commentCard", Created.At.AddMinutes(2), null, null,
                "QA 2\n- El reporte falla con el administrador.\n- Verificar el total de caja."),
            new("return", Card.Id, "updateCard", Created.At.AddMinutes(3), "qa", "dev", null),
        ]) with { Pending = "Compilar el JAR.\nRepetir en PC9." };
        var detail = CardDetails.From(observation);

        Assert.Equal("En qué está trabajando", detail.WorkHeading);
        Assert.Contains("El reporte falla con el administrador.", detail.Work.Summary);
        Assert.Contains("Verificar el total de caja.", detail.Work.Summary);
        Assert.Contains("Verificar el total de caja.", detail.Work.FullText);
        Assert.Equal("Compilar el JAR.", detail.Next.Summary);
        Assert.Contains("Repetir en PC9.", detail.Next.FullText);
        Assert.False(detail.ShowPrototypes);
    }

    [Fact]
    public void QaWithoutFeedbackDoesNotShowTheOriginalRequirementAsAReportedIssue()
    {
        var observation = new EntryClassifier("dev", ["qa"]).Classify(Card with { Description = "Requerimiento original" },
            [Created, new("return", Card.Id, "updateCard", Created.At.AddMinutes(1), "qa", "dev", null)]);
        var detail = CardDetails.From(observation);

        Assert.Equal("Todavía falta vincular la devolución de QA a este ingreso.", detail.Work.Summary);
        Assert.Null(detail.Work.FullText);
        Assert.False(detail.ShowPrototypes);
    }
}
