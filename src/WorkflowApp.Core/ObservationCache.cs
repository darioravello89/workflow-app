using System.Text.Json;

namespace WorkflowApp.Core;

public sealed class ObservationCache(string path, PilotOptions options)
{
    private static readonly JsonSerializerOptions Format = new(JsonSerializerDefaults.Web);
    private const int SchemaVersion = 1;
    private readonly string _scope = $"{options.BoardId}/{options.LaneId}/{string.Join(',', options.QaLaneIds.Order())}";

    public PilotSnapshot Load()
    {
        try
        {
            if (!File.Exists(path)) return PilotSnapshot.Empty;
            using var file = File.OpenRead(path);
            var stored = JsonSerializer.Deserialize<Envelope>(file, Format);
            if (stored?.Version == SchemaVersion && stored.Scope == _scope && stored.Snapshot?.Cards is not null)
                return stored.Snapshot with
                {
                    Warning = "Mostrando la última lectura local.",
                    Cards = stored.Snapshot.Cards.Select(card => card with { IsStale = true }).ToArray()
                };
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return PilotSnapshot.Empty with { Warning = "No se pudo leer la caché del piloto." };
        }
        return PilotSnapshot.Empty;
    }

    public async Task SaveAsync(PilotSnapshot snapshot, CancellationToken ct)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, true))
            {
                await JsonSerializer.SerializeAsync(file, new Envelope(SchemaVersion, _scope, snapshot), Format, ct)
                    .ConfigureAwait(false);
                file.Flush(flushToDisk: true);
            }
            ct.ThrowIfCancellationRequested();
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }

    private sealed record Envelope(int Version, string Scope, PilotSnapshot Snapshot);
}
