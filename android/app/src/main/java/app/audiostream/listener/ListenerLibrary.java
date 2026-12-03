package app.audiostream.listener;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.AtomicFile;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

final class ListenerLibrary {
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

    void record(String itemId, double position, double duration, boolean finished) throws Exception {
        synchronized (progress) {
            long changedAt = System.currentTimeMillis();
            String previous = localPosition(itemId);
            if (previous != null) changedAt = Math.max(changedAt, new JSONObject(previous).getLong("changedAt") + 1);
            JSONObject event = new JSONObject().put("currentTime", position).put("duration", duration)
                    .put("changedAt", changedAt).put("isFinished", finished);
            if (!progress.edit().putString("pending:" + itemId, event.toString())
                    .putString("position:" + itemId, event.toString()).commit()) {
                throw new IOException("Could not save listening progress");
            }
        }
    }

    void flush() throws Exception {
        for (String key : progress.getAll().keySet()) {
            if (!key.startsWith("pending:")) continue;
            String item = key.substring("pending:".length());
            String event = pendingPosition(item);
            if (event == null) continue;
            JSONObject response = request("POST", "/api/items/" + Uri.encode(item) + "/progress",
                    new JSONObject(event));
            if (!response.optBoolean("ok")) continue;
            synchronized (progress) {
                if (!event.equals(pendingPosition(item))) continue;
                SharedPreferences.Editor update = progress.edit().remove(key);
                JSONObject winning = response.optJSONObject("position");
                if (winning != null) {
                    JSONObject position = new JSONObject(event)
                            .put("currentTime", winning.getDouble("currentTime"))
                            .put("changedAt", winning.getLong("lastUpdate"))
                            .put("isFinished", winning.getBoolean("isFinished"));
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

    JSONObject localSession(String item) throws Exception {
        AtomicFile manifest = new AtomicFile(new File(itemDir(item), "session.json"));
        if (!manifest.getBaseFile().exists()) return null;
        return new JSONObject(new String(manifest.readFully(), StandardCharsets.UTF_8));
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

    private File itemDir(String item) {
        return new File(downloads, Pairing.digest(item));
    }
}
