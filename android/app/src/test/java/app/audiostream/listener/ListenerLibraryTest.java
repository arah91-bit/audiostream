package app.audiostream.listener;

import android.content.SharedPreferences;

import org.json.JSONObject;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class ListenerLibraryTest {
    @Test public void unavailableItemStaysPendingWithoutBlockingOtherProgress() throws Exception {
        Map<String, String> saved = new LinkedHashMap<>();
        saved.put("pending:removed", "{\"currentTime\":4}");
        saved.put("pending:available", "{\"currentTime\":9}");
        SharedPreferences progress = preferences(saved);
        List<String> uploads = new ArrayList<>();
        ListenerLibrary.flushPending(progress, (item, change) -> {
            uploads.add(item);
            if (item.equals("removed")) throw new ServerClient.ResponseException(502);
            assertEquals(9, change.getInt("currentTime"));
            return new JSONObject().put("ok", true);
        });
        assertEquals(List.of("removed", "available"), uploads);
        assertEquals(Map.of("pending:removed", "{\"currentTime\":4}"), saved);
    }

    @Test public void expiredSessionStopsUploadsAndPreservesPendingPositions() {
        Map<String, String> saved = new LinkedHashMap<>();
        saved.put("pending:first", "{}");
        saved.put("pending:second", "{}");
        List<String> uploads = new ArrayList<>();
        assertThrows(ServerClient.ResponseException.class, () ->
                ListenerLibrary.flushPending(preferences(saved), (item, change) -> {
                    uploads.add(item);
                    throw new ServerClient.ResponseException(401);
                }));
        assertEquals(List.of("first"), uploads);
        assertEquals(2, saved.size());
    }

    private static SharedPreferences preferences(Map<String, String> saved) {
        return (SharedPreferences) Proxy.newProxyInstance(SharedPreferences.class.getClassLoader(),
                new Class<?>[]{SharedPreferences.class}, (proxy, method, args) -> switch (method.getName()) {
                    case "getString" -> saved.getOrDefault(args[0], (String) args[1]);
                    case "getAll" -> new LinkedHashMap<>(saved);
                    case "edit" -> editor(saved);
                    default -> throw new UnsupportedOperationException(method.getName());
                });
    }

    private static SharedPreferences.Editor editor(Map<String, String> saved) {
        return (SharedPreferences.Editor) Proxy.newProxyInstance(SharedPreferences.Editor.class.getClassLoader(),
                new Class<?>[]{SharedPreferences.Editor.class}, (proxy, method, args) -> switch (method.getName()) {
                    case "remove" -> { saved.remove(args[0]); yield proxy; }
                    case "commit" -> true;
                    default -> throw new UnsupportedOperationException(method.getName());
                });
    }
}
