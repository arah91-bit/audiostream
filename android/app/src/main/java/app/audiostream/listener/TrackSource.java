package app.audiostream.listener;

import android.media.MediaDataSource;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class TrackSource extends MediaDataSource {
    private static final int BLOCK_SIZE = 256 * 1024;
    private static final int CACHED_BLOCKS = 8;
    private static final Pattern CONTENT_RANGE = Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+)");

    interface RangeRequest {
        HttpURLConnection open(String range) throws IOException;
    }

    private final RangeRequest request;
    private final Map<Long, byte[]> blocks = new LinkedHashMap<>(CACHED_BLOCKS + 1, 1, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<Long, byte[]> eldest) {
            return size() > CACHED_BLOCKS;
        }
    };
    private final ExecutorService readAhead = Executors.newSingleThreadExecutor(task -> {
        Thread worker = new Thread(task, "AudioStream range read-ahead");
        worker.setDaemon(true);
        return worker;
    });
    private volatile Future<byte[]> pendingBlock;
    private long pendingStart;
    private long size = -1;
    private volatile boolean closed;

    TrackSource(ListenerLibrary account, String path) {
        this(range -> account.client.open("GET", path, null, account.listener, range, account.generation));
    }

    TrackSource(RangeRequest request) {
        this.request = request;
    }

    @Override public synchronized long getSize() throws IOException {
        if (closed) throw new IOException("Track closed");
        if (size == -1) {
            Range first = load(0, -1);
            blocks.put(0L, first.bytes);
            size = first.total;
        }
        return size;
    }

    @Override public synchronized int readAt(long offset, byte[] target, int targetStart, int count) throws IOException {
        if (count == 0) return 0;
        if (offset >= getSize()) return -1;
        long blockStart = offset / BLOCK_SIZE * BLOCK_SIZE;
        byte[] block = blocks.get(blockStart);
        if (block == null) {
            block = readBlock(blockStart);
            if (closed) throw new IOException("Track closed");
            blocks.put(blockStart, block);
        }
        int blockOffset = (int) (offset - blockStart);
        int copyLength = Math.min(count, block.length - blockOffset);
        System.arraycopy(block, blockOffset, target, targetStart, copyLength);
        if (size - blockStart > BLOCK_SIZE && blockOffset + copyLength >= BLOCK_SIZE / 2) {
            prefetch(blockStart + BLOCK_SIZE);
        }
        return copyLength;
    }

    private byte[] readBlock(long blockStart) throws IOException {
        if (pendingBlock != null && pendingStart == blockStart) {
            try {
                byte[] block = pendingBlock.get();
                pendingBlock = null;
                return block;
            } catch (CancellationException failure) {
                throw new IOException("Track closed", failure);
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                throw new IOException("Audio range read interrupted", failure);
            } catch (ExecutionException failure) {
                pendingBlock = null;
                // A speculative read may fail transiently. Retry when the decoder needs it.
                if (closed) throw new IOException("Track closed", failure);
            }
        }
        return load(blockStart, size).bytes;
    }

    private void prefetch(long nextStart) {
        if (blocks.containsKey(nextStart)) return;
        if (pendingBlock != null && (pendingStart == nextStart || !pendingBlock.isDone())) return;
        synchronized (readAhead) {
            if (closed) return;
            long expectedSize = size;
            pendingStart = nextStart;
            pendingBlock = readAhead.submit(() -> load(nextStart, expectedSize).bytes);
        }
    }

    private Range load(long blockStart, long expectedSize) throws IOException {
        HttpURLConnection connection = request.open("bytes=" + blockStart + "-" + (blockStart + BLOCK_SIZE - 1));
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
                    || (expectedSize != -1 && expectedSize != total)) {
                throw new IOException("Invalid audio range");
            }
            byte[] buffer = new byte[(int) count];
            int read = 0;
            while (read < count) {
                int chunk = input.read(buffer, read, (int) count - read);
                if (chunk < 0) throw new IOException("Incomplete audio range");
                read += chunk;
            }
            return new Range(buffer, total);
        } catch (NumberFormatException failure) {
            throw new IOException("Invalid audio range", failure);
        } finally {
            connection.disconnect();
        }
    }

    @Override public void close() {
        synchronized (readAhead) {
            closed = true;
            Future<byte[]> pending = pendingBlock;
            if (pending != null) pending.cancel(true);
            readAhead.shutdownNow();
        }
    }

    private static final class Range {
        final byte[] bytes;
        final long total;

        Range(byte[] bytes, long total) {
            this.bytes = bytes;
            this.total = total;
        }
    }
}
