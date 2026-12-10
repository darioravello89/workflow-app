using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class CoordinatorReaderTests : IDisposable
{
    private const string Card = "card-a";
    private const string Entered = "2026-12-09T15:00:00Z";
    private const string Opened = "2026-12-09T15:01:00Z";
    private const string ValidationStarted = "2026-12-09T15:02:00Z";
    private readonly string _root = Path.Combine(Path.GetTempPath(), "workflow-app-reader-" + Guid.NewGuid());

    [Fact]
    public async Task UsesOnlyTheCycleThatIncludesThisCardAndMatchesTheCurrentEntry()
    {
        var checkpoint = Checkpoint("validating");
        SetCheckpoints(checkpoint, checkpoint);
        var reader = new CoordinatorReader(_root);

        var active = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        var unrelated = await reader.ReadAsync("other-card", DateTimeOffset.Parse(Entered), default);
        var laterEntry = await reader.ReadAsync(Card, DateTimeOffset.Parse(Opened).AddMinutes(1), default);

        Assert.Equal("Validación de la tanda", active.Phase);
        Assert.False(active.IsUncertain);
        Assert.Equal(DateTimeOffset.Parse(Opened), active.CycleOpenedAt);
        Assert.Null(active.PhaseStartedAt);
        Assert.Null(unrelated.Phase);
        Assert.True(unrelated.IsUncertain);
        Assert.Null(laterEntry.Phase);
        Assert.True(laterEntry.IsUncertain);
    }

    [Theory]
    [InlineData(Card, ValidationStarted, true, true)]
    [InlineData("other-card", ValidationStarted, true, false)]
    [InlineData(Card, Entered, true, false)]
    [InlineData(Card, ValidationStarted, false, false)]
    public async Task ValidationTimingRequiresAMatchingOwnerAndAdmission(string owner, string startedAt, bool knowsAdmission, bool expectStart)
    {
        var checkpoint = Checkpoint("validating", owner: owner, startedAt: startedAt);
        SetCheckpoints(checkpoint, checkpoint);
        var state = await new CoordinatorReader(_root).ReadAsync(Card,
            knowsAdmission ? DateTimeOffset.Parse(Entered) : null, default);

        Assert.Equal(knowsAdmission ? DateTimeOffset.Parse(Opened) : (DateTimeOffset?)null, state.CycleOpenedAt);
        Assert.Equal(expectStart ? DateTimeOffset.Parse(startedAt) : (DateTimeOffset?)null, state.PhaseStartedAt);
    }

    [Fact]
    public async Task DisputedStateRemainsUncertainWithoutPromotingEitherClaim()
    {
        SetCheckpoints(Checkpoint("validating"), Checkpoint("publishing"));
        var state = await new CoordinatorReader(_root).ReadAsync(Card, DateTimeOffset.Parse(Entered), default);

        Assert.True(state.IsUncertain);
        Assert.Null(state.Phase);
        Assert.Contains("difieren", Assert.Single(state.Evidence).Summary);
    }

    [Fact]
    public async Task InstallerAfterQaRequiresAnIndividualReceiptForVerifiedStatus()
    {
        const string receipt = "qa-receipt.json";
        var checkpoint = Checkpoint("post-qa-installer", receipt);
        SetCheckpoints(checkpoint, checkpoint);
        var reader = new CoordinatorReader(_root);

        var missing = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        File.WriteAllText(Path.Combine(_root, receipt), QAStepReceipt("2026-12-09T14:00:00Z"));
        var previousIteration = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        File.WriteAllText(Path.Combine(_root, receipt), QAStepReceipt("2026-12-09T15:02:00Z"));
        var verified = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);

        Assert.Contains("instalador", missing.Phase);
        Assert.True(missing.IsUncertain);
        Assert.True(previousIteration.IsUncertain);
        Assert.False(verified.IsUncertain);
        Assert.Equal(missing.Phase, verified.Phase);
        Assert.Contains("destinos pendientes del instalador", verified.Pending);
        Assert.Contains(verified.Evidence, evidence => evidence.Source == "Recibo local");
    }

    [Fact]
    public async Task RejectsAReceiptPathOutsideTheConfiguredStateRoot()
    {
        var external = Path.Combine(Path.GetTempPath(), "workflow-app-receipt-" + Guid.NewGuid() + ".json");
        File.WriteAllText(external, QAStepReceipt("2026-12-09T15:02:00Z"));
        try
        {
            var checkpoint = Checkpoint("post-qa-installer", Path.GetRelativePath(_root, external));
            SetCheckpoints(checkpoint, checkpoint);
            var state = await new CoordinatorReader(_root).ReadAsync(Card, DateTimeOffset.Parse(Entered), default);

            Assert.True(state.IsUncertain);
            Assert.Contains(state.Evidence, evidence => evidence.Summary.Contains("carpeta de estado autorizada"));
        }
        finally
        {
            File.Delete(external);
        }
    }

    [Fact]
    public async Task MobileWaitUsesOnlyTheSameIdAndRevisionInTheStoredRemoteSnapshot()
    {
        const string checkpoint = """
            {"cardThreadLinks":{"card-a":{"cardId":"card-a","definitionReview":{
              "phase":"published","questionId":"q1","key":"definition:card-a","hash":"hash-a",
              "threadId":"thread-a","revision":2,"receipt":"question.json","publishedAt":"2026-12-09T15:02:00Z"
            }}}}
            """;
        SetCheckpoints(checkpoint, checkpoint);
        var reader = new CoordinatorReader(_root);

        File.WriteAllText(Path.Combine(_root, "question.json"), MobileReceipt("q1", 2));
        var waiting = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        File.WriteAllText(Path.Combine(_root, "question.json"), MobileReceipt("q1", 3));
        var superseded = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        File.WriteAllText(Path.Combine(_root, "question.json"), MobileReceipt("q2", 2));
        var foreign = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        File.WriteAllText(Path.Combine(_root, "question.json"), MobileReceipt("q1", 2, consumed: true));
        var consumed = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);

        Assert.Equal("Respuesta móvil pendiente", waiting.Phase);
        Assert.Equal("Operador", waiting.Owner);
        Assert.False(waiting.IsUncertain);
        Assert.Equal(DateTimeOffset.Parse(ValidationStarted), waiting.PhaseStartedAt);
        Assert.True(superseded.IsUncertain);
        Assert.Null(superseded.PhaseStartedAt);
        Assert.True(foreign.IsUncertain);
        Assert.Equal("Respuesta móvil registrada", consumed.Phase);
        Assert.Contains("ya tomó la respuesta", consumed.Pending);
        Assert.False(consumed.IsUncertain);
    }

    [Fact]
    public async Task PublishedCodeIsDisplayedOnlyForTheMatchingAdmission()
    {
        const string checkpoint = """
            {"cardThreadLinks":{"card-a":{"cardId":"card-a","latestSourceIntegration":{
               "phase":"source_pushed_artifact_pending","at":"2026-12-09T15:01:00Z",
               "branch":"release/example","commit":"1234567890123456789012345678901234567890"
            }}}}
            """;
        SetCheckpoints(checkpoint, checkpoint);
        var reader = new CoordinatorReader(_root);

        var matching = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), default);
        var later = await reader.ReadAsync(Card, DateTimeOffset.Parse(Opened).AddMinutes(1), default);

        Assert.Equal("Código publicado · artefacto pendiente", matching.Phase);
        Assert.Contains("123456789", Assert.Single(matching.Evidence).Summary);
        Assert.Null(later.Phase);
    }

    private static string MobileReceipt(string id, int currentRevision, bool consumed = false) => System.Text.Json.JsonSerializer.Serialize(new
    {
        id = "q1", hash = "hash-a", phase = consumed ? "consumed" : "published",
        question = new { key = "definition:card-a", threadId = "thread-a", revision = 2 },
        result = new
        {
            id, hash = "hash-a", key = "definition:card-a", threadId = "thread-a", revision = 2, currentRevision,
            state = consumed ? "answered" : "pending", answeredAt = consumed ? "2026-12-09T15:04:00Z" : null,
            answer = consumed ? new { decision = "approve" } : null
        }
    });

    private static string QAStepReceipt(string verifiedAt) => System.Text.Json.JsonSerializer.Serialize(new
    {
        cardId = Card, qaVerified = true, deliveryVerified = true, listId = "qa", commentId = "published-guide", verifiedAt
    });

    private void SetCheckpoints(string primary, string mirror)
    {
        Directory.CreateDirectory(Path.Combine(_root, "branch-patches"));
        File.WriteAllText(Path.Combine(_root, "setup-state.json"), primary);
        File.WriteAllText(Path.Combine(_root, "branch-patches", "integration-checkpoint.json"), mirror);
    }

    private static string Checkpoint(string phase, string? receipt = null, string? owner = null, string? startedAt = null) =>
        System.Text.Json.JsonSerializer.Serialize(new
    {
        lastUpdatedAt = "2026-01-01T00:00:00Z",
        lastDirectMonitor = new
        {
            activeJavaCheckoutOwner = new { cardId = owner, cycleId = "cycle-a", nativeValidation = new { startedAt } },
            deliveryCycle = new
            {
                active = new
                {
                    id = "cycle-a", phase, openedAt = Opened, cardIds = new[] { Card },
                    receipts = new[] { new { cardId = Card, qaVerified = true, deliveryVerified = true, receipt } }
                }
            }
        }
    });

    public void Dispose()
    {
        if (Directory.Exists(_root))
            Directory.Delete(_root, recursive: true);
    }
}
