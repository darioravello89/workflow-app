namespace WorkflowApp.Core;

public enum EntryKind { FirstIteration, QaCorrection, QaDiagnostic, NeedsReview }

public sealed record ObservationEvidence(string Source, string Summary, DateTimeOffset? At, string? Url = null);

public sealed record CardObservation(
    string CardId, string Name, string ShortLink, string AdmissionId, DateTimeOffset? EnteredAt,
    EntryKind Kind, bool IsInLane, bool PreExisting, bool IsStale, string Phase, string Pending,
    string? Blocker, string? Owner, DateTimeOffset? VerifiedAt, IReadOnlyList<ObservationEvidence> Evidence,
    bool FeedbackResolved = false, DateTimeOffset? TrelloLastActivity = null, bool CoordinatorUncertain = false,
    DateTimeOffset? PhaseStartedAt = null, DateTimeOffset? CycleOpenedAt = null, string? OperationalStep = null,
    string? XGestionVersion = null, string? Requirement = null, string? QaFeedback = null);

public sealed record PilotSnapshot(
    DateTimeOffset? LastVerifiedAt, string? Warning, IReadOnlyList<CardObservation> Cards,
    string? Cursor = null, IReadOnlyList<TrelloAction>? PendingEntries = null,
    bool BaselineRead = false)
{
    public static PilotSnapshot Empty { get; } = new(null, null, []);
}

public sealed record PilotOptions
{
    public string BoardId { get; init; } = "";
    public string LaneId { get; init; } = "";
    public string[] QaLaneIds { get; init; } = [];
    public TrelloRoute[]? Routes { get; init; }
    public int PollSeconds { get; init; } = 60;
    public string? CoordinatorRoot { get; init; }
    public bool PublishStatus { get; init; }
    public bool HasCredentials { get; init; }
}

public sealed record TrelloRoute(string LabelId, string Source, string Branch);
