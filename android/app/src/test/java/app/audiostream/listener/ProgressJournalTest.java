package app.audiostream.listener;

import android.content.SharedPreferences;

import org.json.JSONObject;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class ProgressJournalTest {
    @Test public void unavailableItemStaysPendingWithoutBlockingOtherProgress() throws Exception {
        var attempts = new java.util.ArrayList<String>();
        ProgressJournal journal = new ProgressJournal(preferences(), (item, event) -> {
            attempts.add(item);
            if (attempts.size() == 1) throw new ServerClient.ResponseException(502);
            return response(true, event.getInt("currentTime"), 100, 100);
        }, () -> 100);
        journal.record("one", 10, 100, false);
        journal.record("two", 20, 100, false);

        journal.flush((item, winner) -> {});
        assertEquals(2, attempts.size());
        assertNull(journal.pendingPosition(attempts.get(1)));

        journal.flush((item, winner) -> {});
        assertEquals(3, attempts.size());
        assertEquals(attempts.get(0), attempts.get(2));
        assertNull(journal.pendingPosition(attempts.get(0)));
    }

    @Test public void expiredSessionStopsUploadsAndPreservesPendingPositions() throws Exception {
        var attempts = new java.util.ArrayList<String>();
        ProgressJournal journal = new ProgressJournal(preferences(), (item, event) -> {
            attempts.add(item);
            throw new ServerClient.ResponseException(401);
        }, () -> 100);
        journal.record("one", 10, 100, false);
        journal.record("two", 20, 100, false);

        org.junit.Assert.assertThrows(ServerClient.ResponseException.class, () -> journal.flush((item, winner) -> {}));
        assertEquals(1, attempts.size());
        assertEquals(10, new JSONObject(journal.pendingPosition("one")).getInt("currentTime"));
        assertEquals(20, new JSONObject(journal.pendingPosition("two")).getInt("currentTime"));
    }

    @Test public void reconnectKeepsTheListeningTimestampOfTheWinningRewind() throws Exception {
        ProgressJournal journal = new ProgressJournal(preferences(), (item, event) -> {
            assertEquals(80, event.getInt("currentTime"));
            return response(false, 60, 200, 300);
        }, () -> 100);
        journal.record("book", 80, 100, false);

        String reconciled = journal.flush("book");

        assertEquals(60, new JSONObject(reconciled).getInt("currentTime"));

        assertNull(journal.pendingPosition("book"));
        JSONObject local = new JSONObject(journal.localPosition("book"));
        assertEquals(60, local.getInt("currentTime"));
        assertEquals(200, local.getLong("changedAt"));
    }

    @Test public void reconnectKeepsTheNewerOfflinePosition() throws Exception {
        ProgressJournal journal = new ProgressJournal(preferences(), (item, event) -> {
            assertEquals(250, event.getLong("changedAt"));
            return response(true, 80, 250, 300);
        }, () -> 250);
        journal.record("book", 80, 100, false);

        assertNull(journal.flush("book"));

        assertNull(journal.pendingPosition("book"));
        JSONObject local = new JSONObject(journal.localPosition("book"));
        assertEquals(80, local.getInt("currentTime"));
        assertEquals(250, local.getLong("changedAt"));
    }

    @Test public void seekDuringUploadSurvivesTheOlderRewindResponse() throws Exception {
        AtomicLong time = new AtomicLong(100);
        AtomicReference<ProgressJournal> account = new AtomicReference<>();
        ProgressJournal journal = new ProgressJournal(preferences(), (item, event) -> {
            time.set(300);
            account.get().record(item, 90, 100, false);
            return response(false, 60, 200, 200);
        }, time::get);
        account.set(journal);
        journal.record("book", 80, 100, false);

        assertNull(journal.flush("book"));

        assertEquals(90, new JSONObject(journal.localPosition("book")).getInt("currentTime"));
        assertEquals(90, new JSONObject(journal.pendingPosition("book")).getInt("currentTime"));
    }

    @Test public void seekBeforePlaybackReceivesTheResponseInvalidatesTheRewind() throws Exception {
        ProgressJournal journal = new ProgressJournal(preferences(),
                (item, event) -> response(false, 60, 200, 200), () -> 100);
        journal.record("book", 80, 100, false);
        String rewind = journal.flush("book");
        assertEquals(60, journal.currentReconciliation("book", rewind).getInt("currentTime"));

        journal.record("book", 90, 100, false);

        assertNull(journal.currentReconciliation("book", rewind));
        assertEquals(90, new JSONObject(journal.localPosition("book")).getInt("currentTime"));
    }

    private static JSONObject response(boolean applied, int position, long changedAt, long lastUpdate) throws Exception {
        return new JSONObject().put("ok", true).put("applied", applied).put("changedAt", changedAt)
                .put("position", new JSONObject().put("currentTime", position)
                        .put("lastUpdate", lastUpdate).put("isFinished", false));
    }

    private static SharedPreferences preferences() {
        Map<String, String> saved = new HashMap<>();
        return (SharedPreferences) Proxy.newProxyInstance(SharedPreferences.class.getClassLoader(),
                new Class<?>[]{SharedPreferences.class}, (proxy, method, arguments) -> switch (method.getName()) {
                    case "getString" -> saved.getOrDefault(arguments[0], (String) arguments[1]);
                    case "getAll" -> new HashMap<>(saved);
                    case "edit" -> editor(saved);
                    default -> throw new UnsupportedOperationException(method.getName());
                });
    }

    private static SharedPreferences.Editor editor(Map<String, String> saved) {
        Map<String, String> changes = new HashMap<>();
        return (SharedPreferences.Editor) Proxy.newProxyInstance(SharedPreferences.Editor.class.getClassLoader(),
                new Class<?>[]{SharedPreferences.Editor.class}, (proxy, method, arguments) -> switch (method.getName()) {
                    case "putString" -> {
                        changes.put((String) arguments[0], (String) arguments[1]);
                        yield proxy;
                    }
                    case "remove" -> {
                        changes.put((String) arguments[0], null);
                        yield proxy;
                    }
                    case "commit" -> {
                        changes.forEach((key, value) -> {
                            if (value == null) saved.remove(key);
                            else saved.put(key, value);
                        });
                        yield true;
                    }
                    default -> throw new UnsupportedOperationException(method.getName());
                });
    }
}
