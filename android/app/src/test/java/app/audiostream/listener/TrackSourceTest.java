package app.audiostream.listener;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class TrackSourceTest {
    private static final int BLOCK_SIZE = 256 * 1024;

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
            assertEquals(1, track.readAt(BLOCK_SIZE / 2, sample, 0, 1));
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
