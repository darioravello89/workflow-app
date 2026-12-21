using System.Text.RegularExpressions;

namespace WorkflowApp.Core;

public sealed partial class EntryClassifier(string laneId, IEnumerable<string> qaLaneIds, IReadOnlyList<TrelloRoute>? routes = null)
{
    private readonly HashSet<string> _qaLanes = new(qaLaneIds, StringComparer.OrdinalIgnoreCase);

    public bool IsAdmission(TrelloAction action) =>
        action.ToListId == laneId && action.FromListId != laneId && action.Type is
            "createCard" or "copyCard" or "convertToCardFromCheckItem" or "emailCard" or
            "moveCardToBoard" or "updateCard" or "updateCard:idList";

    public CardObservation Classify(TrelloCard card, IReadOnlyList<TrelloAction> history, string? entryId = null, bool asOfEntry = false)
    {
        var actions = history.Where(action => action.CardId == card.Id)
            .OrderBy(action => action.At).ThenBy(action => action.Id, StringComparer.Ordinal).ToArray();
        var latestAdmission = Array.FindLastIndex(actions, IsAdmission);
        var inLane = card.ListId == laneId && !card.Closed;
        var index = entryId is null ? latestAdmission : Array.FindIndex(actions, action => action.Id == entryId && IsAdmission(action));
        if (index < 0)
        {
            if (entryId is not null) throw new InvalidOperationException("Ese evento no acredita un ingreso de la tarjeta en la columna observada.");
            return Incomplete(card, inLane);
        }

        var entry = actions[index];
        var prior = actions[..index];
        var after = actions[(index + 1)..];
        var qaOrigin = entry.FromListId is not null && _qaLanes.Contains(entry.FromListId);
        var priorQaMove = Array.FindLastIndex(prior, IsQaMove);
        var priorDelivery = Array.FindLastIndex(prior, IsManagedGuide);
        var previousExit = Array.FindLastIndex(prior, action => action.FromListId == laneId && action.ToListId != laneId);
        var afterPreviousQa = prior.Skip(Math.Max(Math.Max(priorQaMove, priorDelivery), previousExit) + 1);
        var feedback = afterPreviousQa.LastOrDefault(IsQaFeedback);
        if (qaOrigin && !asOfEntry)
        {
            var beforeExit = after.TakeWhile(action => !IsManagedGuide(action) &&
                !(action.FromListId == laneId && action.ToListId != laneId));
            feedback = beforeExit.LastOrDefault(IsQaFeedback) ?? feedback;
        }
        var hadQa = qaOrigin || priorQaMove >= 0 || priorDelivery >= 0 || feedback is not null;
        var hasCreation = IsCreation(entry) || prior.Any(IsCreation);

        var evidence = new List<ObservationEvidence>
        {
            new("Trello", qaOrigin ? "Ingreso desde una lista de QA" : "Ingreso a la columna observada", entry.At, ActionUrl(card, entry))
        };
        if (feedback is not null)
            evidence.Add(new("Trello", "Comentario de QA asociado al ingreso", feedback.At, ActionUrl(card, feedback)));

        var kind = feedback is not null && CorrectionSignal().IsMatch(NegatedCorrectionSignals().Replace(feedback.Text!, "")) ? EntryKind.QaCorrection
            : qaOrigin || feedback is not null ? EntryKind.QaDiagnostic
            : hasCreation && !hadQa ? EntryKind.FirstIteration
            : EntryKind.NeedsReview;

        var nextAdmission = Array.FindIndex(after, IsAdmission);
        var afterEntry = nextAdmission < 0 ? after : after[..nextAdmission];
        var subsequentGuide = Array.FindIndex(afterEntry, IsManagedGuide);
        var subsequentQa = subsequentGuide < 0 ? null : afterEntry.Skip(subsequentGuide + 1).FirstOrDefault(IsQaMove);
        if (subsequentQa is not null)
            evidence.Add(new("Trello", "Guía posterior y pase a QA verificados", subsequentQa.At, ActionUrl(card, subsequentQa)));

        var result = new CardObservation(card.Id, card.Name, card.ShortLink, entry.Id, entry.At, kind,
            inLane && latestAdmission == index, false, false, "", "", null, null, null,
            evidence, subsequentQa is not null, card.LastActivity,
            XGestionVersion: latestAdmission == index ? XGestionVersion(card) : null,
            Requirement: kind == EntryKind.FirstIteration ? card.Description : null,
            QaFeedback: kind is EntryKind.QaCorrection or EntryKind.QaDiagnostic ? feedback?.Text : null);
        return WithTrelloStatus(result, inQa: !asOfEntry && latestAdmission == index && !card.Closed && _qaLanes.Contains(card.ListId));
    }

    internal string? XGestionVersion(TrelloCard card)
    {
        var labels = card.Labels ?? [];
        var explicitRoutes = (routes ?? []).Where(route => route is not null && labels.Any(label => label.Id == route.LabelId))
            .Select(route => (route.Source, route.Branch)).Distinct().ToArray();
        if (explicitRoutes.Length > 0)
        {
            return explicitRoutes is [("xgestion", var branch)] ? branch switch
            {
                "release/189-lts" => "189 LTS",
                "release/189" => "189",
                "release/190" => "190",
                _ => null
            } : null;
        }

        var versions = labels.Select(label => label.Name.Trim().ToLowerInvariant() switch
        {
            "189-lts" => "189 LTS",
            "v189" => "189",
            "v190" => "190",
            _ => null
        }).OfType<string>().Distinct().ToArray();
        return versions is [var version] ? version : null;
    }

    public static CardObservation Incomplete(TrelloCard card, bool inLane) => WithTrelloStatus(
        new CardObservation(card.Id, card.Name, card.ShortLink, $"observed:{card.Id}", null, EntryKind.NeedsReview,
            inLane, false, false, "", "", null, null, null, [], TrelloLastActivity: card.LastActivity));

    public static CardObservation WithTrelloStatus(CardObservation result, bool inQa = false)
    {
        var phase = result.IsInLane ? "Desarrollo" : result.FeedbackResolved ? "Pase a QA verificado" :
            inQa ? "En QA" : "Fuera de Desarrollo";
        var pending = result.FeedbackResolved && !result.IsInLane ? "La entrega posterior consta en Trello." :
            inQa ? "Revisar el siguiente paso registrado en la tarjeta." : result.Kind switch
        {
            EntryKind.FirstIteration => "Verificar el estado de la propuesta inicial.",
            EntryKind.QaCorrection => "Verificar el avance de la devolución de QA.",
            EntryKind.QaDiagnostic => "Revisar la evidencia del regreso desde QA.",
            _ => "Confirmar el historial y la iteración de la tarjeta."
        };
        return result with
        {
            Phase = phase, Pending = pending, Blocker = null, Owner = inQa ? "QA" : null, CoordinatorUncertain = false,
            OperationalStep = !result.IsInLane && result.FeedbackResolved ? "qa" : inQa ? "qa_review" : null,
            Evidence = result.Evidence.Where(item => item.Source == "Trello").ToArray()
        };
    }

    private bool IsQaMove(TrelloAction action) => action.ToListId is not null && action.FromListId != action.ToListId &&
        _qaLanes.Contains(action.ToListId);

    private static bool IsCreation(TrelloAction action) => action.Type is
        "createCard" or "copyCard" or "convertToCardFromCheckItem" or "emailCard";

    private static bool IsManagedGuide(TrelloAction action) => action.Type == "commentCard" && action.Text is not null &&
        ManagedGuide().IsMatch(action.Text);

    private static bool IsQaFeedback(TrelloAction action) => action.Type == "commentCard" && action.Text is not null &&
        FeedbackHeading().IsMatch(action.Text) && !IsManagedGuide(action);

    private static string ActionUrl(TrelloCard card, TrelloAction action) =>
        $"https://trello.com/c/{Uri.EscapeDataString(card.ShortLink)}#action-{Uri.EscapeDataString(action.Id)}";

    [GeneratedRegex(@"\A\s*(?:```(?:text)?\s*)?[#*\s]*QA\s+Manual\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ManagedGuide();

    [GeneratedRegex(@"\A\s*(?:```(?:text)?\s*)?[#*\s]*QA(?:\s*[:#-]?\s*\d+\b|\s*[:—–-]\s*(?:resultado|devoluci[oó]n|observaci[oó]n|evidencia|retest)\b|\s+devoluci[oó]n\b)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FeedbackHeading();

    [GeneratedRegex(@"\b(?:fail(?:ed)?|falla(?:do|da|s)?|fall[oó]|error(?:es)?|inconsistencia(?:s)?|pendiente(?:s)?|reproduc(?:e|ible)|no\s+(?:pasa|funciona|qued[oó]|corrige|concili[aó]|se\s+(?:corrigi[oó]|puede)))\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex CorrectionSignal();

    [GeneratedRegex(@"\b(?:sin|ning[uú]n[ao]?|no\s+(?:hay|quedan?|se\s+(?:detectaron|encontraron|observan)))\s+(?:errores?|fall[ao]s?|inconsistencias?|pendientes?)(?:\s+(?:ni|o|y)\s+(?:errores?|fall[ao]s?|inconsistencias?|pendientes?))*\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NegatedCorrectionSignals();
}
