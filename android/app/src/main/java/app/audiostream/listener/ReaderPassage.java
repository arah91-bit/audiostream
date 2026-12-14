package app.audiostream.listener;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** A one-time reader seek. Only the listener's own download supplies local track metadata. */
record ReaderPassage(String item, String title, double time, boolean local, JSONObject session) {
    static ReaderPassage parse(JSONObject source, boolean connected) throws JSONException {
        if (!(source.opt("libraryItemId") instanceof String item) || !item.matches("[A-Za-z0-9_-]{1,128}")
                || !(source.opt("sessionId") instanceof String id) || id.isEmpty()) {
            throw new JSONException("Invalid audiobook session");
        }
        double duration = number(source, "duration");
        double time = number(source, "passageTime");
        if (duration <= 0 || time < 0 || time > duration) throw new JSONException("Invalid passage position");
        // The final word can project to the duration. Match the player's end-of-track seek.
        if (time == duration) time = Math.max(0, duration - 0.25);
        boolean local = !connected || id.equals("offline-" + item);
        if (!local) validateTracks(source, item, time, true);
        return new ReaderPassage(item, source.optString("title", "Audiobook"), time, local, source);
    }

    JSONObject playbackSession(JSONObject download) throws JSONException {
        if (local) {
            if (download == null || !item.equals(download.opt("libraryItemId"))
                    || number(download, "duration") != number(session, "duration")) {
                throw new JSONException("Download this audiobook again to play the passage.");
            }
            validateTracks(download, item, time, false);
        }
        // A restored session should use its normal journal, not repeat this handoff.
        JSONObject opened = new JSONObject((local ? download : session).toString());
        opened.remove("passageTime");
        return opened.put("currentTime", time);
    }

    private static double number(JSONObject object, String name) throws JSONException {
        if (!(object.opt(name) instanceof Number value) || !Double.isFinite(value.doubleValue())) {
            throw new JSONException("Invalid audiobook position");
        }
        return value.doubleValue();
    }

    private static void validateTracks(JSONObject source, String item, double time, boolean streaming)
            throws JSONException {
        JSONArray tracks = source.getJSONArray("tracks");
        double previous = -1, end = -1;
        for (int i = 0; i < tracks.length(); i++) {
            JSONObject track = tracks.getJSONObject(i);
            double offset = number(track, "startOffset"), length = number(track, "duration");
            if (offset < 0 || offset <= previous || length <= 0) throw new JSONException("Invalid track timing");
            if (offset <= time) end = offset + length;
            previous = offset;
            if (streaming) {
                String ino = track.optString("ino", "");
                if (!ino.matches("[A-Za-z0-9_-][A-Za-z0-9._-]{0,255}")
                        || !("/api/player/stream/" + item + "/" + ino).equals(track.opt("streamUrl"))) {
                    throw new JSONException("Invalid audiobook stream");
                }
            }
        }
        if (time >= end) throw new JSONException("No audio track for this passage");
    }
}
