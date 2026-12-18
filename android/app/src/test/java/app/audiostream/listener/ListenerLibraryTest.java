package app.audiostream.listener;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ListenerLibraryTest {
    private static JSONObject session(String id) throws JSONException {
        JSONArray tracks = new JSONArray();
        for (int i = 0; i < 2; i++) {
            tracks.put(new JSONObject().put("ino", "part-" + i).put("startOffset", i * 60).put("duration", 60));
        }
        return new JSONObject().put("libraryItemId", "book-1").put("sessionId", id)
                .put("duration", 120).put("currentTime", 0).put("tracks", tracks);
    }

    @Test public void onlineSessionPlaysTheSameRecordingLocallyEvenWithANewerPosition() throws Exception {
        JSONObject online = session("server-session").put("currentTime", 80);
        JSONObject local = session("offline-book-1");
        assertTrue(ListenerLibrary.matchesDownload("book-1", online, local, i -> 500));
        assertFalse(ListenerLibrary.matchesDownload("book-1", online, local, i -> i == 1 ? 0 : 500));
        assertFalse(ListenerLibrary.matchesDownload("book-2", online, local, i -> 500));
        assertFalse(ListenerLibrary.matchesDownload("book-1", online, null, i -> 500));
        local.getJSONArray("tracks").getJSONObject(1).put("ino", "replacement");
        assertFalse(ListenerLibrary.matchesDownload("book-1", online, local, i -> 500));
    }
}
