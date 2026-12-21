using System.Text.RegularExpressions;

namespace WorkflowApp.Core;

public sealed record CardDetailText(string Summary, string? FullText);

public sealed partial record CardDetails(string WorkHeading, CardDetailText Work, CardDetailText Next, bool ShowPrototypes)
{
    private const int SummaryLimit = 230;

    public static CardDetails From(CardObservation card)
    {
        var next = Describe(card.Pending, "Todavía no hay un próximo paso registrado.");
        return card.Kind switch
        {
            EntryKind.FirstIteration => new("Requerimiento",
                Describe(card.Requirement, "Todavía no hay una descripción del requerimiento en Trello."), next, true),
            EntryKind.QaCorrection or EntryKind.QaDiagnostic => new("En qué está trabajando",
                Describe(card.QaFeedback, "Todavía falta vincular la devolución de QA a este ingreso.", twoLines: true), next, false),
            _ => new("En qué está trabajando", new("Falta confirmar la iteración y el alcance del ingreso.", null), next, false)
        };
    }

    private static CardDetailText Describe(string? value, string empty, bool twoLines = false)
    {
        if (string.IsNullOrWhiteSpace(value)) return new(empty, null);

        var lines = value.Trim().ReplaceLineEndings("\n").Split('\n')
            .Where(line => !line.TrimStart().StartsWith("```", StringComparison.Ordinal)).ToArray();
        var fullText = string.Join('\n', lines).Trim();
        if (fullText.Length == 0) return new(empty, null);

        var excerpts = lines.Select(line => LinePrefix().Replace(line.Trim(), "").Replace("**", "").Trim())
            .Where(line => line.Length != 0 && !StandaloneHeading().IsMatch(line) &&
                !line.StartsWith("![", StringComparison.Ordinal) && !line.StartsWith("https://", StringComparison.Ordinal))
            .Take(twoLines ? 2 : 1).ToArray();
        var summary = excerpts.Length == 0 ? "Ver el contenido registrado." : string.Join('\n', excerpts);
        if (summary.Length > SummaryLimit)
        {
            var end = summary.LastIndexOf(' ', SummaryLimit);
            if (end < SummaryLimit / 2) end = SummaryLimit;
            summary = $"{summary[..end].TrimEnd()}…";
        }
        return new(summary, fullText);
    }

    [GeneratedRegex(@"^(?:(?:#+|[-*+]>?|>)\s+|\d+[.)]\s+)")]
    private static partial Regex LinePrefix();

    [GeneratedRegex(@"^(?:QA(?:\s*(?:#|:)?\s*\d+)?|Requerimiento|Descripción|Resumen|Devolución de QA)\s*:?\s*$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex StandaloneHeading();
}
