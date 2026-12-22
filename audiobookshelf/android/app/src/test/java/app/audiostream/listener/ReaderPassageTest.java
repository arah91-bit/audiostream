package app.audiostream.listener;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;

public class ReaderPassageTest {
    private static JSONObject session() throws JSONException {
        JSONArray tracks = new JSONArray();
        for (int i = 0; i < 2; i++) {
            tracks.put(new JSONObject().put("ino", String.valueOf(i))
                    .put("streamUrl", "/api/player/stream/book-1/" + i)
                    .put("duration", 60).put("startOffset", i * 60));
        }
        return new JSONObject().put("libraryItemId", "book-1").put("sessionId", "session-1")
                .put("title", "Test").put("currentTime", 102).put("duration", 120).put("tracks", tracks);
    }

    @Test public void aOneTimeSeekOverridesTheSessionEvenAtZeroAndAtATrackBoundary() throws Exception {
        for (double time : new double[]{0, 60, 70.25}) {
            JSONObject source = session().put("passageTime", time);
            ReaderPassage passage = ReaderPassage.parse(source, true);
            assertFalse(passage.local());
            JSONObject opened = passage.playbackSession(null);
            assertEquals("session-1", opened.getString("sessionId"));
            assertEquals(time, opened.getDouble("currentTime"), 0);
            assertFalse(opened.has("passageTime"));
            assertEquals(102, source.getDouble("currentTime"), 0);
        }
        assertEquals(119.75, ReaderPassage.parse(session().put("passageTime", 120), true).time(), 0);
    }

    @Test public void offlineSeekUsesTheSelectedListenersDownloadWithoutModifyingIt() throws Exception {
        for (boolean connected : new boolean[]{true, false}) {
            JSONObject source = session().put("passageTime", 0).put("sessionId", "offline-book-1");
            source.remove("tracks");
            ReaderPassage passage = ReaderPassage.parse(source, connected);
            JSONObject downloaded = session().put("sessionId", "offline-book-1").put("title", "Downloaded");
            JSONObject opened = passage.playbackSession(downloaded);
            assertEquals("Downloaded", opened.getString("title"));
            assertEquals(0, opened.getDouble("currentTime"), 0);
            assertFalse(opened.has("passageTime"));
            assertEquals(102, downloaded.getDouble("currentTime"), 0);
            assertThrows(JSONException.class, () -> passage.playbackSession(null));
            assertThrows(JSONException.class, () -> passage.playbackSession(session().put("libraryItemId", "other")));
            assertThrows(JSONException.class, () -> passage.playbackSession(session().put("duration", 130)));
        }
    }

    @Test public void rejectsMissingInvalidAndUncoveredPositions() throws Exception {
        assertThrows(JSONException.class, () -> ReaderPassage.parse(session(), true));
        for (Object time : new Object[]{JSONObject.NULL, -1, 121, "0", "Infinity", true}) {
            assertThrows(JSONException.class, () -> ReaderPassage.parse(session().put("passageTime", time), true));
        }
        JSONObject source = session().put("passageTime", 65);
        source.getJSONArray("tracks").getJSONObject(1).put("startOffset", 70);
        assertThrows(JSONException.class, () -> ReaderPassage.parse(source, true));
    }

    @Test public void allowsFilenameTrackIdentifiersButRejectsPathSegments() throws Exception {
        for (String ino : new String[]{"fixture.wav", ".", "..", "../path", "part%2F1", "chapter?x=1"}) {
            JSONObject source = session().put("passageTime", 12);
            source.getJSONArray("tracks").getJSONObject(0).put("ino", ino)
                    .put("streamUrl", "/api/player/stream/book-1/" + ino);
            if (ino.equals("fixture.wav")) assertEquals(12, ReaderPassage.parse(source, true).time(), 0);
            else assertThrows(JSONException.class, () -> ReaderPassage.parse(source, true));
        }
    }

    @Test public void rejectsUnrelatedStreamsIncludingOnLaterTracks() throws Exception {
        for (String url : new String[]{"https://example.org/stream", "/api/owner/secret",
                "/api/player/stream/book-2/1", "/api/player/stream/book-1/../other",
                "/api/player/stream/book-1/1?redirect=other"}) {
            JSONObject source = session().put("passageTime", 1);
            source.getJSONArray("tracks").getJSONObject(1).put("streamUrl", url);
            assertThrows(JSONException.class, () -> ReaderPassage.parse(source, true));
        }
        assertThrows(JSONException.class, () -> ReaderPassage.parse(
                session().put("libraryItemId", "../other").put("passageTime", 1), true));
    }
}
