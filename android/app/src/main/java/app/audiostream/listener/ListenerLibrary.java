package app.audiostream.listener;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.util.AtomicFile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

final class ListenerLibrary {
    private static final int MAXIMUM_COVER_BYTES = 8 * 1024 * 1024;
    final ServerClient client;
    private final File downloads;
    private final SharedPreferences progress;
    final String listener;
    final long generation;

    ListenerLibrary(Context context, Pairing server, String accountId, ServerClient client) {
        this.client = client;
        String scope = server.scope(accountId);
        downloads = new File(new File(context.getFilesDir(), "downloads"), scope);
        progress = context.getSharedPreferences("progress-" + scope, Context.MODE_PRIVATE);
        listener = accountId;
        generation = client.generation();
    }

    boolean sameScope(ListenerLibrary other) {
        return other != null && client == other.client && listener.equals(other.listener)
                && generation == other.generation;
    }

    String pendingPosition(String itemId) {
        return progress.getString("pending:" + itemId, null);
    }

    String localPosition(String itemId) {
        return progress.getString("position:" + itemId, null);
    }

    long record(PlaybackRecording recording, double position, boolean finished, double listened,
                long previousActivity) throws Exception {
        synchronized (progress) {
            String itemId = recording.item();
            long changedAt = Math.max(System.currentTimeMillis(), previousActivity + 1);
            String previous = localPosition(itemId);
            if (previous != null) changedAt = Math.max(changedAt, new JSONObject(previous).getLong("changedAt") + 1);
            JSONObject event = new JSONObject().put("currentTime", position).put("duration", recording.duration())
                    .put("audioRevision", recording.revision()).put("trackCount", recording.trackCount())
                    .put("changedAt", changedAt).put("isFinished", finished);
            String savedPosition = event.toString();
            String pending = pendingPosition(itemId);
            JSONArray intervals = pending == null ? null : new JSONObject(pending).optJSONArray("listening");
            if (intervals == null) intervals = new JSONArray();
            if (listened > 0) {
                intervals.put(new JSONObject().put("changedAt", changedAt).put("seconds", listened));
            }
            event.put("listening", intervals).put("timeListened", listened);
            if (!progress.edit().putString("pending:" + itemId, event.toString())
                    .putString("position:" + itemId, savedPosition).commit()) {
                throw new IOException("Could not save listening progress");
            }
            return changedAt;
        }
    }

    void flush() throws Exception {
        flushPending(progress, (item, change) ->
                request("POST", "/api/items/" + Uri.encode(item) + "/progress", change));
    }

    interface ProgressUpload {
        JSONObject send(String item, JSONObject change) throws Exception;
    }

    static void flushPending(SharedPreferences progress, ProgressUpload upload) throws Exception {
        pendingItems:
        for (String key : progress.getAll().keySet()) {
            if (!key.startsWith("pending:")) continue;
            String item = key.substring("pending:".length());
            String event = progress.getString(key, null);
            if (event == null) continue;
            JSONObject change = new JSONObject(event);
            change.remove("audioRevision");
            change.remove("trackCount");
            JSONArray intervals = change.optJSONArray("listening");
            // Keep large offline journals below the request size limit. All
            // batches share one checkpoint, each interval has its own timestamp.
            int count = intervals == null ? 0 : intervals.length();
            JSONObject response;
            int offset = 0;
            do {
                if (count > 256) {
                    JSONArray batch = new JSONArray();
                    for (int i = offset; i < Math.min(count, offset + 256); i++) batch.put(intervals.get(i));
                    change.put("listening", batch);
                }
                try {
                    response = upload.send(item, change);
                } catch (ServerClient.ResponseException failure) {
                    // The API can return 502 for a missing LibraryItem. Leave its
                    // checkpoint pending and let other books sync on this pass.
                    if (failure.status == 403 || failure.status == 404
                            || failure.status == 410 || failure.status == 502) continue pendingItems;
                    throw failure;
                }
                if (!response.optBoolean("ok")) break;
                offset += 256;
            } while (offset < count);
            if (!response.optBoolean("ok")) continue;
            synchronized (progress) {
                if (!event.equals(progress.getString(key, null))) continue;
                SharedPreferences.Editor update = progress.edit().remove(key);
                JSONObject winning = response.optJSONObject("position");
                if (winning != null) {
                    JSONObject position = new JSONObject(event)
                            .put("currentTime", winning.getDouble("currentTime"))
                            .put("changedAt", response.optLong("changedAt", winning.getLong("lastUpdate")))
                            .put("isFinished", winning.getBoolean("isFinished"));
                    position.remove("listening");
                    position.remove("timeListened");
                    update.putString("position:" + item, position.toString());
                }
                update.commit();
            }
        }
    }

    JSONObject request(String method, String path, JSONObject body) throws Exception {
        return client.request(method, path, body, listener, generation);
    }

    File track(String item, int index) {
        return new File(itemDir(item), index + ".audio");
    }

    TrackSource stream(PlaybackRecording recording, JSONObject session, int index) throws org.json.JSONException {
        String path = session.getJSONArray("tracks").getJSONObject(index).getString("streamUrl");
        return new TrackSource(range -> client.open("GET", path, null, listener, range, generation),
                () -> canPlayDownload(recording, session) ? track(recording.item(), index) : null);
    }

    JSONObject localSession(String item) throws Exception {
        AtomicFile manifest = new AtomicFile(new File(itemDir(item), "session.json"));
        if (!manifest.getBaseFile().exists()) return null;
        return new JSONObject(new String(manifest.readFully(), StandardCharsets.UTF_8));
    }

    boolean canPlayDownload(PlaybackRecording recording, JSONObject session) {
        String sessionId = session.optString("sessionId");
        try {
            String item = recording.item();
            JSONObject saved = localSession(item);
            if (saved == null || !recording.useDownload(sessionId, PlaybackRecording.from(saved))) return false;
            JSONArray local = saved.getJSONArray("tracks");
            JSONArray incoming = session.getJSONArray("tracks");
            for (int index = 0; index < local.length(); index++) {
                JSONObject stored = local.getJSONObject(index);
                JSONObject expected = incoming.getJSONObject(index);
                long bytes = track(item, index).length();
                if (bytes <= 0 || bytes != stored.optLong("sizeBytes", bytes) || bytes != expected.optLong("sizeBytes", bytes)
                        || !stored.getString("ino").equals(expected.getString("ino"))
                        || stored.getDouble("startOffset") != expected.getDouble("startOffset")) return false;
            }
            return true;
        } catch (Exception invalidDownload) {
            return false;
        }
    }

    Bitmap artwork(String item, String path, boolean connected) {
        if (!path.startsWith("/api/covers/")) return null;
        BitmapFactory.Options options = new BitmapFactory.Options();
        try {
            byte[] bytes = connected ? fetchArtwork(path) : null;
            if (bytes == null) {
                AtomicFile cover = coverFile(item, path);
                if (!cover.getBaseFile().isFile()) return null;
                bytes = cover.readFully();
            }
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            if (options.outWidth <= 0 || options.outHeight <= 0) return null;
            options.inSampleSize = 1;
            while (Math.max(options.outWidth, options.outHeight) / options.inSampleSize > 512) {
                options.inSampleSize *= 2;
            }
            options.inJustDecodeBounds = false;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        } catch (IOException | IllegalArgumentException failure) {
            return null;
        }
    }

    private AtomicFile coverFile(String item, String path) {
        return new AtomicFile(new File(itemDir(item), "cover-" + Pairing.digest(path)));
    }

    private byte[] fetchArtwork(String path) {
        try {
            HttpURLConnection connection = client.open("GET", path, null, listener, null, generation);
            try (InputStream input = connection.getInputStream()) {
                String type = connection.getContentType();
                if (connection.getResponseCode() != 200 || type == null || !type.startsWith("image/")
                        || connection.getContentLengthLong() > MAXIMUM_COVER_BYTES) return null;
                ByteArrayOutputStream data = new ByteArrayOutputStream();
                byte[] buffer = new byte[16 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (data.size() + count > MAXIMUM_COVER_BYTES) return null;
                    data.write(buffer, 0, count);
                }
                return data.size() == 0 ? null : data.toByteArray();
            } finally {
                connection.disconnect();
            }
        } catch (IOException | IllegalArgumentException failure) {
            return null;
        }
    }

    private void saveArtwork(String item, JSONObject session) {
        String path = session.optString("coverUrl", "");
        if (!path.startsWith("/api/covers/")) return;
        try {
            byte[] bytes = fetchArtwork(path);
            if (bytes == null) return;
            AtomicFile file = coverFile(item, path);
            FileOutputStream output = file.startWrite();
            try {
                output.write(bytes);
                file.finishWrite(output);
            } catch (IOException failure) {
                file.failWrite(output);
            }
        } catch (IOException ignored) {
            // Cover availability does not determine whether the downloaded audiobook can play.
        }
    }

    File[] manifests() {
        File[] items = downloads.listFiles(File::isDirectory);
        if (items == null) return new File[0];
        return Arrays.stream(items).map(item -> new File(item, "session.json"))
                .filter(File::isFile).toArray(File[]::new);
    }

    void download(String item) throws Exception {
        if (localSession(item) != null) return;
        JSONObject session = request("GET", "/api/player/" + Uri.encode(item)
                + "/download-session", null).getJSONObject("session");
        var tracks = session.getJSONArray("tracks");
        session.getJSONArray("chapters");
        if (tracks.length() == 0) throw new IOException("Book has no audio tracks");
        File directory = itemDir(item);
        if (!directory.mkdirs() && !directory.isDirectory()) throw new IOException("Could not create download");
        for (int index = 0; index < tracks.length(); index++) {
            String ino = tracks.getJSONObject(index).getString("ino");
            String path = "/api/player/download/" + Uri.encode(item) + "/" + Uri.encode(ino);
            HttpURLConnection connection = client.open("GET", path, null, listener, null, generation);
            AtomicFile audio = new AtomicFile(track(item, index));
            try (InputStream input = connection.getInputStream()) {
                if (connection.getResponseCode() != 200) throw new IOException("Expected a complete audio track");
                FileOutputStream output = audio.startWrite();
                try {
                    ServerClient.copy(input, output);
                    long written = output.getChannel().position();
                    long expected = connection.getContentLengthLong();
                    if (written == 0 || (expected != -1 && written != expected)) {
                        throw new IOException("Incomplete audio track");
                    }
                    audio.finishWrite(output);
                } catch (Exception error) {
                    audio.failWrite(output);
                    throw error;
                }
            } finally {
                connection.disconnect();
            }
        }
        saveArtwork(item, session);
        AtomicFile manifest = new AtomicFile(new File(directory, "session.json"));
        FileOutputStream output = manifest.startWrite();
        try {
            output.write(session.toString().getBytes(StandardCharsets.UTF_8));
            manifest.finishWrite(output);
        } catch (Exception error) {
            manifest.failWrite(output);
            throw error;
        }
    }

    void storeWebTrackChunk(String item, int index, long offset, byte[] bytes) throws IOException {
        if (index < 0 || offset < 0 || bytes.length > 256 * 1024 || client.generation() != generation) {
            throw new IOException("Invalid audio chunk");
        }
        File directory = itemDir(item);
        if (!directory.mkdirs() && !directory.isDirectory()) throw new IOException("Could not create download");
        File pending = new File(directory, index + ".incoming");
        try (java.io.RandomAccessFile writer = new java.io.RandomAccessFile(pending, "rw")) {
            if (offset == 0) writer.setLength(0);
            if (writer.length() != offset) throw new IOException("Unexpected audio chunk offset");
            writer.seek(offset);
            writer.write(bytes);
        }
    }

    void finishWebDownload(JSONObject session, org.json.JSONArray sizes) throws Exception {
        String item = session.getString("libraryItemId");
        var tracks = session.getJSONArray("tracks");
        session.getJSONArray("chapters");
        if (client.generation() != generation || tracks.length() == 0 || tracks.length() != sizes.length()) {
            throw new IOException("Incomplete download");
        }
        for (int index = 0; index < tracks.length(); index++) {
            File pending = new File(itemDir(item), index + ".incoming");
            if (pending.length() == 0 || pending.length() != sizes.getLong(index)) {
                throw new IOException("Incomplete audio track");
            }
        }
        for (int index = 0; index < tracks.length(); index++) {
            File pending = new File(itemDir(item), index + ".incoming");
            if (!pending.renameTo(track(item, index))) throw new IOException("Could not save downloaded audio");
        }
        saveArtwork(item, session);
        AtomicFile manifest = new AtomicFile(new File(itemDir(item), "session.json"));
        FileOutputStream output = manifest.startWrite();
        try {
            output.write(session.toString().getBytes(StandardCharsets.UTF_8));
            manifest.finishWrite(output);
        } catch (Exception failure) {
            manifest.failWrite(output);
            throw failure;
        }
    }

    void removeWebDownload(String item) throws IOException {
        File directory = itemDir(item);
        new AtomicFile(new File(directory, "session.json")).delete();
        File[] files = directory.listFiles();
        if (files == null) return;
        for (File file : files) java.nio.file.Files.deleteIfExists(file.toPath());
        java.nio.file.Files.deleteIfExists(directory.toPath());
    }

    private File itemDir(String item) {
        return new File(downloads, Pairing.digest(item));
    }
}
