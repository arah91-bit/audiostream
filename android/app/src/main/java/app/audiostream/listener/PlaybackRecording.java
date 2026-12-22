package app.audiostream.listener;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.regex.Pattern;

/** Identifies the audio to which track offsets and local checkpoints belong. */
record PlaybackRecording(String item, String revision, double duration, int trackCount) {
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]+");

    PlaybackRecording {
        if (!ID.matcher(item).matches() || item.length() > 128 || trackCount <= 0
                || !Double.isFinite(duration) || duration < 0) {
            throw new IllegalArgumentException("Invalid audiobook recording.");
        }
    }

    static PlaybackRecording from(JSONObject session) throws JSONException {
        JSONArray tracks = session.getJSONArray("tracks");
        PlaybackRecording recording = new PlaybackRecording(session.getString("libraryItemId"),
                session.optString("audioRevision", ""), session.getDouble("duration"), tracks.length());
        double previous = 0;
        for (int index = 0; index < tracks.length(); index++) {
            JSONObject track = tracks.getJSONObject(index);
            double offset = track.getDouble("startOffset");
            if (!recording.ownsStream(track.getString("ino"), track.getString("streamUrl"))
                    || !Double.isFinite(offset) || offset < previous) {
                throw new IllegalArgumentException("Invalid audiobook track.");
            }
            previous = offset;
        }
        return recording;
    }

    boolean ownsStream(String ino, String path) {
        return ID.matcher(ino).matches() && path.equals("/api/player/stream/" + item + "/" + ino);
    }

    boolean useDownload(String sessionId, PlaybackRecording downloaded) {
        // A server session can sync progress while its audio comes from disk.
        return !sessionId.isEmpty() && (!sessionId.startsWith("offline-") || sessionId.equals("offline-" + item))
                && equals(downloaded);
    }

    boolean accepts(JSONObject checkpoint) {
        // Older Android journals only carried a duration. Compare the additional
        // recording identifiers whenever they were saved with the checkpoint.
        return checkpoint.optDouble("duration") == duration
                && checkpoint.optInt("trackCount", trackCount) == trackCount
                && checkpoint.optString("audioRevision", revision).equals(revision);
    }

    static boolean resumeSaved(boolean readAlong, long suppliedAt, long savedAt) {
        return !readAlong && savedAt > suppliedAt;
    }
}
