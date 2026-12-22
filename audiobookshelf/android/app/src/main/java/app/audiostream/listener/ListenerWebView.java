package app.audiostream.listener;

import android.app.Activity;
import android.net.Uri;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executor;
import java.util.function.Supplier;

final class ListenerWebView {
    private static final Set<String> API_ROOTS = Set.of("auth", "version", "home", "browse",
            "search", "library", "items", "covers", "player", "saved", "queue",
            "preferences", "jobs", "sync", "authors", "series", "genres", "narrators",
            "publishers", "books", "bookmarks", "recording-requests", "reports",
            "health", "book-notes", "book-settings", "ratings", "series-notes", "stats", "backup");
    private static final Set<String> READER_GET = Set.of("/api/ebooks", "/api/ebooks/attached",
            "/api/ebooks/chapters", "/api/ebooks/image", "/api/ebooks/file");
    private static final Set<String> READER_POST = Set.of("/api/ebooks", "/api/ebooks/retry",
            "/api/passages/checkpoint", "/api/passages/resolve");
    private static final Set<String> READER_IMAGES = Set.of("image/png", "image/jpeg", "image/gif", "image/webp");
    private static final String POLICY = "default-src 'self'; script-src 'self'; "
            + "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            + "font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; "
            + "media-src 'self' blob:; frame-src 'none'; base-uri 'none'; form-action 'none'";

    private final WebView view;
    private final Activity activity;
    private final Executor requests;
    private final ListenerLibrary account;
    private final Uri origin;
    private final String identity;
    private final Runnable signOut;
    private final Runnable signIn;
    private final Runnable changeServer;
    private final Supplier<PlaybackService> player;
    private volatile String lastPlayback = "";
    private volatile String stoppingItem;
    private volatile boolean closed;
    private volatile boolean foreground;
    private volatile int foregroundEpoch;

    ListenerWebView(Activity activity, Pairing server, ListenerLibrary account, String identity, Executor requests,
                    Runnable signOut, Runnable signIn, Runnable changeServer, Supplier<PlaybackService> player,
                    boolean foreground) {
        this.activity = activity;
        this.account = account;
        this.identity = identity;
        this.requests = requests;
        this.signOut = signOut;
        this.signIn = signIn;
        this.changeServer = changeServer;
        this.player = player;
        this.foreground = foreground;
        origin = Uri.parse("https://" + server.scope(account.listener).substring(0, 40) + ".audiostream.invalid");
        if ((activity.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        view = new WebView(activity);
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setDomStorageEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setAllowContentAccess(false);
        view.getSettings().setMediaPlaybackRequiresUserGesture(false);
        view.addJavascriptInterface(new Bridge(), "AudioStreamAndroid");
        view.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView ignored, WebResourceRequest request) {
                return !belongsToOrigin(request.getUrl()) || !"/".equals(request.getUrl().getPath());
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView ignored, WebResourceRequest request) {
                return intercept(request);
            }
        });
        ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                return intercept(request);
            }
        });
        view.loadUrl(origin + "/");
    }

    WebView view() { return view; }

    void setForeground(boolean visible) {
        foreground = visible;
        if (!visible) {
            foregroundEpoch++;
            cancelPendingAutoplay(player.get());
        }
        if (!closed) view.evaluateJavascript("window.updateAndroidForeground?.(" + visible + ")", null);
    }

    private void cancelPendingAutoplay(PlaybackService playback) {
        if (playback == null || !playback.belongsTo(account) || !playback.hasPendingAutoplay()) return;
        String item = playback.item();
        lastPlayback = "";
        playback.stopPlayback();
        publishBlockedAutoplay(item);
    }

    private void publishBlockedAutoplay(String item) {
        publishBlockedAutoplay(item, null);
    }

    private void publishBlockedAutoplay(String item, String error) {
        view.evaluateJavascript("window.updateAndroidPlayback?.({itemId:" + JSONObject.quote(item)
                + ",autoplayBlocked:true,playing:false,finished:false,position:0,error:"
                + (error == null ? "null" : JSONObject.quote(error)) + "})", null);
    }

    void updatePlayback() {
        PlaybackService playback = player.get();
        if (closed) return;
        if (playback == null || !playback.belongsTo(account) || playback.item().equals(stoppingItem)) {
            lastPlayback = "";
            return;
        }
        try {
            lastPlayback = new JSONObject()
                    .put("itemId", playback.item())
                    .put("position", playback.position())
                    .put("playing", playback.isPlaying())
                    .put("fromDownload", playback.isUsingDownload())
                    .put("finished", playback.isFinished())
                    .put("error", playback.error() == null ? JSONObject.NULL : playback.error())
                    .put("session", playback.session()).toString();
            view.evaluateJavascript("window.updateAndroidPlayback?.(JSON.parse("
                    + JSONObject.quote(lastPlayback) + "))", null);
        } catch (org.json.JSONException ignored) {
            // An invalid media position is not published to the listener UI.
        }
    }

    void close() {
        cancelPendingAutoplay(player.get());
        closed = true;
        ServiceWorkerController.getInstance().setServiceWorkerClient(null);
        view.removeJavascriptInterface("AudioStreamAndroid");
        view.stopLoading();
        if (view.getParent() instanceof android.view.ViewGroup parent) parent.removeView(view);
        view.destroy();
    }

    private boolean belongsToOrigin(Uri uri) {
        return "https".equals(uri.getScheme()) && origin.getHost().equals(uri.getHost()) && uri.getPort() == -1;
    }

    static boolean isListenerApi(String path) {
        return isListenerApi("GET", path) || isListenerApi("POST", path);
    }

    static boolean isListenerApi(String method, String path) {
        if (path == null || !path.startsWith("/api/")) return false;
        String root = path.substring("/api/".length()).split("[/?]", 2)[0];
        if (root.equals("auth")) {
            return "GET".equals(method) && (path.equals("/api/auth/me") || path.equals("/api/auth/sessions"))
                    || "DELETE".equals(method) && path.matches("/api/auth/sessions/[a-zA-Z0-9_-]+")
                    || "POST".equals(method) && path.equals("/api/auth/logout?allDevices=1");
        }
        if (method.equals("PATCH")) {
            return path.matches("/api/saved/[^/?]+/pin") || path.matches("/api/items/[^/?]+/bookmarks/[^/?]+");
        }
        if (API_ROOTS.contains(root)) return true;
        String route = path.split("[?]", 2)[0];
        return "GET".equals(method) && READER_GET.contains(route)
                || "POST".equals(method) && READER_POST.contains(route);
    }

    static boolean acceptsReaderType(String path, int status, String type) {
        if (type == null) return false;
        String mime = type.split(";", 2)[0].trim().toLowerCase(java.util.Locale.ROOT);
        if (status >= 400) return "application/json".equals(mime);
        return switch (path) {
            case "/api/ebooks/image" -> READER_IMAGES.contains(mime);
            case "/api/ebooks/file" -> "application/pdf".equals(mime);
            default -> "application/json".equals(mime);
        };
    }

    static String assetMime(String asset) {
        return asset.endsWith(".html") ? "text/html"
                : asset.endsWith(".js") || asset.endsWith(".mjs") ? "text/javascript"
                : asset.endsWith(".css") ? "text/css"
                : asset.endsWith(".svg") ? "image/svg+xml"
                : asset.endsWith(".webmanifest") ? "application/manifest+json" : "application/octet-stream";
    }

    private WebResourceResponse intercept(WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!closed && !request.isForMainFrame() && !belongsToOrigin(uri) && "https".equals(uri.getScheme())
                && ("fonts.googleapis.com".equals(uri.getHost()) || "fonts.gstatic.com".equals(uri.getHost())
                    || String.valueOf(header(request, "Accept")).startsWith("image/"))) {
            return null;
        }
        if (!belongsToOrigin(uri) || closed || !"GET".equals(request.getMethod())) {
            return response(403, "text/plain", Map.of(), new ByteArrayInputStream(new byte[0]));
        }
        String path = uri.getEncodedPath();
        try {
            if (isListenerApi("GET", path)) {
                boolean reader = READER_GET.contains(path);
                if (reader && request.isForMainFrame()) {
                    return response(403, "text/plain", Map.of(), new ByteArrayInputStream(new byte[0]));
                }
                String query = uri.getEncodedQuery();
                String range = path.startsWith("/api/player/download/") ? header(request, "X-AudioStream-Range") : null;
                if (range == null) range = header(request, "Range");
                String ifRange = header(request, "If-Range");
                HttpURLConnection upstream = account.client.openResponse("GET",
                        query == null ? path : path + "?" + query, null,
                        account.listener, range, ifRange, account.generation);
                try {
                    int status = upstream.getResponseCode();
                    boolean epubDownload = "/api/ebooks/file".equals(path) && status == 200
                            && "application/epub+zip".equals(header(request, "Accept"))
                            && "application/epub+zip".equals(upstream.getContentType());
                    if ((status >= 300 && status < 400)
                            || (reader && !epubDownload && !acceptsReaderType(path, status, upstream.getContentType()))) {
                        upstream.disconnect();
                        return response(502, "text/plain", Map.of(), new ByteArrayInputStream(new byte[0]));
                    }
                    InputStream content = status < 400 ? upstream.getInputStream() : upstream.getErrorStream();
                    Map<String, String> headers = new HashMap<>();
                    for (String key : new String[]{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges",
                            "ETag", "Last-Modified", "Cache-Control"}) {
                        String value = upstream.getHeaderField(key);
                        if (value != null) headers.put(key, value);
                    }
                    if (reader) {
                        headers.put("Cache-Control", "private, no-store");
                        headers.put("X-Content-Type-Options", "nosniff");
                        headers.put("Content-Security-Policy", "default-src 'none'; sandbox");
                    }
                    return response(status, upstream.getContentType(), headers, new FilterInputStream(
                            content == null ? new ByteArrayInputStream(new byte[0]) : content) {
                        @Override public void close() throws IOException {
                            try { super.close(); } finally { upstream.disconnect(); }
                        }
                    });
                } catch (IOException failure) {
                    upstream.disconnect();
                    throw failure;
                }
            }
            String asset = "/".equals(path) ? "index.html" : path.substring(1);
            if (asset.contains("..") || asset.contains("%") || asset.contains("\\")) throw new IOException("Invalid asset");
            return response(200, assetMime(asset), Map.of("Content-Security-Policy", POLICY),
                    activity.getAssets().open("listener/" + asset));
        } catch (Exception unavailable) {
            return response(isListenerApi(path) ? 503 : 404, "application/json", Map.of(),
                    new ByteArrayInputStream("{\"error\":\"AudioStream network request failed.\"}".getBytes(StandardCharsets.UTF_8)));
        }
    }

    private static String header(WebResourceRequest request, String name) {
        for (Map.Entry<String, String> header : request.getRequestHeaders().entrySet()) {
            if (name.equalsIgnoreCase(header.getKey())) return header.getValue();
        }
        return null;
    }

    private static WebResourceResponse response(int status, String type, Map<String, String> headers, InputStream body) {
        String mime = type == null ? "application/octet-stream" : type.split(";", 2)[0].trim();
        return new WebResourceResponse(mime, null, status,
                status < 300 ? "OK" : "Request failed", headers, body);
    }

    private final class Bridge {
        @JavascriptInterface public String identity() { return identity; }

        @JavascriptInterface public String playback() { return stoppingItem == null ? lastPlayback : ""; }

        @JavascriptInterface public boolean foreground() { return foreground; }

        @JavascriptInterface public void openSession(String sessionJson, boolean autoPlay, boolean connected) {
            if (closed || sessionJson == null) return;
            boolean requestedInForeground = foreground;
            int requestedEpoch = foregroundEpoch;
            JSONObject source;
            try {
                source = new JSONObject(sessionJson);
            } catch (org.json.JSONException invalid) {
                return;
            }
            ReaderPassage passage;
            try {
                passage = ReaderPassage.parse(source, connected);
            } catch (org.json.JSONException invalid) {
                if (source.opt("libraryItemId") instanceof String item && item.length() <= 128) {
                    activity.runOnUiThread(() -> {
                        if (!closed && account.generation == account.client.generation()) {
                            publishBlockedAutoplay(item, "This audiobook cannot play the selected passage.");
                        }
                    });
                }
                return;
            }
            activity.runOnUiThread(() -> {
                if (closed || account.generation != account.client.generation()) return;
                PlaybackService playback = player.get();
                if (playback == null || (autoPlay && (!requestedInForeground
                        || requestedEpoch != foregroundEpoch || !foreground))) {
                    publishBlockedAutoplay(passage.item());
                    return;
                }
                playback.openPassage(account, passage, connected, autoPlay);
            });
        }

        @JavascriptInterface public void openBook(String itemId, String title, boolean autoPlay, boolean connected,
                                                   String acquisitionSession) {
            boolean acquisition = !acquisitionSession.isEmpty();
            boolean requestedInForeground = foreground;
            int requestedEpoch = foregroundEpoch;
            activity.runOnUiThread(() -> {
                if (closed || itemId.isEmpty() || itemId.length() > 128) return;
                PlaybackService playback = player.get();
                if (!acquisition) {
                    if (playback != null) playback.open(account, itemId, title, connected, autoPlay, null);
                    return;
                }
                if (!requestedInForeground || requestedEpoch != foregroundEpoch || !foreground
                        || playback == null || playback.wantsPlayback()) {
                    publishBlockedAutoplay(itemId);
                    return;
                }
                try {
                    JSONObject session = new JSONObject(acquisitionSession);
                    if (!itemId.equals(session.getString("libraryItemId"))) throw new org.json.JSONException("Wrong item");
                    playback.open(account, itemId, title, connected, autoPlay, session);
                } catch (org.json.JSONException failure) {
                    publishBlockedAutoplay(itemId);
                }
            });
        }

        @JavascriptInterface public void control(String itemId, String command, double value) {
            if (itemId == null) return;
            if ("stop".equals(command)) {
                // A restore can race the UI thread while switching from listening to reading.
                stoppingItem = itemId;
                activity.runOnUiThread(() -> {
                    PlaybackService playback = player.get();
                    if (closed || playback == null || !playback.belongsTo(account)) {
                        lastPlayback = "";
                    } else if (itemId.equals(playback.item())) {
                        playback.stopPlayback();
                        lastPlayback = "";
                    }
                    if (itemId.equals(stoppingItem)) stoppingItem = null;
                });
                return;
            }
            activity.runOnUiThread(() -> {
                PlaybackService playback = player.get();
                if (closed || playback == null || !playback.belongsTo(account) || !itemId.equals(playback.item())) return;
                switch (command) {
                    case "play" -> playback.setPlaying(true);
                    case "pause" -> playback.setPlaying(false);
                    case "cancelAutoplay" -> cancelPendingAutoplay(playback);
                    case "seek" -> { if (Double.isFinite(value)) playback.seek(value, playback.wantsPlayback()); }
                    case "speed" -> playback.setSpeed(value);
                    case "sleep" -> playback.sleepUntil(value);
                    case "chapterSleep" -> playback.sleepAtChapter(value);
                }
            });
        }

        @JavascriptInterface public void request(int id, String method, String path, String payload) {
            requests.execute(() -> {
                int status = 503;
                String result = "{\"error\":\"AudioStream network request failed.\"}";
                // A Play tap can leave the Activity while its acquisition request is queued.
                if (closed && !("POST".equals(method) && "/api/jobs/grab".equals(path))) return;
                try {
                    if ("POST".equals(method) && "/android/download/list".equals(path)) {
                        var assets = new org.json.JSONArray();
                        for (var file : account.manifests()) {
                            JSONObject session = new JSONObject(new String(
                                    new android.util.AtomicFile(file).readFully(), StandardCharsets.UTF_8));
                            String item = session.getString("libraryItemId");
                            long bytes = 0;
                            var tracks = session.getJSONArray("tracks");
                            boolean complete = tracks.length() > 0;
                            for (int index = 0; index < tracks.length(); index++) {
                                long size = account.track(item, index).length();
                                if (size <= 0 || size != tracks.getJSONObject(index).optLong("sizeBytes", size)) {
                                    complete = false;
                                    break;
                                }
                                bytes += size;
                            }
                            if (!complete) continue;
                            assets.put(new JSONObject().put("session", session)
                                    .put("totalBytes", bytes).put("downloadedAt", file.lastModified()));
                        }
                        status = 200;
                        result = assets.toString();
                    } else if ("POST".equals(method) && path.startsWith("/android/download/")) {
                        JSONObject data = new JSONObject(payload);
                        switch (path) {
                            case "/android/download/chunk" -> account.storeWebTrackChunk(
                                    data.getString("item"), data.getInt("index"), data.getLong("offset"),
                                    Base64.decode(data.getString("bytes"), Base64.NO_WRAP));
                            case "/android/download/complete" -> account.finishWebDownload(
                                    data.getJSONObject("session"), data.getJSONArray("sizes"));
                            case "/android/download/remove" -> account.removeWebDownload(data.getString("item"));
                            default -> throw new IllegalArgumentException("Unknown download action");
                        }
                        status = 200;
                        result = "{}";
                    } else if (!isListenerApi(method, path)
                            || !Set.of("POST", "PUT", "PATCH", "DELETE").contains(method)) {
                        status = 403;
                    } else {
                        HttpURLConnection upstream = account.client.openResponse(method, path,
                                payload.isEmpty() ? null : new JSONObject(payload),
                                account.listener, null, null, account.generation);
                        try {
                            status = upstream.getResponseCode();
                            String route = path.split("[?]", 2)[0];
                            if (READER_POST.contains(route) && !acceptsReaderType(route, status, upstream.getContentType())) {
                                status = 502;
                                throw new IOException("Invalid reader response");
                            }
                            InputStream input = status >= 400 ? upstream.getErrorStream() : upstream.getInputStream();
                            if (input != null) {
                                try (input; ByteArrayOutputStream content = new ByteArrayOutputStream()) {
                                    ServerClient.copy(input, content);
                                    result = new String(content.toByteArray(), StandardCharsets.UTF_8);
                                }
                            } else result = "{}";
                        } finally {
                            upstream.disconnect();
                        }
                    }
                } catch (Exception ignored) {
                    // A failed network request is returned to the web player's existing retry flow.
                }
                int code = status >= 300 && status < 400 ? 502 : status;
                String text = result;
                activity.runOnUiThread(() -> {
                    if (!closed) view.evaluateJavascript("window.completeAndroidRequest?.("
                            + id + "," + code + "," + JSONObject.quote(text) + ")", null);
                });
            });
        }

        @JavascriptInterface public void signIn() { activity.runOnUiThread(() -> { if (!closed) signIn.run(); }); }
        @JavascriptInterface public void signOut() { activity.runOnUiThread(() -> { if (!closed) signOut.run(); }); }
        @JavascriptInterface public void changeServer() { activity.runOnUiThread(() -> { if (!closed) changeServer.run(); }); }
    }
}
