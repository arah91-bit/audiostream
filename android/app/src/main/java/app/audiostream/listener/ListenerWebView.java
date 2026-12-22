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
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

final class ListenerWebView {
    private static final Set<String> API_ROOTS = Set.of("auth", "version", "home", "browse",
            "search", "library", "items", "covers", "player", "saved", "queue",
            "preferences", "jobs", "sync", "authors", "series", "genres", "narrators",
            "publishers", "books", "bookmarks");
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
    private final java.util.function.Consumer<Boolean> connectionChanged;
    private final Supplier<PlaybackService> player;
    private final AtomicBoolean showPlayer = new AtomicBoolean();
    private String lastItem;
    private volatile String lastPlayback = "";
    private volatile boolean closed;

    ListenerWebView(Activity activity, Pairing server, ListenerLibrary account, String identity, Executor requests,
                    Runnable signOut, Runnable signIn, Runnable changeServer, java.util.function.Consumer<Boolean> connectionChanged, Supplier<PlaybackService> player) {
        this.activity = activity;
        this.account = account;
        this.identity = identity;
        this.requests = requests;
        this.signOut = signOut;
        this.signIn = signIn;
        this.changeServer = changeServer;
        this.connectionChanged = connectionChanged;
        this.player = player;
        origin = Uri.parse("https://" + server.scope(account.listener).substring(0, 40) + ".audiostream.invalid");
        if ((activity.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        view = new WebView(activity);
        view.setBackgroundColor(activity.getColor(R.color.ink));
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

    void showPlayer() {
        showPlayer.set(true);
        updatePlayback();
    }

    void updatePlayback() {
        PlaybackService playback = player.get();
        if (closed) return;
        if (playback == null || !playback.belongsTo(account)) {
            lastPlayback = "";
            if (lastItem != null) {
                view.evaluateJavascript("window.updateAndroidPlayback?.({stopped:true,itemId:"
                        + JSONObject.quote(lastItem) + "})", null);
                lastItem = null;
            }
            return;
        }
        try {
            lastItem = playback.item();
            lastPlayback = new JSONObject()
                    .put("itemId", lastItem)
                    .put("position", playback.position())
                    .put("positionChangedAt", playback.positionChangedAt())
                    .put("playing", playback.isPlaying())
                    .put("fromDownload", playback.isUsingDownload())
                    .put("starting", playback.wantsPlayback() && !playback.isPlaying())
                    .put("speed", playback.speed())
                    .put("sleepUntil", playback.sleepDeadline())
                    .put("sleepChapterEnd", playback.sleepChapterEnd())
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

    private static boolean isListenerApi(String path) {
        if (path == null || !path.startsWith("/api/")) return false;
        if (path.equals("/api/status") || path.equals("/api/listener/stats")) return true;
        if (path.equals("/api/ebooks/progress") || path.startsWith("/api/ebooks/progress?")) return true;
        String root = path.substring("/api/".length()).split("[/?]", 2)[0];
        return API_ROOTS.contains(root);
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
            if (isListenerApi(path) || "/api/ebooks".equals(path) || "/api/ebooks/file".equals(path)
                    || "/api/ebooks/chapters".equals(path)) {
                String query = uri.getEncodedQuery();
                String range = header(request, "Range");
                String ifRange = header(request, "If-Range");
                HttpURLConnection upstream = account.client.openResponse("GET",
                        query == null ? path : path + "?" + query, null,
                        account.listener, range, ifRange, account.generation);
                try {
                    int status = upstream.getResponseCode();
                    if (status >= 300 && status < 400) {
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
            String mime = asset.endsWith(".html") ? "text/html"
                    : (asset.endsWith(".js") || asset.endsWith(".mjs")) ? "text/javascript"
                    : asset.endsWith(".css") ? "text/css"
                    : asset.endsWith(".woff2") ? "font/woff2"
                    : asset.endsWith(".svg") ? "image/svg+xml"
                    : asset.endsWith(".webmanifest") ? "application/manifest+json" : "application/octet-stream";
            return response(200, mime, Map.of("Content-Security-Policy", POLICY),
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
        @JavascriptInterface public void serverConnected(boolean connected) {
            activity.runOnUiThread(() -> {
                if (!closed) connectionChanged.accept(connected);
            });
        }

        @JavascriptInterface public String identity() { return identity; }

        @JavascriptInterface public String playback() { return lastPlayback; }

        @JavascriptInterface public boolean takeShowPlayer() { return showPlayer.getAndSet(false); }

        @JavascriptInterface public void openPlayback(String payload, boolean autoPlay, boolean connected) {
            final JSONObject session;
            try {
                session = new JSONObject(payload);
                String item = session.getString("libraryItemId");
                double time = session.getDouble("currentTime");
                if (item.isEmpty() || item.length() > 128 || !Double.isFinite(time) || time < 0) return;
            } catch (org.json.JSONException invalid) {
                return;
            }
            activity.runOnUiThread(() -> {
                PlaybackService playback = player.get();
                if (!closed && playback != null) playback.open(account, session, autoPlay, connected);
            });
        }

        @JavascriptInterface public void setSkipIntervals(String itemId, int back, int forward) {
            activity.runOnUiThread(() -> {
                PlaybackService playback = player.get();
                if (!closed && playback != null && playback.belongsTo(account) && itemId.equals(playback.item())) {
                    playback.setSkipIntervals(back, forward);
                }
            });
        }

        @JavascriptInterface public void mirrorPosition(String itemId, double time, long changedAt) {
            if (!Double.isFinite(time) || time < 0 || changedAt < 0) return;
            activity.runOnUiThread(() -> {
                PlaybackService playback = player.get();
                if (!closed && playback != null && playback.belongsTo(account) && itemId.equals(playback.item())) {
                    playback.mirrorPosition(time, changedAt);
                }
            });
        }

        @JavascriptInterface public void control(String itemId, String command, double value) {
            if ("stop".equals(command)) lastPlayback = "";
            activity.runOnUiThread(() -> {
                PlaybackService playback = player.get();
                if (closed || playback == null || !playback.belongsTo(account) || !itemId.equals(playback.item())) return;
                switch (command) {
                    case "play" -> playback.setPlaying(true);
                    case "pause" -> playback.setPlaying(false);
                    case "seek" -> { if (Double.isFinite(value)) playback.seek(value, playback.wantsPlayback()); }
                    case "speed" -> playback.setSpeed(value);
                    case "sleep" -> playback.sleepUntil(value);
                    case "chapterSleep" -> playback.sleepAtChapter(value);
                    case "stop" -> {
                        playback.stopPlayback();
                        lastPlayback = "";
                    }
                }
            });
        }

        @JavascriptInterface public void request(int id, String method, String path, String payload) {
            requests.execute(() -> {
                int status = 503;
                String result = "{\"error\":\"AudioStream network request failed.\"}";
                if (closed) return;
                try {
                    if ("POST".equals(method) && "/android/download/position".equals(path)) {
                        String saved = account.localPosition(new JSONObject(payload).getString("item"));
                        status = 200;
                        result = saved != null ? saved : "{}";
                    } else if ("POST".equals(method) && "/android/download/list".equals(path)) {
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
                    } else if (!isListenerApi(path) || (path.startsWith("/api/auth/")
                            && !(path.equals("/api/auth/claim") && method.equals("POST")))
                            || !Set.of("POST", "PUT", "DELETE").contains(method)) {
                        status = 403;
                    } else {
                        HttpURLConnection upstream = account.client.openResponse(method, path,
                                payload.isEmpty() ? null : new JSONObject(payload),
                                account.listener, null, null, account.generation);
                        try {
                            status = upstream.getResponseCode();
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
