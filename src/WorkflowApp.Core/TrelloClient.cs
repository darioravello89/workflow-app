using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace WorkflowApp.Core;

public sealed record TrelloCard(string Id, string Name, string ShortLink, string ListId, string BoardId,
    DateTimeOffset? LastActivity, bool Closed = false, string? Description = null, IReadOnlyList<TrelloLabel>? Labels = null);
public sealed record TrelloLabel(string Id, string Name);

public sealed record TrelloAction(string Id, string CardId, string Type, DateTimeOffset At, string? FromListId, string? ToListId, string? Text);

public interface ITrelloSource
{
    Task<IReadOnlyList<TrelloCard>> GetLaneCardsAsync(CancellationToken ct);
    Task<TrelloCard> GetCardAsync(string id, CancellationToken ct);
    Task<IReadOnlyList<TrelloAction>> GetCardHistoryAsync(string id, CancellationToken ct);
    Task<IReadOnlyList<TrelloAction>> GetBoardActivityAsync(string? since, CancellationToken ct);
}

public sealed class TrelloReadException(string message, HttpStatusCode? statusCode = null, TimeSpan? retryAfter = null)
    : Exception(message)
{
    public HttpStatusCode? StatusCode { get; } = statusCode;
    public TimeSpan? RetryAfter { get; } = retryAfter;
}

// The supplied HttpClient must have automatic redirects disabled.
public sealed class TrelloClient(HttpClient http, string boardId, string laneId, string apiKey, string token) : ITrelloSource
{
    private const string BaseUrl = "https://api.trello.com/1/";
    private const int PageSize = 100;
    private const string CardFields = "fields=id,name,shortLink,idList,idBoard,dateLastActivity,closed,desc,labels";
    private const string ListTransitions = "createCard,copyCard,convertToCardFromCheckItem,emailCard,updateCard:idList,moveCardFromBoard,moveCardToBoard";
    private const string ActionFields = "fields=id,type,date,data&member=false&memberCreator=false";

    private readonly string board = Identifier(boardId);
    private readonly string lane = Identifier(laneId);
    private readonly AuthenticationHeaderValue authorization = new("OAuth",
        $"oauth_consumer_key=\"{Credential(apiKey)}\", oauth_token=\"{Credential(token)}\"");

    public Task<IReadOnlyList<TrelloCard>> GetLaneCardsAsync(CancellationToken ct) =>
        GetPagesAsync($"lists/{lane}/cards", $"{CardFields}&filter=open&sort=-id", ReadCard, c => c.Id, PageSize, singlePage: false, ct);

    public async Task<TrelloCard> GetCardAsync(string id, CancellationToken ct)
    {
        using var json = await GetJsonAsync($"cards/{Identifier(id)}?{CardFields}", ct);
        return ReadCard(json.RootElement);
    }

    public Task<IReadOnlyList<TrelloAction>> GetCardHistoryAsync(string id, CancellationToken ct) =>
        GetPagesAsync($"cards/{Identifier(id)}/actions", $"filter={ListTransitions},commentCard&{ActionFields}",
            ReadAction, a => a.Id, PageSize, singlePage: false, ct);

    public Task<IReadOnlyList<TrelloAction>> GetBoardActivityAsync(string? since, CancellationToken ct)
    {
        var query = $"filter={ListTransitions}&{ActionFields}";
        if (since is not null)
            query += $"&since={Cursor(since)}";
        // The initial lane snapshot supplies current cards. The first board read establishes a watermark.
        return GetPagesAsync($"boards/{board}/actions", query, ReadAction, a => a.Id,
            since is null ? 1 : PageSize, singlePage: since is null, ct);
    }

    private async Task<IReadOnlyList<T>> GetPagesAsync<T>(string path, string query, Func<JsonElement, T> read,
        Func<T, string> identify, int limit, bool singlePage, CancellationToken ct)
    {
        var results = new List<T>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        string? before = null;

        while (true)
        {
            var pageQuery = before is null ? query : $"{query}&before={Uri.EscapeDataString(before)}";
            using var json = await GetJsonAsync($"{path}?limit={limit}&{pageQuery}", ct);
            var page = json.RootElement;
            if (page.ValueKind != JsonValueKind.Array)
                throw InvalidResponse();

            var countBeforePage = results.Count;
            foreach (var element in page.EnumerateArray())
            {
                var value = read(element);
                before = identify(value);
                if (seen.Add(before))
                    results.Add(value);
            }

            if (singlePage || page.GetArrayLength() < limit)
                return results;
            if (countBeforePage == results.Count)
                throw new TrelloReadException("Trello devolvió la misma página de resultados.");
        }
    }

    private async Task<JsonDocument> GetJsonAsync(string path, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(BaseUrl + path));
        request.Headers.Authorization = authorization;
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        try
        {
            using var response = await http.SendAsync(request, ct);
            if (!response.IsSuccessStatusCode)
            {
                var status = response.StatusCode;
                if (status == HttpStatusCode.TooManyRequests)
                {
                    var retryAfter = response.Headers.RetryAfter;
                    var delay = retryAfter?.Delta ?? retryAfter?.Date - DateTimeOffset.UtcNow;
                    throw new TrelloReadException("Trello limitó temporalmente las consultas.", status,
                        delay > TimeSpan.Zero ? delay : TimeSpan.FromSeconds(10));
                }
                if (status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                    throw new TrelloReadException("Trello rechazó las credenciales o el acceso a este recurso.", status);
                throw new TrelloReadException($"No se pudo consultar Trello (HTTP {(int)status}).", status);
            }

            await using var body = await response.Content.ReadAsStreamAsync(ct);
            return await JsonDocument.ParseAsync(body, cancellationToken: ct);
        }
        catch (JsonException)
        {
            throw InvalidResponse();
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            throw new TrelloReadException("No se pudo establecer o completar la conexión con Trello.");
        }
    }

    private static TrelloCard ReadCard(JsonElement card) => new(
        RequiredText(card, "id"), RequiredText(card, "name"), RequiredText(card, "shortLink"),
        RequiredText(card, "idList"), RequiredText(card, "idBoard"), Date(card, "dateLastActivity"),
        Property(card, "closed").ValueKind == JsonValueKind.True, Text(card, "desc"), ReadLabels(card));

    private static IReadOnlyList<TrelloLabel> ReadLabels(JsonElement card)
    {
        var labels = Property(card, "labels");
        if (labels.ValueKind != JsonValueKind.Array) return [];
        return labels.EnumerateArray()
            .Select(label => new TrelloLabel(Text(label, "id") ?? "", Text(label, "name") ?? ""))
            .Where(label => label.Id.Length > 0).ToArray();
    }

    private static TrelloAction ReadAction(JsonElement action)
    {
        var data = Property(action, "data");
        var card = Property(data, "card");
        var type = RequiredText(action, "type");
        var fromList = Text(Property(data, "listBefore"), "id") ?? Text(Property(data, "old"), "idList");
        var toList = Text(Property(data, "listAfter"), "id");
        var list = Text(Property(data, "list"), "id");

        switch (type)
        {
            case "updateCard":
                toList ??= Text(card, "idList");
                break;
            case "moveCardFromBoard":
                fromList ??= list;
                break;
            case "createCard":
            case "copyCard":
            case "convertToCardFromCheckItem":
            case "emailCard":
            case "moveCardToBoard":
                toList ??= list ?? Text(card, "idList");
                break;
        }

        return new TrelloAction(RequiredText(action, "id"), RequiredText(card, "id"), type,
            Date(action, "date") ?? throw InvalidResponse(), fromList, toList, Text(data, "text"));
    }

    private static JsonElement Property(JsonElement parent, string property) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(property, out var value) ? value : default;

    private static string? Text(JsonElement parent, string property)
    {
        var value = Property(parent, property);
        return value.ValueKind == JsonValueKind.String ? value.GetString() : null;
    }

    private static string RequiredText(JsonElement parent, string property) =>
        Text(parent, property) is { Length: > 0 } value ? value : throw InvalidResponse();

    private static DateTimeOffset? Date(JsonElement parent, string property)
    {
        var value = Property(parent, property);
        return value.ValueKind == JsonValueKind.String && value.TryGetDateTimeOffset(out var date) ? date : null;
    }

    private static TrelloReadException InvalidResponse() => new("Trello devolvió un formato de datos inesperado.");

    private static string Credential(string value) =>
        !string.IsNullOrEmpty(value) && value.All(c => c is >= '!' and <= '~' and not '"' and not '\\')
            ? value : throw new TrelloReadException("La configuración de credenciales de Trello es inválida.");

    private static bool IsIdentifier(string value) =>
        value is { Length: > 0 and <= 64 } && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');

    private static string Identifier(string value) =>
        IsIdentifier(value) ? value : throw new TrelloReadException("El identificador del recurso de Trello es inválido.");

    private static string Cursor(string value) =>
        IsIdentifier(value) || DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out _)
            ? Uri.EscapeDataString(value) : throw new TrelloReadException("El cursor de actividad de Trello es inválido.");
}
