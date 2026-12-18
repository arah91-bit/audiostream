package app.audiostream.listener;

import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.IOException;
import java.util.function.BiConsumer;
import java.util.function.LongSupplier;

final class ProgressJournal {
    interface Upload {
        JSONObject send(String item, JSONObject event) throws Exception;
    }

    private final SharedPreferences progress;
    private final Upload upload;
    private final LongSupplier time;

    ProgressJournal(SharedPreferences progress, Upload upload, LongSupplier time) {
        this.progress = progress;
        this.upload = upload;
        this.time = time;
    }

    String pendingPosition(String itemId) {
        return progress.getString("pending:" + itemId, null);
    }

    String localPosition(String itemId) {
        return progress.getString("position:" + itemId, null);
    }

    void record(String itemId, double position, double duration, boolean finished) throws Exception {
        synchronized (progress) {
            long changedAt = time.getAsLong();
            String previous = localPosition(itemId);
            if (previous != null) changedAt = Math.max(changedAt, new JSONObject(previous).getLong("changedAt") + 1);
            JSONObject event = new JSONObject().put("currentTime", position).put("duration", duration)
                    .put("changedAt", changedAt).put("isFinished", finished);
            if (!progress.edit().putString("pending:" + itemId, event.toString())
                    .putString("position:" + itemId, event.toString()).commit()) {
                throw new IOException("Could not save listening progress");
            }
        }
    }

    void flush(BiConsumer<String, String> reconciled) throws Exception {
        for (String key : progress.getAll().keySet()) {
            if (!key.startsWith("pending:")) continue;
            String item = key.substring("pending:".length());
            String winner;
            try {
                winner = flush(item);
            } catch (ServerClient.ResponseException failure) {
                // A removed book can return 502. Keep it pending without
                // blocking the remaining books for this listener.
                if (failure.status == 403 || failure.status == 404
                        || failure.status == 410 || failure.status == 502) continue;
                throw failure;
            }
            if (winner != null) reconciled.accept(item, winner);
        }
    }

    String flush(String item) throws Exception {
        String event = pendingPosition(item);
        if (event == null) return null;
        JSONObject submitted = new JSONObject(event);
        JSONObject response = upload.send(item, submitted);
        if (!response.optBoolean("ok")) return null;
        synchronized (progress) {
            if (!event.equals(pendingPosition(item))) return null;
            SharedPreferences.Editor update = progress.edit().remove("pending:" + item);
            JSONObject winning = response.optJSONObject("position");
            String winner = null;
            if (winning != null) {
                double currentTime = winning.getDouble("currentTime");
                boolean finished = winning.getBoolean("isFinished");
                String accepted = new JSONObject(event)
                        .put("currentTime", currentTime)
                        .put("changedAt", response.optLong("changedAt", winning.getLong("lastUpdate")))
                        .put("isFinished", finished).toString();
                update.putString("position:" + item, accepted);
                if (currentTime != submitted.getDouble("currentTime") || finished != submitted.getBoolean("isFinished")) {
                    winner = accepted;
                }
            }
            if (!update.commit()) throw new IOException("Could not reconcile listening progress");
            return winner;
        }
    }

    JSONObject currentReconciliation(String item, String winner) throws Exception {
        return winner != null && winner.equals(localPosition(item)) ? new JSONObject(winner) : null;
    }
}
