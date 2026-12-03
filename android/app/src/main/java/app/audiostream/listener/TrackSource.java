package app.audiostream.listener;

import android.media.MediaDataSource;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class TrackSource extends MediaDataSource {
    private static final int BLOCK_SIZE = 256 * 1024;
    private static final Pattern CONTENT_RANGE = Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+)");
    private final ServerClient client;
    private final String path;
    private final String listener;
    private final long generation;
    private final byte[] buffer = new byte[BLOCK_SIZE];
    private long size = -1;
    private long start = -1;
    private int length;
    private volatile boolean closed;

    TrackSource(ListenerLibrary account, String path) {
        this.client = account.client;
        this.path = path;
        listener = account.listener;
        generation = account.generation;
    }

    @Override public synchronized long getSize() throws IOException {
        if (size == -1) load(0);
        return size;
    }

    @Override public synchronized int readAt(long offset, byte[] target, int targetStart, int count) throws IOException {
        if (closed) throw new IOException("Track closed");
        if (count == 0) return 0;
        if (offset >= getSize()) return -1;
        if (offset < start || offset >= start + length) load(offset);
        int copyLength = Math.min(count, length - (int) (offset - start));
        System.arraycopy(buffer, (int) (offset - start), target, targetStart, copyLength);
        return copyLength;
    }

    private void load(long offset) throws IOException {
        long blockStart = offset / BLOCK_SIZE * BLOCK_SIZE;
        HttpURLConnection connection = client.open("GET", path, null, listener,
                "bytes=" + blockStart + "-" + (blockStart + BLOCK_SIZE - 1), generation);
        try (InputStream input = connection.getInputStream()) {
            String range = connection.getHeaderField("Content-Range");
            Matcher matcher = CONTENT_RANGE.matcher(range == null ? "" : range);
            if (connection.getResponseCode() != 206 || !matcher.matches()
                    || Long.parseLong(matcher.group(1)) != blockStart) {
                throw new IOException("Server did not return the requested audio range");
            }
            long count = Long.parseLong(matcher.group(2)) - blockStart + 1;
            long total = Long.parseLong(matcher.group(3));
            if (count <= 0 || count != Math.min(BLOCK_SIZE, total - blockStart)
                    || (size != -1 && size != total)) {
                throw new IOException("Invalid audio range");
            }
            int read = 0;
            while (read < count) {
                int chunk = input.read(buffer, read, (int) count - read);
                if (chunk < 0) throw new IOException("Incomplete audio range");
                read += chunk;
            }
            length = read;
            start = blockStart;
            size = total;
        } finally {
            connection.disconnect();
        }
    }

    @Override public void close() {
        closed = true;
    }
}
