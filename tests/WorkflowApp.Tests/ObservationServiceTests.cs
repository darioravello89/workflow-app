using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class ObservationServiceTests : IDisposable
{
    private static readonly DateTimeOffset Stamp = DateTimeOffset.UnixEpoch.AddDays(2);
    private static readonly PilotOptions Options = new() { BoardId = "board", LaneId = "dev", QaLaneIds = ["qa"] };
    private readonly string _directory = Path.Combine(Path.GetTempPath(), $"WorkflowApp.Tests-{Guid.NewGuid():N}");

    [Fact]
    public async Task RestartKeepsBaselineAndDoesNotDuplicateNewAdmissions()
    {
        var source = new FakeSource();
        var cache = new ObservationCache(Path.Combine(_directory, "cache.json"), Options);
        var observer = new ObservationService(source, new NoCoordinator(), Options, cache);
        source.Add("first", "action1");

        var initial = await observer.RefreshAsync(CancellationToken.None);
        Assert.True(Assert.Single(initial.Cards).PreExisting);
        Assert.Equal("action1", initial.Cursor);

        source.Add("second", "action2");
        var restarted = new ObservationService(source, new NoCoordinator(), Options, cache);
        Assert.True(Assert.Single(restarted.Current.Cards).IsStale);
        var updated = await restarted.RefreshAsync(CancellationToken.None);
        Assert.Equal(2, updated.Cards.Count);
        Assert.False(Assert.Single(updated.Cards, row => row.CardId == "second").PreExisting);
        Assert.Equal("action2", updated.Cursor);
        Assert.Equal("action1", source.RequestedCursor);

        var repeated = await restarted.RefreshAsync(CancellationToken.None);
        Assert.Equal(2, repeated.Cards.Count);
        Assert.Equal("action2", source.RequestedCursor);
    }

    [Fact]
    public async Task FailedHistoryIsolatedAndQueuedEntrySurvivesRestartEvenAfterLeavingLane()
    {
        var source = new FakeSource();
        var cache = new ObservationCache(Path.Combine(_directory, "cache.json"), Options);
        var observer = new ObservationService(source, new NoCoordinator(), Options, cache);
        source.Add("existing", "action1");
        await observer.RefreshAsync(CancellationToken.None);

        source.Add("unavailable", "action2", "qa");
        source.Add("independent", "action3");
        source.Failures.Add("unavailable");
        var partial = await observer.RefreshAsync(CancellationToken.None);
        Assert.Equal("action3", partial.Cursor);
        Assert.Equal("action2", Assert.Single(partial.PendingEntries!).Id);
        Assert.Contains(partial.Cards, card => card.CardId == "independent" && !card.IsStale);

        source.Failures.Clear();
        var restarted = new ObservationService(source, new NoCoordinator(), Options, cache);
        var recovered = await restarted.RefreshAsync(CancellationToken.None);
        var departed = Assert.Single(recovered.Cards, card => card.CardId == "unavailable");
        Assert.False(departed.IsInLane);
        Assert.Empty(recovered.PendingEntries!);
    }

    [Fact]
    public async Task FailedListPreservesPreviousResultAndCursorAsStale()
    {
        var source = new FakeSource();
        var observer = new ObservationService(source, new NoCoordinator(), Options,
            new ObservationCache(Path.Combine(_directory, "cache.json"), Options));
        source.Add("first", "action1");
        await observer.RefreshAsync(CancellationToken.None);
        source.Add("second", "action2");
        source.FailList = true;
        var interrupted = await observer.RefreshAsync(CancellationToken.None);
        Assert.Equal("action1", interrupted.Cursor);
        Assert.True(Assert.Single(interrupted.Cards).IsStale);
    }

    [Fact]
    public async Task ArchivedCardWithSameListIdLeavesLiveLane()
    {
        var source = new FakeSource();
        var observer = new ObservationService(source, new NoCoordinator(), Options,
            new ObservationCache(Path.Combine(_directory, "cache.json"), Options));
        source.Add("card", "action1");
        await observer.RefreshAsync(CancellationToken.None);

        source.Archive("card");
        var after = await observer.RefreshAsync(CancellationToken.None);

        Assert.False(Assert.Single(after.Cards).IsInLane);
    }

    public void Dispose()
    {
        if (Directory.Exists(_directory)) Directory.Delete(_directory, recursive: true);
    }

    private sealed class FakeSource : ITrelloSource
    {
        private readonly Dictionary<string, TrelloCard> _cards = [];
        private readonly List<TrelloAction> _actions = [];
        public HashSet<string> Failures { get; } = [];
        public bool FailList { get; set; }
        public string? RequestedCursor { get; set; }

        public void Add(string cardId, string entryId, string list = "dev")
        {
            var activity = Stamp.AddMinutes(_actions.Count + 1);
            _cards.Add(cardId, new(cardId, cardId, cardId, list, "board", activity));
            _actions.Add(new(entryId, cardId, "createCard", activity, null, "dev", null));
        }

        public void Archive(string cardId) => _cards[cardId] = _cards[cardId] with { Closed = true };

        public Task<IReadOnlyList<TrelloCard>> GetLaneCardsAsync(CancellationToken ct) => FailList
            ? throw new TrelloReadException("Lectura simulada fallida.")
            : Task.FromResult<IReadOnlyList<TrelloCard>>(_cards.Values.Where(card => card.ListId == "dev" && !card.Closed).ToArray());

        public Task<TrelloCard> GetCardAsync(string id, CancellationToken ct) => Task.FromResult(_cards[id]);

        public Task<IReadOnlyList<TrelloAction>> GetCardHistoryAsync(string id, CancellationToken ct) => Failures.Contains(id)
            ? throw new TrelloReadException("Historial simulado fallido.")
            : Task.FromResult<IReadOnlyList<TrelloAction>>(_actions.Where(action => action.CardId == id).ToArray());

        public Task<IReadOnlyList<TrelloAction>> GetBoardActivityAsync(string? since, CancellationToken ct)
        {
            RequestedCursor = since;
            return Task.FromResult<IReadOnlyList<TrelloAction>>(since is null ? _actions.TakeLast(1).ToArray()
                : _actions.SkipWhile(action => action.Id != since).Skip(1).ToArray());
        }
    }

    private sealed class NoCoordinator : ICoordinatorReader
    {
        public Task<CoordinatorReading> ReadAsync(string cardId, DateTimeOffset? enteredAt, CancellationToken ct) =>
            Task.FromResult(new CoordinatorReading(null, null, null, null, null, []));
    }
}
