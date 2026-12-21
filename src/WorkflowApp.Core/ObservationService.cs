namespace WorkflowApp.Core;

public sealed class ObservationService(ITrelloSource? trello, ICoordinatorReader coordinator, PilotOptions options,
    ObservationCache cache, string? startupWarning = null)
{
    private readonly EntryClassifier _classifier = new(options.LaneId, options.QaLaneIds, options.Routes);
    private readonly SemaphoreSlim _refresh = new(1, 1);
    private DateTimeOffset _nextAllowedRead = DateTimeOffset.MinValue;

    public PilotSnapshot Current { get; private set; } = Initialize(cache, startupWarning);

    public async Task<PilotSnapshot> RefreshAsync(CancellationToken ct)
    {
        if (trello is null) return Current;
        await _refresh.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (DateTimeOffset.UtcNow < _nextAllowedRead) return Current;
            return await RefreshCoreAsync(trello, ct).ConfigureAwait(false);
        }
        finally { _refresh.Release(); }
    }

    public async Task<CardObservation> ReplayAsync(string cardIdOrShortLink, string entryId, CancellationToken ct)
    {
        if (trello is null) throw new InvalidOperationException("Configurá la lectura de Trello para consultar un ingreso.");
        await _refresh.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (DateTimeOffset.UtcNow < _nextAllowedRead) throw new InvalidOperationException("Trello limitó temporalmente las consultas.");
            var card = await trello.GetCardAsync(cardIdOrShortLink, ct).ConfigureAwait(false);
            EnsureBoard(card);
            var history = await trello.GetCardHistoryAsync(card.Id, ct).ConfigureAwait(false);
            var replay = _classifier.Classify(card, history, entryId, asOfEntry: true) with { VerifiedAt = DateTimeOffset.UtcNow };
            return replay.IsInLane ? await WithCoordinatorAsync(replay, ct).ConfigureAwait(false) : replay;
        }
        catch (TrelloReadException error)
        {
            RespectRateLimit(error);
            throw;
        }
        finally { _refresh.Release(); }
    }

    private async Task<PilotSnapshot> RefreshCoreAsync(ITrelloSource source, CancellationToken ct)
    {
        var startedAt = DateTimeOffset.UtcNow;
        IReadOnlyList<TrelloAction> boardActivity = [];
        string? warning = null;
        var boardRead = false;
        try
        {
            boardActivity = await source.GetBoardActivityAsync(Current.Cursor, ct).ConfigureAwait(false);
            boardRead = true;
        }
        catch (TrelloReadException error)
        {
            RespectRateLimit(error);
            if (error.RetryAfter.HasValue) return MarkDisconnected(error.Message);
            warning = "No se pudo actualizar el historial del tablero. Se mantiene el cursor anterior.";
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            warning = "El historial del tablero demoró demasiado. Se mantiene el cursor anterior.";
        }

        IReadOnlyList<TrelloCard> laneCards;
        try
        {
            laneCards = await source.GetLaneCardsAsync(ct).ConfigureAwait(false);
            if (laneCards.Any(card => card.BoardId != options.BoardId || card.ListId != options.LaneId))
                return MarkDisconnected("La columna devuelta por Trello no coincide con la configuración.");
        }
        catch (TrelloReadException error)
        {
            RespectRateLimit(error);
            return MarkDisconnected(error.Message);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return MarkDisconnected("La consulta de la columna de Trello demoró demasiado.");
        }

        var previous = Current.Cards.ToDictionary(card => card.AdmissionId, StringComparer.Ordinal);
        var initialWatermark = !Current.BaselineRead || Current.Cursor is null;
        var newEntries = initialWatermark ? [] : boardActivity.Where(_classifier.IsAdmission);
        var entryGroups = (Current.PendingEntries ?? []).Concat(newEntries)
            .DistinctBy(action => action.Id).Where(action => !previous.TryGetValue(action.Id, out var row) || row.IsStale)
            .ToLookup(action => action.CardId, StringComparer.Ordinal);
        var live = laneCards.DistinctBy(card => card.Id).ToDictionary(card => card.Id, StringComparer.Ordinal);
        var knownActive = Current.Cards.Where(card => card.IsInLane).ToDictionary(card => card.CardId, StringComparer.Ordinal);
        var ids = live.Keys.Concat(knownActive.Keys).Concat(entryGroups.Select(group => group.Key)).Distinct(StringComparer.Ordinal).ToArray();
        var observed = new List<CardObservation>();
        var failedEntries = new List<TrelloAction>();
        foreach (var id in ids)
        {
            ct.ThrowIfCancellationRequested();
            var entries = entryGroups[id].ToArray();
            live.TryGetValue(id, out var listed);
            knownActive.TryGetValue(id, out var existing);
            try
            {
                if (DateTimeOffset.UtcNow < _nextAllowedRead)
                    throw new TrelloReadException("Trello limitó temporalmente las consultas.");
                var card = listed ?? await source.GetCardAsync(id, ct).ConfigureAwait(false);
                var baselineAdmission = !Current.BaselineRead && listed is not null;
                var rows = await ObserveCardAsync(source, card, existing, entries, baselineAdmission, ct).ConfigureAwait(false);
                observed.AddRange(rows);
                var unverified = entries.ExceptBy(rows.Select(row => row.AdmissionId), action => action.Id).ToArray();
                if (unverified.Length > 0)
                {
                    failedEntries.AddRange(unverified);
                    warning ??= "Hay ingresos de Trello cuyo historial todavía falta confirmar.";
                }
            }
            catch (TrelloReadException error)
            {
                RespectRateLimit(error);
                MarkCardUnread(listed, existing, entries, observed, failedEntries, error.Message, !Current.BaselineRead);
                warning ??= error.Message;
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                const string timeout = "El historial de una tarjeta demoró demasiado.";
                MarkCardUnread(listed, existing, entries, observed, failedEntries, timeout, !Current.BaselineRead);
                warning ??= timeout;
            }
        }

        foreach (var card in observed)
        {
            if (card.AdmissionId != $"observed:{card.CardId}") previous.Remove($"observed:{card.CardId}");
            previous[card.AdmissionId] = card;
        }

        var activeAdmissions = observed.Where(card => card.IsInLane).ToDictionary(card => card.CardId, card => card.AdmissionId);
        var rowsOrdered = previous.Values.Select(card => card with
            { IsInLane = activeAdmissions.TryGetValue(card.CardId, out var id) && id == card.AdmissionId })
            .OrderByDescending(card => card.IsInLane).ThenByDescending(card => card.EnteredAt).ThenBy(card => card.Name).ToArray();
        var latest = boardActivity.MaxBy(action => (action.At, action.Id));
        var cursor = (boardRead ? latest?.Id : null) ?? Current.Cursor ?? startedAt.ToString("O");
        Current = new PilotSnapshot(DateTimeOffset.UtcNow, warning, rowsOrdered, cursor, failedEntries, true);
        try { await cache.SaveAsync(Current, ct).ConfigureAwait(false); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Current = Current with { Warning = "Lectura completada. No se pudo guardar el progreso local." };
        }
        return Current;
    }

    private async Task<IReadOnlyList<CardObservation>> ObserveCardAsync(ITrelloSource source, TrelloCard card,
        CardObservation? previous, IReadOnlyList<TrelloAction> entries, bool baselineAdmission, CancellationToken ct)
    {
        var active = !card.Closed && card.ListId == options.LaneId && card.BoardId == options.BoardId;
        if (active && previous is not null && !previous.IsStale && previous.EnteredAt.HasValue && entries.Count == 0 &&
            card.LastActivity.HasValue && card.LastActivity == previous.TrelloLastActivity)
            return [await WithCoordinatorAsync(EntryClassifier.WithTrelloStatus(previous with
            {
                Name = card.Name,
                VerifiedAt = DateTimeOffset.UtcNow,
                XGestionVersion = _classifier.XGestionVersion(card),
                Requirement = previous.Kind == EntryKind.FirstIteration ? card.Description : null
            }), ct).ConfigureAwait(false)];

        var history = await source.GetCardHistoryAsync(card.Id, ct).ConfigureAwait(false);
        var current = _classifier.Classify(card, history);
        var ids = entries.Select(action => action.Id).Concat(previous is null ? [] : [previous.AdmissionId]).Distinct();
        var rows = new List<CardObservation>();
        foreach (var id in ids)
        {
            if (id == current.AdmissionId || !history.Any(action => action.Id == id && _classifier.IsAdmission(action))) continue;
            rows.Add(_classifier.Classify(card, history, id) with
            {
                PreExisting = previous?.AdmissionId == id && previous.PreExisting,
                XGestionVersion = previous?.AdmissionId == id ? previous.XGestionVersion : null,
                VerifiedAt = DateTimeOffset.UtcNow,
                IsInLane = false
            });
        }
        if (active || current.EnteredAt.HasValue)
        {
            current = current with
            {
                PreExisting = baselineAdmission || (previous is { PreExisting: true } &&
                    (previous.AdmissionId == current.AdmissionId || !previous.EnteredAt.HasValue)),
                VerifiedAt = DateTimeOffset.UtcNow,
                IsInLane = active && current.IsInLane
            };
            rows.Add(current.IsInLane || (active && current.EnteredAt is null)
                ? await WithCoordinatorAsync(current with { IsInLane = true }, ct).ConfigureAwait(false) : current);
        }
        return rows;
    }

    private async Task<CardObservation> WithCoordinatorAsync(CardObservation card, CancellationToken ct)
    {
        var reading = await coordinator.ReadAsync(card.CardId, card.EnteredAt, card.AdmissionId, ct).ConfigureAwait(false);
        return card with
        {
            Phase = reading.Phase ?? (card.IsInLane && reading.IsUncertain
                ? "Desarrollo · avance por confirmar" : card.Phase),
            Pending = reading.Pending ?? card.Pending,
            Blocker = reading.Blocker, Owner = reading.Owner,
            Evidence = card.Evidence.Concat(reading.Evidence).ToArray(),
            CoordinatorUncertain = reading.IsUncertain && reading.Phase is not null,
            PhaseStartedAt = reading.IsUncertain ? null : reading.PhaseStartedAt,
            CycleOpenedAt = reading.IsUncertain ? null : reading.CycleOpenedAt,
            OperationalStep = reading.IsUncertain ? null : reading.OperationalStep
        };
    }

    private static void MarkCardUnread(TrelloCard? listed, CardObservation? existing,
        IReadOnlyList<TrelloAction> entries, ICollection<CardObservation> observed, ICollection<TrelloAction> failedEntries,
        string reason, bool baseline)
    {
        foreach (var entry in entries) failedEntries.Add(entry);
        var last = existing ?? (listed is null ? null : EntryClassifier.Incomplete(listed, true));
        if (last is not null)
            observed.Add(last with { IsInLane = listed is not null, IsStale = true, PreExisting = last.PreExisting || baseline,
                Evidence = last.Evidence.Where(item => item.Source != "Lectura pendiente").Append(new("Lectura pendiente", reason, null)).ToArray() });
    }

    private PilotSnapshot MarkDisconnected(string warning)
    {
        Current = Current with { Warning = warning, Cards = Current.Cards.Select(card => card with { IsStale = true }).ToArray() };
        return Current;
    }

    private void EnsureBoard(TrelloCard card)
    {
        if (card.BoardId != options.BoardId) throw new InvalidOperationException("La tarjeta no pertenece al tablero configurado.");
    }

    private void RespectRateLimit(TrelloReadException error)
    {
        if (error.RetryAfter is { } delay) _nextAllowedRead = DateTimeOffset.UtcNow + delay;
    }

    private static PilotSnapshot Initialize(ObservationCache cache, string? warning)
    {
        var snapshot = cache.Load();
        return warning is null ? snapshot : snapshot with { Warning = warning };
    }
}
