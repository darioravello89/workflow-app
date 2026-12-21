using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using WorkflowApp.Core;
using Xunit;

namespace WorkflowApp.Tests;

public sealed class TrelloClientTests
{
    [Fact]
    public async Task ReadsCurrentLaneOverGetWithAuthOnlyInTheHeader()
    {
        using var handler = new TrelloHandler((_, _) => Json("""
            [{"id":"card","name":"Tarjeta de prueba","shortLink":"Abc12345","idList":"lane",
              "idBoard":"board","dateLastActivity":"2026-12-09T20:02:45.479Z",
              "desc":"Requerimiento de prueba","labels":[{"id":"label","name":"189-LTS"}]}]
            """));
        using var http = new HttpClient(handler);
        var cards = await Client(http).GetLaneCardsAsync(CancellationToken.None);

        var request = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal("https", request.Uri.Scheme);
        Assert.Equal("api.trello.com", request.Uri.Host);
        Assert.Equal("/1/lists/lane/cards", request.Uri.AbsolutePath);
        Assert.DoesNotContain("fixture-key", request.Uri.AbsoluteUri, StringComparison.Ordinal);
        Assert.DoesNotContain("fixture-token", request.Uri.AbsoluteUri, StringComparison.Ordinal);
        Assert.Equal("OAuth oauth_consumer_key=\"fixture-key\", oauth_token=\"fixture-token\"", request.Authorization);
        var card = Assert.Single(cards);
        Assert.Equal("lane", card.ListId);
        Assert.Equal("Requerimiento de prueba", card.Description);
        Assert.Equal(new TrelloLabel("label", "189-LTS"), Assert.Single(card.Labels!));
        Assert.Contains("desc,labels", Uri.UnescapeDataString(request.Uri.Query));
    }

    [Fact]
    public async Task ReadsBoardWatermarkAndPagesIncrementalActions()
    {
        using var handler = new TrelloHandler((request, call) => call switch
        {
            0 => Json(Moves(1, 1)),
            1 => Json(Moves(102, 100)),
            _ => Json(Moves(2, 1))
        });
        using var http = new HttpClient(handler);
        var client = Client(http);

        var watermark = Assert.Single(await client.GetBoardActivityAsync(null, CancellationToken.None));
        var changes = await client.GetBoardActivityAsync(watermark.Id, CancellationToken.None);

        Assert.Equal(101, changes.Count);
        Assert.Contains("limit=1&", handler.Requests[0].Uri.Query, StringComparison.Ordinal);
        Assert.Contains("since=action1", handler.Requests[1].Uri.Query, StringComparison.Ordinal);
        Assert.Contains("before=action3", handler.Requests[2].Uri.Query, StringComparison.Ordinal);
        Assert.Equal("qa-lane", changes[0].FromListId);
        Assert.Equal("lane", changes[0].ToListId);
    }

    [Fact]
    public async Task CanStartFromATimestampWhenNoBoardWatermarkExists()
    {
        using var handler = new TrelloHandler((_, _) => Json("[]"));
        using var http = new HttpClient(handler);

        Assert.Empty(await Client(http).GetBoardActivityAsync("2026-12-09T20:02:49.719Z", CancellationToken.None));

        var request = Assert.Single(handler.Requests);
        Assert.Contains("since=2026-12-09T20%3A02%3A49.719Z", request.Uri.Query, StringComparison.Ordinal);
        Assert.DoesNotContain("commentCard", request.Uri.Query, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PreservesEvidenceAndRecognizesListAndCrossBoardActions()
    {
        using var handler = new TrelloHandler((_, _) => Json("""
            [
              {"id":"a5","type":"moveCardFromBoard","date":"2026-12-04T15:12:35Z",
                "data":{"card":{"id":"card"},"list":{"id":"lane"}}},
              {"id":"a4","type":"moveCardToBoard","date":"2026-12-04T15:12:34Z",
                "data":{"card":{"id":"card"},"list":{"id":"lane"}}},
              {"id":"a3","type":"updateCard","date":"2026-12-04T15:12:33Z",
                "data":{"card":{"id":"card","idList":"lane"},"old":{"idList":"qa-lane"}}},
              {"id":"a2","type":"commentCard","date":"2026-12-04T15:12:32Z",
                "data":{"card":{"id":"card"},"list":{"id":"qa-lane"},"text":"**QA 1 — FAIL**"}},
              {"id":"a1","type":"copyCard","date":"2026-12-03T15:12:32Z",
                "data":{"card":{"id":"card"},"list":{"id":"presupuesto"}}}
            ]
            """));
        using var http = new HttpClient(handler);

        var history = await Client(http).GetCardHistoryAsync("card", CancellationToken.None);

        Assert.Equal("lane", history[0].FromListId);
        Assert.Null(history[0].ToListId);
        Assert.Equal("lane", history[1].ToListId);
        Assert.Equal("qa-lane", history[2].FromListId);
        Assert.Equal("lane", history[2].ToListId);
        Assert.Equal("**QA 1 — FAIL**", history[3].Text);
        Assert.Null(history[3].ToListId);
        Assert.Equal("presupuesto", history[4].ToListId);
    }

    [Fact]
    public async Task ReportsRateLimitWithoutRetryingOrShowingResponseBody()
    {
        using var handler = new TrelloHandler((_, _) => new HttpResponseMessage(HttpStatusCode.TooManyRequests)
        {
            Headers = { RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(75)) },
            Content = new StringContent("fixture-private-response")
        });
        using var http = new HttpClient(handler);

        var error = await Assert.ThrowsAsync<TrelloReadException>(() => Client(http).GetLaneCardsAsync(CancellationToken.None));

        Assert.Equal(HttpStatusCode.TooManyRequests, error.StatusCode);
        Assert.Equal(TimeSpan.FromSeconds(75), error.RetryAfter);
        Assert.DoesNotContain("fixture-private-response", error.ToString(), StringComparison.Ordinal);
        Assert.Single(handler.Requests);
    }

    private static TrelloClient Client(HttpClient http) => new(http, "board", "lane", "fixture-key", "fixture-token");

    private static string Moves(int first, int count) => JsonSerializer.Serialize(
        Enumerable.Range(first - count + 1, count).Reverse().Select(n => new
        {
            id = $"action{n}",
            type = "updateCard",
            date = "2026-12-09T20:02:49.719Z",
            data = new { card = new { id = "card" }, listBefore = new { id = "qa-lane" }, listAfter = new { id = "lane" } }
        }));

    private static HttpResponseMessage Json(string json) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json")
    };

    private sealed class TrelloHandler(Func<HttpRequestMessage, int, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<(HttpMethod Method, Uri Uri, string? Authorization)> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var index = Requests.Count;
            Requests.Add((request.Method, request.RequestUri!, request.Headers.Authorization?.ToString()));
            return Task.FromResult(respond(request, index));
        }
    }
}
