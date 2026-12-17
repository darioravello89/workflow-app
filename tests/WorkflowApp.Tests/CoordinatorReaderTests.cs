using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class CoordinatorReaderTests : IDisposable
{
    private const string Card = "card-a";
    private const string TrelloCard = "1234567890abcdef12345678";
    private const string Action = "abcdef1234567890abcdef12";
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

    [Theory]
    [InlineData("2026-12-09T15:00:59.363Z", true, true)]
    [InlineData("2026-12-09T15:00:59.363Z", false, false)]
    [InlineData("2026-12-09T14:59:59Z", true, false)]
    public async Task AVerifiedLaunchCanPrecedeTheCycleWrite(string startedAt, bool matchingCommit, bool expectStart)
    {
        const string commit = "1234567890123456789012345678901234567890";
        var checkpoint = System.Text.Json.JsonSerializer.Serialize(new
        {
            lastDirectMonitor = new
            {
                activeJavaCheckoutOwner = new { cardId = Card, cycleId = "cycle-a", commit,
                    nativeValidation = new { startedAt, owner = "cycle-a", pid = 1234,
                        commit = matchingCommit ? commit : new string('a', 40) } },
                deliveryCycle = new { active = new { id = "cycle-a", phase = "validating", openedAt = Opened, cardIds = new[] { Card } } }
            }
        });
        SetCheckpoints(checkpoint, checkpoint);
        var state = await new CoordinatorReader(_root).ReadAsync(Card, DateTimeOffset.Parse(Entered), default);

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

    [Theory]
    [InlineData("developing", "developing")]
    [InlineData("preparing_tests", "preparing_tests")]
    [InlineData("validating", "running_tests")]
    [InlineData("fat_running", "fat_pipeline")]
    [InlineData("building", "building")]
    [InlineData("publishing", "publishing")]
    [InlineData("ftps_publishing", "publishing")]
    public async Task UsesScopedStandaloneStagesWithoutPromotingAnOlderAdmission(string phase, string step)
    {
        var checkpoint = StandaloneStage(phase);
        SetCheckpoints(checkpoint, checkpoint);
        var reader = new CoordinatorReader(_root);

        var matching = await reader.ReadAsync(Card, DateTimeOffset.Parse(Entered), Action, default);
        var returned = await reader.ReadAsync(Card, DateTimeOffset.Parse(ValidationStarted).AddMinutes(1), Action, default);
        var other = await reader.ReadAsync("other-card", DateTimeOffset.Parse(Entered), Action, default);

        Assert.Equal(step, matching.OperationalStep);
        Assert.Equal(DateTimeOffset.Parse(ValidationStarted), matching.PhaseStartedAt);
        Assert.Null(returned.OperationalStep);
        Assert.Null(other.OperationalStep);
    }

    [Fact]
    public async Task DisputedStandaloneStagesDoNotExposeAProgressStep()
    {
        SetCheckpoints(StandaloneStage("fat_running"), StandaloneStage("publishing"));

        var state = await new CoordinatorReader(_root).ReadAsync(Card, DateTimeOffset.Parse(Entered), Action, default);

        Assert.True(state.IsUncertain);
        Assert.Null(state.OperationalStep);
    }

    [Fact]
    public async Task PublicationDoesNotReuseTheBuildStartAsItsOwn()
    {
        var checkpoint = StandaloneStage("publishing", null);
        SetCheckpoints(checkpoint, checkpoint);

        var state = await new CoordinatorReader(_root).ReadAsync(Card, DateTimeOffset.Parse(Entered), Action, default);

        Assert.Equal("publishing", state.OperationalStep);
        Assert.Null(state.PhaseStartedAt);
    }

    private static string StandaloneStage(string phase, string? phaseStartedAt = ValidationStarted) => System.Text.Json.JsonSerializer.Serialize(new
    {
        lastDirectMonitor = new
        {
            activeJavaCheckoutOwner = new
            {
                cardId = Card, owner = "delivery-a", phase, startedAt = ValidationStarted, phaseStartedAt, entryActionId = Action,
                commit = "1234567890123456789012345678901234567890"
            }
        }
    });

    [Theory]
    [InlineData("blocked", "Ingreso bloqueado", "Faltan criterios de aceptación verificables.")]
    [InlineData("pending", "En cola", null)]
    [InlineData("dispatched", "Derivación por confirmar", null)]
    [InlineData("recorded", "Admisión registrada", null)]
    public async Task ScanEvidenceDisplaysTheMatchingAdmissionWithoutClaimingExecution(string status, string phase, string? blocker)
    {
        var now = DateTimeOffset.UtcNow;
        SetCheckpoints("{}", "{}");
        WriteIntake(Intake(now, status));

        var state = await new CoordinatorReader(_root).ReadAsync(TrelloCard, now.AddMinutes(-1), Action, default);

        Assert.Equal(phase, state.Phase);
        Assert.Equal(blocker, state.Blocker);
        Assert.Equal("Preparar los criterios y enviar la propuesta.", state.Pending);
        Assert.Equal("Desarrollo", state.Owner);
        Assert.Equal("Admisión del coordinador", Assert.Single(state.Evidence).Source);
        Assert.Null(state.PhaseStartedAt);
        Assert.Null(state.CycleOpenedAt);
    }

    [Theory]
    [InlineData(true, 0, Action, "pending", true)]
    [InlineData(false, 0, Action, "pending", false)]
    [InlineData(true, -10, Action, "pending", false)]
    [InlineData(true, 1, Action, "pending", false)]
    [InlineData(true, 0, "abcdef1234567890abcdef99", "pending", false)]
    [InlineData(true, 0, Action, "dispatched", false)]
    public async Task OnlyAMatchingPendingAdmissionInheritsTheCurrentDispatchBlock(
        bool uncertain, int heartbeatOffsetMinutes, string pendingAction, string intakeStatus, bool blocked)
    {
        var now = DateTimeOffset.UtcNow;
        SetCheckpoints("{}", "{}");
        WriteIntake(Intake(now, intakeStatus));
        File.WriteAllText(Path.Combine(_root, "local-coordinator", "state.json"),
            System.Text.Json.JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                heartbeatAt = now.AddMinutes(heartbeatOffsetMinutes),
                nativeDispatchUncertain = uncertain,
                pending = new[] { new { cardId = TrelloCard, entryActionId = pendingAction } }
            }));

        var state = await new CoordinatorReader(_root).ReadAsync(TrelloCard, now.AddMinutes(-1), Action, default);

        Assert.False(state.IsUncertain);
        if (blocked)
        {
            Assert.Equal("Ingreso bloqueado", state.Phase);
            Assert.Equal("Coordinador actual", state.Owner);
            Assert.Contains("ejecución anterior", state.Blocker);
            Assert.Contains("asignar", state.Pending);
            Assert.Contains(state.Evidence, item => item.Source == "Supervisor del coordinador");
        }
        else
        {
            Assert.Equal(intakeStatus == "pending" ? "En cola" : "Derivación por confirmar", state.Phase);
            Assert.Null(state.Blocker);
        }
    }

    [Fact]
    public async Task UncorrelatedOrUnavailableIntakeDoesNotOverrideMissingCheckpoint()
    {
        var now = DateTimeOffset.UtcNow;
        SetCheckpoints("{}", "{}");
        var reader = new CoordinatorReader(_root);
        foreach (var payload in new[]
        {
            Intake(now, "blocked", cardId: new string('1', 24)),
            Intake(now, "blocked", actionId: new string('2', 24)),
            Intake(now.AddMinutes(-10), "blocked"),
            Intake(now.AddSeconds(-30), "blocked"),
            Intake(now, "unknown"),
            Intake(now, "blocked", withDuplicate: true),
            "{\"schemaVersion\":1",
        })
        {
            WriteIntake(payload);
            var state = await reader.ReadAsync(TrelloCard, now.AddSeconds(-20), Action, default);

            Assert.True(state.IsUncertain);
            Assert.Null(state.Phase);
            Assert.Null(state.Blocker);
        }

        WriteIntake(Intake(now, "blocked"));
        Assert.True((await reader.ReadAsync(TrelloCard, now.AddMinutes(-1), default)).IsUncertain);
    }

    [Fact]
    public async Task AVerifiedOrConflictingCheckpointTakesPriorityOverIntake()
    {
        var now = DateTimeOffset.UtcNow;
        var checkpoint = System.Text.Json.JsonSerializer.Serialize(new
        {
            lastDirectMonitor = new { deliveryCycle = new { active = new
            {
                id = "cycle-intake", phase = "developing", openedAt = now, cardIds = new[] { TrelloCard }
            } } }
        });
        SetCheckpoints(checkpoint, checkpoint);
        WriteIntake(Intake(now, "blocked"));
        var reader = new CoordinatorReader(_root);

        var active = await reader.ReadAsync(TrelloCard, now.AddMinutes(-1), Action, default);
        Assert.Equal("Desarrollo en tanda", active.Phase);
        Assert.Null(active.Blocker);
        SetCheckpoints(checkpoint, "{}");

        var disputed = await reader.ReadAsync(TrelloCard, now.AddMinutes(-1), Action, default);
        Assert.True(disputed.IsUncertain);
        Assert.Null(disputed.Blocker);
        Assert.Contains("difieren", Assert.Single(disputed.Evidence).Summary);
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

    private void WriteIntake(string payload)
    {
        var directory = Path.Combine(_root, "local-coordinator");
        Directory.CreateDirectory(directory);
        File.WriteAllText(Path.Combine(directory, "intake-latest.json"), payload);
    }

    private static string Intake(DateTimeOffset observedAt, string status, string cardId = TrelloCard,
        string actionId = Action, bool withDuplicate = false)
    {
        var row = new
        {
            cardId, entryActionId = actionId, status,
            reason = "Faltan criterios de aceptación verificables.",
            nextAction = "Preparar los criterios y enviar la propuesta.", owner = "Desarrollo"
        };
        return System.Text.Json.JsonSerializer.Serialize(new
        {
            schemaVersion = 1, observedAt, cards = withDuplicate ? new[] { row, row } : new[] { row }
        });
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
