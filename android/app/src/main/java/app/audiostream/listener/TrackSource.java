package app.audiostream.listener;

import android.media.MediaDataSource;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;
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
    private final Supplier<File> download;
    private RandomAccessFile local;
    private volatile boolean usingDownload;

    boolean isUsingDownload() { return usingDownload; }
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
    private final InitialRange initial = new InitialRange();
    private boolean initialStarted;
    private volatile Future<byte[]> pendingBlock;
    private long pendingStart;
    private long size = -1;
    private volatile boolean closed;

    TrackSource(RangeRequest request) {
        this(request, () -> null);
    }

    TrackSource(RangeRequest request, Supplier<File> download) {
        this.request = request;
        this.download = download;
    }

    @Override public synchronized long getSize() throws IOException {
        if (closed) throw new IOException("Track closed");
        if (!initialStarted) {
            // Keep the same range request and cache as normal playback, but
            // let the decoder inspect the header while the body is arriving.
            synchronized (readAhead) {
                if (closed) throw new IOException("Track closed");
                initialStarted = true;
                readAhead.execute(() -> {
                    try {
                        Range first = load(0, -1);
                        initial.publish(first, first.bytes.length);
                    } catch (IOException | RuntimeException failure) {
                        initial.fail(failure);
                    }
                });
            }
        }
        if (size == -1) size = initial.await(0).total;
        return size;
    }

    @Override public synchronized int readAt(long offset, byte[] target, int targetStart, int count) throws IOException {
        if (count == 0) return 0;
        if (offset >= getSize()) return -1;
        long blockStart = offset / BLOCK_SIZE * BLOCK_SIZE;
        byte[] block = blocks.get(blockStart);
        if (blockStart == 0 && !initial.cached) {
            int end = (int) offset + Math.min(count, BLOCK_SIZE);
            block = initial.await(end).bytes;
            if (initial.releaseIfComplete(block)) blocks.put(0L, block);
        } else if (block == null) {
            block = readBlock(blockStart);
            if (closed) throw new IOException("Track closed");
            blocks.put(blockStart, block);
        }
        int blockOffset = (int) (offset - blockStart);
        int copyLength = Math.min(count, block.length - blockOffset);
        System.arraycopy(block, blockOffset, target, targetStart, copyLength);
        if (size - blockStart > BLOCK_SIZE) {
            prefetch(blockStart + BLOCK_SIZE);
        }
        return copyLength;
    }

    private byte[] readBlock(long blockStart) throws IOException {
        while (pendingBlock != null && pendingStart == blockStart) {
            try {
                byte[] block = pendingBlock.get(250, TimeUnit.MILLISECONDS);
                pendingBlock = null;
                return block;
            } catch (TimeoutException waiting) {
                // A disconnected server can leave read-ahead waiting until the socket
                // times out. Let the decoder use a completed download in the meantime.
                Range saved = readDownload(blockStart, size);
                if (saved != null) {
                    pendingBlock.cancel(true);
                    pendingBlock = null;
                    return saved.bytes;
                }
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
        Range saved = readDownload(blockStart, expectedSize);
        if (saved != null) return saved;
        try {
            Range streamed = requestRange(blockStart, expectedSize);
            usingDownload = false;
            return streamed;
        } catch (IOException failure) {
            // A download can finish while a range is already in flight.
            saved = readDownload(blockStart, expectedSize);
            if (saved != null) return saved;
            throw failure;
        }
    }

    private Range requestRange(long blockStart, long expectedSize) throws IOException {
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
            Range result = new Range(buffer, total);
            if (expectedSize == -1) initial.publish(result, 0);
            int read = 0;
            while (read < count) {
                int chunk = input.read(buffer, read, (int) count - read);
                if (chunk < 0) throw new IOException("Incomplete audio range");
                read += chunk;
                if (expectedSize == -1 && read < count) initial.publish(result, read);
            }
            return result;
        } catch (NumberFormatException failure) {
            throw new IOException("Invalid audio range", failure);
        } finally {
            connection.disconnect();
        }
    }

    // A download may finish after MediaPlayer opens the stream. Adopt it at
    // the next missing range without resetting the decoder or its position.
    private Range readDownload(long start, long expectedSize) throws IOException {
        synchronized (readAhead) {
            if (closed) throw new IOException("Track closed");
            try {
                if (local == null) {
                    File file = download.get();
                    if (file == null) return null;
                    local = new RandomAccessFile(file, "r");
                }
                long total = local.length();
                if (start >= total || (expectedSize != -1 && total != expectedSize)) return null;
                byte[] bytes = new byte[(int) Math.min(BLOCK_SIZE, total - start)];
                local.seek(start);
                local.readFully(bytes);
                usingDownload = true;
                return new Range(bytes, total);
            } catch (IOException unavailable) {
                // A removed or unreadable download can still stream.
                return null;
            }
        }
    }

    @Override public void close() {
        synchronized (readAhead) {
            closed = true;
            initial.fail(new IOException("Track closed"));
            Future<byte[]> pending = pendingBlock;
            if (pending != null) pending.cancel(true);
            readAhead.shutdownNow();
            if (local != null) {
                try { local.close(); } catch (IOException ignored) {}
                local = null;
            }
        }
    }

    // Separate monitor: readAt holds the TrackSource lock while it waits.
    // Only publish bytes after the range has been validated and read.
    private static final class InitialRange {
        private Range range;
        private int available;
        private IOException failure;
        private boolean cached;

        synchronized void publish(Range next, int length) {
            if (failure != null) return;
            if (range != null && range.total != next.total) {
                fail(new IOException("Audio size changed"));
                return;
            }
            range = next;
            available = length;
            notifyAll();
        }

        synchronized void fail(Exception cause) {
            failure = new IOException("Unable to read first audio range", cause);
            notifyAll();
        }

        synchronized Range await(int end) throws IOException {
            while (failure == null && (range == null || available < Math.min(end, range.bytes.length))) {
                try {
                    wait();
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Audio range read interrupted", stopped);
                }
            }
            if (failure != null) throw failure;
            return range;
        }

        synchronized boolean releaseIfComplete(byte[] block) {
            // An interrupted stream can be replaced by a completed download.
            // Only put the fully populated array into the shared block cache.
            if (range.bytes != block || available != block.length) return false;
            cached = true;
            range = null;
            return true;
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
