package app.audiostream.listener;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.util.AtomicFile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.function.IntToLongFunction;

final class ListenerLibrary {
    private static final int MAXIMUM_COVER_BYTES = 8 * 1024 * 1024;
    final ServerClient client;
    private final File downloads;
    final ProgressJournal progress;
    final String listener;
    final long generation;

    ListenerLibrary(Context context, Pairing server, String accountId, ServerClient client) {
        this.client = client;
        String scope = server.scope(accountId);
        downloads = new File(new File(context.getFilesDir(), "downloads"), scope);
        progress = new ProgressJournal(
                context.getSharedPreferences("progress-" + scope, Context.MODE_PRIVATE),
                (item, event) -> request("POST", "/api/items/" + Uri.encode(item) + "/progress", event),
                System::currentTimeMillis);
        listener = accountId;
        generation = client.generation();
    }

    boolean sameScope(ListenerLibrary other) {
        return other != null && client == other.client && listener.equals(other.listener)
                && generation == other.generation;
    }

    JSONObject request(String method, String path, JSONObject body) throws Exception {
        return client.request(method, path, body, listener, generation);
    }

    File track(String item, int index) {
        return new File(itemDir(item), index + ".audio");
    }

    static boolean matchesDownload(String item, JSONObject session, JSONObject saved, IntToLongFunction trackSize) {
        if (saved == null || !item.equals(session.optString("libraryItemId"))
                || !item.equals(saved.optString("libraryItemId"))
                || session.optDouble("duration") != saved.optDouble("duration")
                || !session.optString("audioRevision").equals(saved.optString("audioRevision"))) return false;
        JSONArray tracks = session.optJSONArray("tracks"), local = saved.optJSONArray("tracks");
        if (tracks == null || local == null || tracks.length() == 0 || tracks.length() != local.length()) return false;
        for (int i = 0; i < tracks.length(); i++) {
            JSONObject expected = tracks.optJSONObject(i), stored = local.optJSONObject(i);
            long bytes = trackSize.applyAsLong(i);
            if (expected == null || stored == null || bytes <= 0 || bytes != stored.optLong("sizeBytes", bytes)
                    || bytes != expected.optLong("sizeBytes", bytes) || expected.optString("ino").isEmpty()
                    || !expected.optString("ino").equals(stored.optString("ino"))
                    || expected.optDouble("duration") != stored.optDouble("duration")
                    || expected.optDouble("startOffset") != stored.optDouble("startOffset")) return false;
        }
        return true;
    }

    boolean canPlayDownload(String item, JSONObject session, JSONObject saved) {
        return matchesDownload(item, session, saved, index -> track(item, index).length());
    }

    TrackSource stream(String item, JSONObject session, int index) throws JSONException {
        String path = session.getJSONArray("tracks").getJSONObject(index).getString("streamUrl");
        return new TrackSource(range -> client.open("GET", path, null, listener, range, generation), () -> {
            try {
                return canPlayDownload(item, session, localSession(item)) ? track(item, index) : null;
            } catch (Exception invalidDownload) {
                return null;
            }
        });
    }

    JSONObject localSession(String item) throws Exception {
        AtomicFile manifest = new AtomicFile(new File(itemDir(item), "session.json"));
        if (!manifest.getBaseFile().exists()) return null;
        return new JSONObject(new String(manifest.readFully(), StandardCharsets.UTF_8));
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
