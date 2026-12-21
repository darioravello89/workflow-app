using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WorkflowApp.Core;

public sealed record WorkflowApprovalItem(Guid Id, int Revision, string Title, string Kind, string State);

public sealed record WorkflowApprovalDetail(Guid Id, int Revision, int CurrentRevision, string Hash, string Title,
    string Kind, string State, string Summary, string Flow, string DataChanges, WorkflowApprovalResponse? Answer,
    IReadOnlyList<WorkflowApprovalImage> Images, DateTimeOffset? AnsweredAt = null, string? Key = null, string? CardUrl = null);

public sealed record WorkflowApprovalImage(int Index, string Name, string MimeType, string Sha256);
public sealed record WorkflowApprovalResponse(string Decision, string Comment);
public enum WorkflowAnswerStatus { Confirmed, Changed, Pending, Unconfirmed }
public sealed record WorkflowAnswerResult(WorkflowAnswerStatus Status, WorkflowApprovalDetail? Current);
public sealed class WorkflowApprovalException(string message, HttpStatusCode? status = null) : Exception(message)
{
    public HttpStatusCode? Status { get; } = status;
}

public interface IWorkflowApprovalSessionStore
{
    string? Read();
    void Save(string refreshToken);
    void Clear();
}

public sealed partial class WorkflowApprovalClient(HttpClient http, IWorkflowApprovalSessionStore? sessionStore = null)
{
    // The approvals window serializes operations on this in-memory session.
    private static readonly Uri Api = new("https://backend.xsoft-sistemas.com/api/mobile/v1/");
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private const string Questions = "workflow/questions";
    private const string InvalidResponse = "XSoft devolvió una respuesta que no se pudo verificar.";
    private const int ReviewCompany = 1;
    private string? _accessToken;
    private string? _refreshToken;

    public bool IsSignedIn => _accessToken is not null;

    public async Task SignInAsync(string username, string password, CancellationToken cancellationToken)
    {
        username = username.Trim();
        if (username.Length is 0 or > 100 || password.Length is 0 or > 200)
            throw new WorkflowApprovalException("Ingresá tu usuario y contraseña de XPortal.");
        if (IsSignedIn)
            throw new WorkflowApprovalException("Cerrá la sesión actual para ingresar con otro usuario.");

        try
        {
            var login = await SendAsync<Session>(HttpMethod.Post, "auth/login",
                new { username, password, remember = sessionStore is not null }, null, cancellationToken);
            SetSession(login);
            await VerifyReviewScopeAsync(cancellationToken);
            SaveSession();
        }
        catch
        {
            if (IsSignedIn && !cancellationToken.IsCancellationRequested)
            {
                try { await SignOutAsync(cancellationToken); }
                catch (Exception error) when (IsRemoteFailure(error)) { }
            }
            ClearSession();
            throw;
        }
    }

    public async Task<bool> RestoreAsync(CancellationToken cancellationToken)
    {
        if (IsSignedIn) return true;
        if (sessionStore?.Read() is not { } refresh) return false;

        try
        {
            var session = await SendAsync<Session>(HttpMethod.Post, "auth/refresh",
                new { refreshToken = ValidateToken(refresh) }, null, cancellationToken);
            SetSession(session);
            await VerifyReviewScopeAsync(cancellationToken);
            SaveSession();
            return true;
        }
        catch (WorkflowApprovalException error) when (error.Status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            ClearSession();
            sessionStore.Clear();
            return false;
        }
        catch
        {
            ClearSession();
            throw;
        }
    }

    private async Task VerifyReviewScopeAsync(CancellationToken cancellationToken)
    {
        var scope = await GetAsync<Scope>("bootstrap", cancellationToken);
        if (scope.ActiveCompany?.Id != ReviewCompany && scope.Companies?.Any(company => company.Id == ReviewCompany) == true)
        {
            var selected = await SendAsync<Session>(HttpMethod.Post, "session/company",
                new { companyId = ReviewCompany }, _accessToken, cancellationToken);
            _accessToken = ValidateToken(selected.AccessToken);
            if (selected.RefreshToken is { } refresh) _refreshToken = ValidateToken(refresh);
            scope = await GetAsync<Scope>("bootstrap", cancellationToken);
        }
        if (scope.ActiveCompany?.Id != ReviewCompany || scope.Capabilities?.Contains("workflow.review") != true)
            throw new WorkflowApprovalException("Esta sesión no tiene acceso al Área CTO de XSoft.", HttpStatusCode.Forbidden);
    }

    public async Task SignOutAsync(CancellationToken cancellationToken)
    {
        var token = _accessToken;
        ClearSession();
        sessionStore?.Clear();
        if (token is not null)
            await SendAsync<JsonElement>(HttpMethod.Post, "auth/logout", new { }, token, cancellationToken);
    }

    public async Task<IReadOnlyList<WorkflowApprovalItem>> ListAsync(bool history, CancellationToken cancellationToken)
    {
        var result = await GetAsync<Inbox>($"{Questions}?history={(history ? "true" : "false")}", cancellationToken);
        return result.Items ?? throw new WorkflowApprovalException(InvalidResponse);
    }

    public async Task<int> PendingCountAsync(CancellationToken cancellationToken) =>
        (await ListAsync(history: false, cancellationToken)).Count;

    public async Task<WorkflowApprovalDetail> DetailAsync(Guid id, CancellationToken cancellationToken) =>
        VerifyDetail(id, await GetAsync<WorkflowApprovalDetail>($"{Questions}/{id:D}", cancellationToken));

    public async Task<WorkflowApprovalDetail?> CardPrototypesAsync(CardObservation card, CancellationToken cancellationToken)
    {
        if (card.Kind != EntryKind.FirstIteration || !IsTrelloId(card.CardId) || !IsTrelloId(card.AdmissionId) ||
            card.ShortLink.Length != 8 || !card.ShortLink.All(char.IsAsciiLetterOrDigit)) return null;

        var ticket = TicketPrefix().Match(card.Name);
        var subject = card.Name[ticket.Length..].Trim();
        var cardUrl = $"https://trello.com/c/{card.ShortLink}";
        var seen = new HashSet<Guid>();
        foreach (var history in new[] { false, true })
        {
            var items = await ListAsync(history, cancellationToken);
            foreach (var item in items.Where(item => MatchesTitle(item.Title))
                         .OrderByDescending(item => item.Kind == "decision"))
            {
                if (!seen.Add(item.Id)) continue;
                WorkflowApprovalDetail detail;
                try { detail = await DetailAsync(item.Id, cancellationToken); }
                catch (WorkflowApprovalException error) when (error.Status == HttpStatusCode.NotFound) { continue; }
                if (detail.Kind is "definition" or "decision" &&
                    detail.Key == $"workflow-app:{detail.Kind}:{card.CardId}:{card.AdmissionId}" &&
                    (detail.CardUrl == cardUrl || detail.CardUrl?.StartsWith(cardUrl + "/", StringComparison.Ordinal) == true) &&
                    detail.Revision == detail.CurrentRevision &&
                    detail.State is "pending" or "answered" && detail.Images.Count > 0) return detail;
            }
        }
        return null;

        bool MatchesTitle(string? title) => title is not null &&
            (title.Equals(card.Name, StringComparison.OrdinalIgnoreCase) ||
             title.Equals(subject, StringComparison.OrdinalIgnoreCase) ||
             ticket.Success && TicketPrefix().Match(title).Groups[1].Value == ticket.Groups[1].Value);
    }

    private static bool IsTrelloId(string value) => value.Length == 24 && value.All(char.IsAsciiHexDigit);

    [GeneratedRegex(@"^#?([1-9][0-9]{3,8})(?=\s|[-–—:]|$)\s*[-–—:]?\s*", RegexOptions.CultureInvariant)]
    private static partial Regex TicketPrefix();

    public async Task<byte[]> ImageAsync(WorkflowApprovalDetail question, WorkflowApprovalImage image, CancellationToken cancellationToken)
    {
        if (!question.Images.Contains(image) || image.Index is < 0 or > 3 || image.MimeType is not ("image/png" or "image/jpeg"))
            throw new WorkflowApprovalException("El prototipo no corresponde a esta revisión.");
        var attachment = await GetAsync<Attachment>($"{Questions}/{question.Id:D}/images/{image.Index}", cancellationToken);
        if (attachment.MimeType != image.MimeType || attachment.Base64 is not { Length: > 0 and <= 2_800_000 })
            throw new WorkflowApprovalException("La imagen del prototipo no se pudo verificar.");

        byte[] bytes;
        try { bytes = Convert.FromBase64String(attachment.Base64); }
        catch (FormatException) { throw new WorkflowApprovalException("La imagen del prototipo no se pudo verificar."); }
        var expectedFormat = image.MimeType == "image/png"
            ? bytes.AsSpan().StartsWith(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 })
            : bytes.AsSpan().StartsWith(new byte[] { 255, 216, 255 });
        if (!expectedFormat || bytes.Length > 2_000_000 ||
            !Convert.ToHexString(SHA256.HashData(bytes)).Equals(image.Sha256, StringComparison.OrdinalIgnoreCase))
            throw new WorkflowApprovalException("La imagen del prototipo no coincide con la revisión.");
        return bytes;
    }

    public async Task<WorkflowAnswerResult> AnswerAsync(WorkflowApprovalDetail question, string decision, string comment,
        CancellationToken cancellationToken)
    {
        var token = _accessToken ?? throw SignInRequired();
        VerifyDetail(question.Id, question);
        if (question.State != "pending" || question.Revision != question.CurrentRevision)
            throw new WorkflowApprovalException("Volvé a abrir la revisión vigente antes de responder.");
        comment = comment.Trim();
        if (decision is not ("approve" or "request_changes") || comment.Length > 2000 ||
            (decision == "request_changes" && comment.Length == 0))
            throw new WorkflowApprovalException("Indicá qué necesitás modificar en hasta 2000 caracteres.");

        var expected = new WorkflowApprovalResponse(decision, comment);
        try
        {
            var saved = await SendAsync<WorkflowApprovalDetail>(HttpMethod.Post, $"{Questions}/{question.Id:D}/answer",
                new { question.Revision, question.Hash, decision, comment }, token, cancellationToken);
            var result = CompareAnswer(question, expected, VerifyDetail(question.Id, saved));
            if (result.Status == WorkflowAnswerStatus.Confirmed)
                return result;
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested && NeedsAnswerReadback(error))
        {
            // An interrupted response or conflict requires a fresh read of the same ID before another submission.
        }

        try
        {
            var current = await DetailAsync(question.Id, cancellationToken);
            return CompareAnswer(question, expected, current);
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested && IsUncertain(error))
        {
            return new(WorkflowAnswerStatus.Unconfirmed, null);
        }
    }

    private static WorkflowAnswerResult CompareAnswer(WorkflowApprovalDetail displayed, WorkflowApprovalResponse expected,
        WorkflowApprovalDetail current)
    {
        if (current.Revision != displayed.Revision || current.CurrentRevision != displayed.Revision || current.Hash != displayed.Hash)
            return new(WorkflowAnswerStatus.Changed, current);
        if (current.State == "answered" && current.Answer == expected)
            return new(current.AnsweredAt is null ? WorkflowAnswerStatus.Unconfirmed : WorkflowAnswerStatus.Confirmed, current);
        return new(current.State == "pending" ? WorkflowAnswerStatus.Pending : WorkflowAnswerStatus.Changed, current);
    }

    private async Task<T> GetAsync<T>(string path, CancellationToken cancellationToken)
    {
        var token = _accessToken ?? throw SignInRequired();
        try { return await SendAsync<T>(HttpMethod.Get, path, null, token, cancellationToken); }
        catch (WorkflowApprovalException error) when (error.Status == HttpStatusCode.Unauthorized)
        {
            var refresh = _refreshToken;
            ClearSession();
            if (refresh is null) throw SignInRequired();
            try
            {
                var session = await SendAsync<Session>(HttpMethod.Post, "auth/refresh", new { refreshToken = refresh }, null, cancellationToken);
                SetSession(session);
                var result = await SendAsync<T>(HttpMethod.Get, path, null, _accessToken, cancellationToken);
                SaveSession();
                return result;
            }
            catch (WorkflowApprovalException failure) when (failure.Status == HttpStatusCode.Unauthorized)
            {
                ClearSession();
                sessionStore?.Clear();
                throw SignInRequired();
            }
        }
    }

    private async Task<T> SendAsync<T>(HttpMethod method, string path, object? body, string? token, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(method, new Uri(Api, path));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (body is not null) request.Content = JsonContent.Create(body, options: Json);
        using var response = await http.SendAsync(request, cancellationToken);
        if (!response.IsSuccessStatusCode)
        {
            var message = response.StatusCode switch
            {
                HttpStatusCode.Unauthorized when path == "auth/login" => "No se pudo iniciar sesión. Revisá tu usuario y contraseña.",
                HttpStatusCode.Unauthorized => "La sesión de XPortal venció. Volvé a ingresar.",
                HttpStatusCode.Forbidden => "Esta sesión no tiene acceso al Área CTO de XSoft.",
                HttpStatusCode.NotFound => "La consulta de WORKFLOW ya no está disponible.",
                HttpStatusCode.TooManyRequests => "XSoft limitó los intentos. Esperá y volvé a intentar.",
                _ => "XSoft no pudo completar la consulta. Actualizá la bandeja para verificar su estado.",
            };
            throw new WorkflowApprovalException(message, response.StatusCode);
        }
        try
        {
            var envelope = await response.Content.ReadFromJsonAsync<Envelope>(Json, cancellationToken);
            if (envelope?.Success == true)
            {
                if (typeof(T) == typeof(JsonElement)) return (T)(object)envelope.Data;
                if (envelope.Data.ValueKind == JsonValueKind.Object &&
                    envelope.Data.Deserialize<T>(Json) is { } data) return data;
            }
        }
        catch (JsonException) { }
        throw new WorkflowApprovalException(InvalidResponse);
    }

    private static WorkflowApprovalDetail VerifyDetail(Guid id, WorkflowApprovalDetail detail)
    {
        if (id == Guid.Empty || detail.Id != id || detail.Revision < 1 || detail.CurrentRevision < detail.Revision ||
            detail.Hash is not { Length: 64 } || !detail.Hash.All(char.IsAsciiHexDigit) || detail.Images is not { Count: <= 4 })
            throw new WorkflowApprovalException(InvalidResponse);
        return detail;
    }

    private static WorkflowApprovalException SignInRequired() =>
        new("Ingresá con la cuenta de XPortal autorizada para el Área CTO.", HttpStatusCode.Unauthorized);

    private void SetSession(Session session)
    {
        _accessToken = ValidateToken(session.AccessToken);
        _refreshToken = session.RefreshToken is null ? null : ValidateToken(session.RefreshToken);
    }

    private static string ValidateToken(string? token) =>
        token is { Length: > 0 and <= 8192 } && token.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_' or '.' or '=')
            ? token : throw new WorkflowApprovalException(InvalidResponse);

    private void ClearSession() => (_accessToken, _refreshToken) = (null, null);

    private void SaveSession()
    {
        if (_refreshToken is { } refresh) sessionStore?.Save(refresh);
        else sessionStore?.Clear();
    }

    private static bool IsRemoteFailure(Exception error) =>
        error is WorkflowApprovalException or HttpRequestException or OperationCanceledException;

    private static bool IsUncertain(Exception error) =>
        error is HttpRequestException or OperationCanceledException ||
        error is WorkflowApprovalException { Status: null or HttpStatusCode.RequestTimeout or >= HttpStatusCode.InternalServerError };

    private static bool NeedsAnswerReadback(Exception error) => IsUncertain(error) ||
        error is WorkflowApprovalException { Status: HttpStatusCode.Conflict or HttpStatusCode.Unauthorized };

    private sealed record Session(string AccessToken, string? RefreshToken);
    private sealed record Company(int Id);
    private sealed record Scope(Company? ActiveCompany, IReadOnlyList<Company>? Companies, IReadOnlyList<string>? Capabilities);
    private sealed record Envelope(bool Success, JsonElement Data);
    private sealed record Inbox(IReadOnlyList<WorkflowApprovalItem>? Items);
    private sealed record Attachment(string? MimeType, string? Base64);
}
