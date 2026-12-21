using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using WorkflowApp.Core;

namespace WorkflowApp.Tests;

public sealed class WorkflowApprovalClientTests
{
    private static readonly Guid QuestionId = Guid.Parse("b2b8c326-76a8-4ade-8cc5-4ffcae1bd1df");
    private static readonly string Hash = new('a', 64);
    private const string Questions = "/api/mobile/v1/workflow/questions";

    [Fact]
    public async Task CountsOnlyPendingConsultationsAndCanReturnAConfirmedZero()
    {
        using var handler = new Backend(HttpStatusCode.OK, Detail("pending")) { PendingCount = 2 };
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);

        Assert.Equal(2, await client.PendingCountAsync(default));
        handler.PendingCount = 0;
        Assert.Equal(0, await client.PendingCountAsync(default));
    }

    [Fact]
    public async Task RestoresTheReviewerSessionFromAStoredRefreshTokenAndCountsWithoutLoggingInAgain()
    {
        using var handler = new Backend(HttpStatusCode.OK, Detail("pending")) { PendingCount = 2, RememberSession = true };
        using var http = new HttpClient(handler);
        var store = new MemorySession();
        await new WorkflowApprovalClient(http, store).SignInAsync("reviewer", "fixture-password", default);
        Assert.Equal("refresh-one", store.Read());

        var reopened = new WorkflowApprovalClient(http, store);
        Assert.True(await reopened.RestoreAsync(default));
        Assert.Equal(2, await reopened.PendingCountAsync(default));
        Assert.Equal("refresh-two", store.Read());
        Assert.Equal(1, handler.Logins);
        await reopened.SignOutAsync(default);
        Assert.Null(store.Read());
    }

    [Fact]
    public async Task RevokedRefreshRequiresAuthenticationAndDoesNotImplyAnEmptyInbox()
    {
        using var handler = new Backend(HttpStatusCode.OK, Detail("pending")) { RejectRefresh = true };
        using var http = new HttpClient(handler);
        var store = new MemorySession();
        store.Save("refresh-one");
        var client = new WorkflowApprovalClient(http, store);
        Assert.False(await client.RestoreAsync(default));
        Assert.Null(store.Read());
        Assert.False(client.IsSignedIn);
    }

    [Fact]
    public async Task SavesOnlyTheDisplayedRevisionWithTheReviewerSession()
    {
        using var handler = new Backend(HttpStatusCode.OK, Detail("answered", "approve", "Va bien"));
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync(" reviewer ", "fixture-password", default);
        var question = await client.DetailAsync(QuestionId, default);
        var result = await client.AnswerAsync(question, "approve", " Va bien ", default);

        Assert.Equal(WorkflowAnswerStatus.Confirmed, result.Status);
        Assert.Equal(new WorkflowApprovalResponse("approve", "Va bien"), result.Current?.Answer);
        Assert.NotNull(result.Current?.AnsweredAt);
        Assert.Equal(1, handler.AnswerPosts);
        Assert.Equal(1, handler.DetailGets);
        Assert.Equal("Bearer scoped-access-token", handler.AnswerAuthorization);
        Assert.Equal($$"""{"revision":2,"hash":"{{Hash}}","decision":"approve","comment":"Va bien"}""", handler.AnswerBody);
    }

    [Fact]
    public async Task ReconcilesALostResponseWithoutSendingAgain()
    {
        using var handler = new Backend(null, Detail("answered", "request_changes", "Actualizar la pantalla"));
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);
        var question = await client.DetailAsync(QuestionId, default);
        var result = await client.AnswerAsync(question, "request_changes", "Actualizar la pantalla", default);

        Assert.Equal(WorkflowAnswerStatus.Confirmed, result.Status);
        Assert.Equal(1, handler.AnswerPosts);
        Assert.Equal(2, handler.DetailGets);
    }

    [Fact]
    public async Task ReportsAnApprovalFromAnotherDeviceAsAConflict()
    {
        using var handler = new Backend(HttpStatusCode.Conflict, Detail("answered", "request_changes", "Desde el teléfono"));
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);
        var question = await client.DetailAsync(QuestionId, default);
        var result = await client.AnswerAsync(question, "approve", "", default);

        Assert.Equal(WorkflowAnswerStatus.Changed, result.Status);
        Assert.Equal("Desde el teléfono", result.Current?.Answer?.Comment);
        Assert.Equal(1, handler.AnswerPosts);
    }

    [Fact]
    public async Task PreservesAnExplicitPermissionRejection()
    {
        using var handler = new Backend(HttpStatusCode.Forbidden, Detail("pending"));
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);
        var question = await client.DetailAsync(QuestionId, default);

        var failure = await Assert.ThrowsAsync<WorkflowApprovalException>(() => client.AnswerAsync(question, "approve", "", default));
        Assert.Equal(HttpStatusCode.Forbidden, failure.Status);
        Assert.Equal(1, handler.DetailGets);
    }

    [Fact]
    public async Task RejectsASupersededRevisionAndAnEmptyChangeRequestBeforePosting()
    {
        using var handler = new Backend(HttpStatusCode.OK, Detail("pending"));
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);
        var question = await client.DetailAsync(QuestionId, default);

        await Assert.ThrowsAsync<WorkflowApprovalException>(() => client.AnswerAsync(question, "request_changes", " ", default));
        await Assert.ThrowsAsync<WorkflowApprovalException>(() => client.AnswerAsync(question with { CurrentRevision = 3 }, "approve", "", default));
        Assert.Equal(0, handler.AnswerPosts);
    }

    [Fact]
    public async Task VerifiesThePrototypeAgainstTheDisplayedRevisionBeforeReturningBytes()
    {
        using var handler = new Backend(HttpStatusCode.OK, Detail("pending"));
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);
        var question = await client.DetailAsync(QuestionId, default);
        // A minimal PNG signature is enough to exercise the transport checks. WPF decodes real images.
        var bytes = Convert.FromHexString("89504E470D0A1A0A");
        var image = new WorkflowApprovalImage(0, "Prototipo.png", "image/png", Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant());
        var wrongImage = image with { Sha256 = Hash };

        Assert.Equal(bytes, await client.ImageAsync(question with { Images = [image] }, image, default));
        await Assert.ThrowsAsync<WorkflowApprovalException>(() =>
            client.ImageAsync(question with { Images = [wrongImage] }, wrongImage, default));
    }

    [Theory]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaa", 2, "Abc12345", true)]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaa", 2, "Abc12345/25914-exclusiones", true)]
    [InlineData("bbbbbbbbbbbbbbbbbbbbbbbb", 2, "Abc12345", false)]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaa", 3, "Abc12345", false)]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaa", 2, "Abc12346", false)]
    public async Task ShowsOnlyTheCurrentPrototypeForTheExactFirstAdmission(string linkedAdmission, int currentRevision,
        string linkedCard, bool expected)
    {
        const string cardId = "cccccccccccccccccccccccc";
        const string admission = "aaaaaaaaaaaaaaaaaaaaaaaa";
        const string title = "25914 - Exclusiones";
        var detail = new
        {
            id = QuestionId, revision = 2, currentRevision, hash = Hash, title, kind = "decision", state = "answered",
            key = $"workflow-app:decision:{cardId}:{linkedAdmission}", cardUrl = $"https://trello.com/c/{linkedCard}",
            images = new[] { new WorkflowApprovalImage(0, "Prototipo.png", "image/png", Hash) }
        };
        using var handler = new Backend(HttpStatusCode.OK, detail) { PrototypeDetail = detail };
        using var http = new HttpClient(handler);
        var client = new WorkflowApprovalClient(http);
        await client.SignInAsync("reviewer", "fixture-password", default);
        var card = new CardObservation(cardId, title, "Abc12345", admission, null, EntryKind.FirstIteration, true, false,
            false, "Desarrollo", "", null, null, null, []);

        Assert.Null(await client.CardPrototypesAsync(card with { Kind = EntryKind.QaCorrection }, default));
        Assert.Equal(0, handler.DetailGets);
        Assert.Equal(expected, await client.CardPrototypesAsync(card, default) is not null);
        Assert.Equal(1, handler.DetailGets);
        Assert.Equal(0, handler.AnswerPosts);
    }

    private static object Detail(string state, string? decision = null, string? comment = null) => new
    {
        id = QuestionId, revision = 2, currentRevision = 2, hash = Hash, title = "Prototipo", kind = "definition", state,
        summary = "Propuesta", flow = "Flujo", dataChanges = "Datos", images = Array.Empty<object>(),
        answer = decision is null ? null : new { decision, comment },
        answeredAt = decision is null ? null : "2026-12-09T10:00:00.000Z",
    };

    private sealed class MemorySession : IWorkflowApprovalSessionStore
    {
        private string? _refreshToken;
        public string? Read() => _refreshToken;
        public void Save(string refreshToken) => _refreshToken = refreshToken;
        public void Clear() => _refreshToken = null;
    }

    private sealed class Backend(HttpStatusCode? answerStatus, object current) : HttpMessageHandler
    {
        public int PendingCount { get; set; }
        public object? PrototypeDetail { get; init; }
        public bool RememberSession { get; init; }
        public bool RejectRefresh { get; init; }
        public int Logins { get; private set; }
        public int AnswerPosts { get; private set; }
        public int DetailGets { get; private set; }
        public string? AnswerAuthorization { get; private set; }
        public string? AnswerBody { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Equal("https://backend.xsoft-sistemas.com", request.RequestUri!.GetLeftPart(UriPartial.Authority));
            var path = request.RequestUri.AbsolutePath;
            if (path.EndsWith("/auth/login"))
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
                Assert.Equal("reviewer", body.RootElement.GetProperty("username").GetString());
                Assert.Equal(RememberSession, body.RootElement.GetProperty("remember").GetBoolean());
                Logins++;
                return Ok(new { accessToken = "login-access-token", refreshToken = RememberSession ? "refresh-one" : null });
            }
            if (path.EndsWith("/auth/refresh"))
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
                Assert.Equal("refresh-one", body.RootElement.GetProperty("refreshToken").GetString());
                return RejectRefresh ? new HttpResponseMessage(HttpStatusCode.Unauthorized) :
                    Ok(new { accessToken = "scoped-access-token", refreshToken = "refresh-two" });
            }
            if (path.EndsWith("/auth/logout")) return Ok(new { });
            if (path.EndsWith("/bootstrap"))
            {
                return request.Headers.Authorization?.Parameter == "scoped-access-token"
                    ? Ok(new { activeCompany = new { id = 1 }, capabilities = new[] { "workflow.review" } })
                    : Ok(new { activeCompany = new { id = 2 }, companies = new[] { new { id = 1 } } });
            }
            if (path.EndsWith("/session/company"))
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
                Assert.Equal(1, body.RootElement.GetProperty("companyId").GetInt32());
                return Ok(new { accessToken = "scoped-access-token" });
            }
            if (path == Questions && request.Method == HttpMethod.Get)
            {
                if (PrototypeDetail is not null)
                    return Ok(new { items = request.RequestUri.Query == "?history=true" ? new[] { PrototypeDetail } : [] });
                Assert.Equal("?history=false", request.RequestUri.Query);
                Assert.Equal("scoped-access-token", request.Headers.Authorization?.Parameter);
                return Ok(new { items = Enumerable.Range(0, PendingCount).Select(_ => Detail("pending")) });
            }
            if (path == $"{Questions}/{QuestionId}" && request.Method == HttpMethod.Get)
            {
                DetailGets++;
                return Ok(PrototypeDetail ?? (DetailGets == 1 ? Detail("pending") : current));
            }
            if (path == $"{Questions}/{QuestionId}/images/0" && request.Method == HttpMethod.Get)
                return Ok(new { mimeType = "image/png", base64 = "iVBORw0KGgo=" });
            if (path == $"{Questions}/{QuestionId}/answer" && request.Method == HttpMethod.Post)
            {
                AnswerPosts++;
                AnswerAuthorization = request.Headers.Authorization?.ToString();
                AnswerBody = await request.Content!.ReadAsStringAsync(cancellationToken);
                if (answerStatus is null) throw new HttpRequestException("fixture: lost response");
                return answerStatus == HttpStatusCode.OK ? Ok(current) : new HttpResponseMessage(answerStatus.Value);
            }
            throw new InvalidOperationException($"Unexpected fixture request {request.Method} {path}");
        }

        private static HttpResponseMessage Ok(object data) => new(HttpStatusCode.OK)
        {
            Content = JsonContent.Create(new { success = true, data }),
        };
    }
}
