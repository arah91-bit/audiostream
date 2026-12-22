package app.audiostream.listener;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class PlaybackRecordingTest {
    private final PlaybackRecording recording = new PlaybackRecording("local-34", "cut-a", 3600, 2);

    @Test public void onlinePlaybackUsesTheMatchingDownloadBeforeTheServerDisconnects() {
        assertTrue(recording.useDownload("streaming-session", recording));
        assertFalse(recording.useDownload("streaming-session", new PlaybackRecording("local-34", "cut-b", 3600, 2)));
        assertFalse(recording.useDownload("streaming-session", null));
    }

    @Test public void offlineSessionsMustMatchTheItemAndRecording() {
        String sessionId = "offline-local-34";
        assertTrue(recording.useDownload(sessionId, new PlaybackRecording("local-34", "cut-a", 3600, 2)));
        assertFalse(recording.useDownload("offline-local-35", recording));
        assertFalse(recording.useDownload(sessionId, null));
        assertFalse(recording.useDownload(sessionId, new PlaybackRecording("local-35", "cut-a", 3600, 2)));
        assertFalse(recording.useDownload(sessionId, new PlaybackRecording("local-34", "cut-b", 3600, 2)));
        assertFalse(recording.useDownload(sessionId, new PlaybackRecording("local-34", "", 3600, 2)));
        assertFalse(recording.useDownload(sessionId, new PlaybackRecording("local-34", "cut-a", 3700, 2)));
        assertFalse(recording.useDownload(sessionId, new PlaybackRecording("local-34", "cut-a", 3600, 1)));
    }

    @Test public void streamMustIdentifyTheExactItemAndTrackOnThePairedServer() {
        assertTrue(recording.ownsStream("track_1", "/api/player/stream/local-34/track_1"));
        for (String path : new String[] {
                "https://other.test/api/player/stream/local-34/track_1",
                "/api/player/stream/local-35/track_1", "/api/player/stream/local-34/track_2",
                "/api/player/download/local-34/track_1", "/api/player/stream/local-34/track_1?q=1",
                "/api/player/stream/local-34/track_1#part", "/api/auth/me" }) {
            assertFalse(path, recording.ownsStream("track_1", path));
        }
        for (String segment : new String[] {"", "..", "../other", "a%2Fb", "a/b", "x?y", "x#y"}) {
            assertFalse(recording.ownsStream(segment, "/api/player/stream/local-34/" + segment));
            assertThrows(IllegalArgumentException.class, () -> new PlaybackRecording(segment, "", 3600, 2));
        }
    }

    @Test public void mostRecentActivityWinsUnlessStartingAnExplicitReadAlongPassage() {
        assertTrue(PlaybackRecording.resumeSaved(false, 100, 200));
        assertFalse(PlaybackRecording.resumeSaved(false, 200, 100));
        assertFalse(PlaybackRecording.resumeSaved(false, 200, 200));
        assertFalse(PlaybackRecording.resumeSaved(true, 0, 200));
        assertFalse(PlaybackRecording.resumeSaved(true, 100, 200));
    }
}
