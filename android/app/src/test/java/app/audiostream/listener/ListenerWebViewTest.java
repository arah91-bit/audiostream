package app.audiostream.listener;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ListenerWebViewTest {
    @Test public void forwardsListenerReportsAndRecordingRequests() {
        assertTrue(ListenerWebView.isListenerApi("/api/reports"));
        assertTrue(ListenerWebView.isListenerApi("/api/recording-requests"));
    }

    @Test public void permitsListenerToolsWithoutGrantingGeneralAuthOrOwnerAccess() {
        for (String path : new String[]{"/api/book-notes?bookId=1", "/api/book-settings", "/api/ratings",
                "/api/series-notes", "/api/stats/listening", "/api/backup", "/api/auth/sessions"}) {
            assertTrue(path, ListenerWebView.isListenerApi("GET", path));
        }
        assertTrue(ListenerWebView.isListenerApi("PATCH", "/api/saved/book-1/pin"));
        assertTrue(ListenerWebView.isListenerApi("PATCH", "/api/items/item-1/bookmarks/1.5"));
        assertTrue(ListenerWebView.isListenerApi("DELETE", "/api/auth/sessions/abc-123"));
        assertTrue(ListenerWebView.isListenerApi("POST", "/api/auth/logout?allDevices=1"));
        assertFalse(ListenerWebView.isListenerApi("POST", "/api/auth/login"));
        assertFalse(ListenerWebView.isListenerApi("DELETE", "/api/auth/sessions/../login"));
        assertFalse(ListenerWebView.isListenerApi("PATCH", "/api/owner/access"));
    }

    @Test public void onlyForwardsSpecificReaderMethodsAndPaths() {
        for (String path : new String[]{"/api/ebooks", "/api/ebooks/attached?itemId=1",
                "/api/ebooks/chapters?id=a", "/api/ebooks/image?id=a&chapter=1&index=0",
                "/api/ebooks/file?id=a"}) {
            assertTrue(path, ListenerWebView.isListenerApi("GET", path));
            assertFalse(ListenerWebView.isListenerApi("DELETE", path));
        }
        for (String path : new String[]{"/api/ebooks", "/api/ebooks/retry?id=a",
                "/api/passages/checkpoint", "/api/passages/resolve"}) {
            assertTrue(path, ListenerWebView.isListenerApi("POST", path));
            assertFalse(ListenerWebView.isListenerApi("PUT", path));
        }
        assertFalse(ListenerWebView.isListenerApi("GET", "/api/passages/resolve"));
        assertFalse(ListenerWebView.isListenerApi("POST", "/api/ebooks/file?id=a"));
        assertFalse(ListenerWebView.isListenerApi("GET", "/api/ebooks/retry?id=a"));
        for (String path : new String[]{"/api/owner/ebooks", "/api/ebooks/admin",
                "/api/ebooks/manual-url", "/api/ebooks/file/../admin", "/api/ebooks%2ffile",
                "/api/passages", "/api/passages/resolve/other"}) {
            assertFalse(path, ListenerWebView.isListenerApi(path));
        }
    }

    @Test public void onlyAcceptsSafeTypesForTheExpectedReaderEndpoint() {
        String image = "/api/ebooks/image", pdf = "/api/ebooks/file";
        for (String type : new String[]{"image/jpeg", "image/png", "image/webp", "image/gif"}) {
            assertTrue(ListenerWebView.acceptsReaderType(image, 200, type));
            assertFalse(ListenerWebView.acceptsReaderType(pdf, 200, type));
        }
        assertTrue(ListenerWebView.acceptsReaderType(pdf, 206, "application/pdf"));
        assertTrue(ListenerWebView.acceptsReaderType(pdf, 404, "application/json; charset=utf-8"));
        assertTrue(ListenerWebView.acceptsReaderType("/api/ebooks/chapters", 200, "application/json"));
        assertFalse(ListenerWebView.acceptsReaderType(image, 200, "application/pdf"));
        assertFalse(ListenerWebView.acceptsReaderType(pdf, 200, "application/epub+zip"));
        for (String type : new String[]{null, "text/html", "text/javascript", "image/svg+xml"}) {
            assertFalse(ListenerWebView.acceptsReaderType(image, 200, type));
            assertFalse(ListenerWebView.acceptsReaderType(pdf, 200, type));
            assertFalse(ListenerWebView.acceptsReaderType("/api/ebooks", 200, type));
        }
    }

    @Test public void servesBundledPdfWorkerAsJavascript() {
        assertEquals("text/javascript", ListenerWebView.assetMime("assets/pdf.worker.min.mjs"));
        assertEquals("text/javascript", ListenerWebView.assetMime("app.js"));
        assertEquals("application/octet-stream", ListenerWebView.assetMime("assets/worker.mjs.txt"));
    }
}
