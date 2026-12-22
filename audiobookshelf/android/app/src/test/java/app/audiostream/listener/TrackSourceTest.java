package app.audiostream.listener;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.file.Files;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class TrackSourceTest {
    private static final int BLOCK_SIZE = 256 * 1024;
    @Rule public final TemporaryFolder files = new TemporaryFolder();

    @Test public void completedDownloadUnblocksDecoderWaitingOnStalledReadAhead() throws Exception {
        File audio = files.newFile();
        byte[] bytes = new byte[2 * BLOCK_SIZE];
        bytes[BLOCK_SIZE] = 42;
        Files.write(audio.toPath(), bytes);
        AtomicReference<File> completed = new AtomicReference<>();
        CountDownLatch prefetchStarted = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        var decoder = Executors.newSingleThreadExecutor();
        try (TrackSource track = new TrackSource(range -> {
            if (range.startsWith("bytes=" + BLOCK_SIZE + "-")) {
                prefetchStarted.countDown();
                try {
                    release.await();
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    throw new IOException(stopped);
                }
                throw new IOException("Server unavailable");
            }
            return rangeResponse(range, 2);
        }, completed::get)) {
            byte[] sample = new byte[1];
            assertEquals(1, track.readAt(0, sample, 0, 1));
            assertTrue(prefetchStarted.await(1, TimeUnit.SECONDS));
            var read = decoder.submit(() -> track.readAt(BLOCK_SIZE, sample, 0, 1));
            completed.set(audio);
            assertEquals(1, (int) read.get(2, TimeUnit.SECONDS));
            assertEquals(42, sample[0]);
        } finally {
            release.countDown();
            decoder.shutdownNow();
        }
    }

    @Test public void interruptedRangeCanFinishFromANewlyCompletedDownload() throws Exception {
        File audio = files.newFile();
        byte[] bytes = new byte[4 * BLOCK_SIZE];
        bytes[3 * BLOCK_SIZE] = 70;
        Files.write(audio.toPath(), bytes);
        AtomicReference<File> completed = new AtomicReference<>();
        try (TrackSource track = new TrackSource(range -> {
            if (range.startsWith("bytes=" + 3 * BLOCK_SIZE + "-")) {
                completed.set(audio);
                throw new IOException("Server disconnected during the range request");
            }
            return rangeResponse(range, 4);
        }, completed::get)) {
            byte[] sample = new byte[1];
            assertEquals(1, track.readAt(0, sample, 0, 1));
            assertEquals(1, track.readAt(3 * BLOCK_SIZE, sample, 0, 1));
            assertEquals(70, sample[0]);
        }
    }

    @Test public void streamKeepsPlayingWhenTheDownloadFinishesAndTheServerDisconnects() throws Exception {
        AtomicReference<File> completed = new AtomicReference<>();
        try (TrackSource track = new TrackSource(range -> {
            if (completed.get() != null) throw new IOException("Server disconnected");
            return rangeResponse(range, 4);
        }, completed::get)) {
            byte[] sample = new byte[1];
            assertEquals(1, track.readAt(0, sample, 0, 1));
            assertEquals(1, sample[0]);
            assertFalse(track.isUsingDownload());
            File audio = files.newFile();
            byte[] bytes = new byte[4 * BLOCK_SIZE];
            bytes[3 * BLOCK_SIZE + 7] = 56;
            Files.write(audio.toPath(), bytes);
            completed.set(audio);
            // Seek beyond the decoder's prefetched block.
            assertEquals(1, track.readAt(3 * BLOCK_SIZE + 7, sample, 0, 1));
            assertEquals(56, sample[0]);
            assertTrue(track.isUsingDownload());
        }
    }

    @Test public void repeatedReadsAcrossTwoBlocksReuseRanges() throws Exception {
        List<String> requests = new CopyOnWriteArrayList<>();
        try (TrackSource track = new TrackSource(range -> {
            requests.add(range);
            return rangeResponse(range, 2);
        })) {
            byte[] sample = new byte[1];
            for (int pass = 0; pass < 4; pass++) {
                assertEquals(1, track.readAt(0, sample, 0, 1));
                assertEquals(1, sample[0]);
                assertEquals(1, track.readAt(BLOCK_SIZE, sample, 0, 1));
                assertEquals(2, sample[0]);
            }
            assertEquals(List.of("bytes=0-262143", "bytes=262144-524287"), requests);
        }
    }

    @Test public void startsLoadingTheFollowingRangeBeforeItIsNeeded() throws Exception {
        CountDownLatch readAheadStarted = new CountDownLatch(1);
        try (TrackSource track = new TrackSource(range -> {
            if (range.equals("bytes=262144-524287")) readAheadStarted.countDown();
            return rangeResponse(range, 2);
        })) {
            byte[] sample = new byte[1];
            assertEquals(1, track.readAt(0, sample, 0, 1));
            assertTrue("The next range must start before the decoder asks for it",
                    readAheadStarted.await(1, TimeUnit.SECONDS));
            assertEquals(1, track.readAt(BLOCK_SIZE, sample, 0, 1));
            assertEquals(2, sample[0]);
        }
    }

    private static HttpURLConnection rangeResponse(String range, int blockCount) {
        int start = Integer.parseInt(range.substring("bytes=".length(), range.indexOf('-')));
        return new HttpURLConnection(null) {
            @Override public int getResponseCode() { return 206; }
            @Override public String getHeaderField(String name) {
                return "bytes " + start + "-" + (start + BLOCK_SIZE - 1) + "/" + (blockCount * BLOCK_SIZE);
            }
            @Override public InputStream getInputStream() {
                byte[] bytes = new byte[BLOCK_SIZE];
                bytes[0] = (byte) (start / BLOCK_SIZE + 1);
                return new ByteArrayInputStream(bytes);
            }
            @Override public void connect() {}
            @Override public void disconnect() {}
            @Override public boolean usingProxy() { return false; }
        };
    }
}
