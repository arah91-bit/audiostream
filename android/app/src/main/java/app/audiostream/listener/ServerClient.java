package app.audiostream.listener;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.HttpCookie;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

final class ServerClient {
    private static final String COOKIE = "audiostream_session";
    private final Pairing pairing;
    private final SessionVault vault;
    private final String vaultKey;
    private String session;
    private long generation;

    ServerClient(Pairing pairing, SessionVault vault) {
        this.pairing = pairing;
        this.vault = vault;
        vaultKey = pairing.scope("");
        session = vault.read(vaultKey);
    }

    synchronized long generation() {
        return generation;
    }

    synchronized void clear() {
        generation++;
        session = null;
        vault.clear(vaultKey);
    }

    JSONObject request(String method, String path, JSONObject body, String listener) throws Exception {
        return request(method, path, body, listener, generation());
    }

    JSONObject request(String method, String path, JSONObject body, String listener,
                       long expectedGeneration) throws Exception {
        HttpURLConnection connection = open(method, path, body, listener, null, expectedGeneration);
        try (InputStream input = connection.getInputStream();
             ByteArrayOutputStream content = new ByteArrayOutputStream()) {
            copy(input, content);
            return new JSONObject(new String(content.toByteArray(), StandardCharsets.UTF_8));
        } finally {
            connection.disconnect();
        }
    }

    HttpURLConnection open(String method, String path, JSONObject body, String listener,
                          String range, long expectedGeneration) throws IOException {
        HttpURLConnection response = openResponse(method, path, body, listener, range, null, expectedGeneration);
        int status = response.getResponseCode();
        if (status < 200 || status >= 300) {
            response.disconnect();
            throw new ResponseException(status);
        }
        return response;
    }

    HttpURLConnection openResponse(String method, String path, JSONObject body, String listener,
                                   String range, String ifRange, long expectedGeneration) throws IOException {
        URI target = pairing.endpoint(path);
        HttpURLConnection connection = connection(target, method);
        if (listener != null) connection.setRequestProperty("x-audiostream-listener", listener);
        if (target.getPath().endsWith("/events")) connection.setReadTimeout(35_000);
        if (range != null) connection.setRequestProperty("Range", range);
        if (ifRange != null) connection.setRequestProperty("If-Range", ifRange);
        try {
            synchronized (this) {
                if (generation != expectedGeneration) throw new IOException("Sign-in changed");
                String cookie = cookieHeader(target);
                if (cookie != null) connection.setRequestProperty("Cookie", cookie);
            }
            if (body != null || "POST".equals(method)) {
                writeJson(connection, body);
            }
            connection.getResponseCode();
            synchronized (this) {
                if (generation != expectedGeneration) throw new IOException("Sign-in changed");
                for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                    if ("Set-Cookie".equalsIgnoreCase(header.getKey())) {
                        for (String value : header.getValue()) updateCookie(target, value);
                    }
                }
            }
            return connection;
        } catch (Exception error) {
            connection.disconnect();
            if (error instanceof IOException ioError) throw ioError;
            throw new IOException("Could not contact the AudioStream server", error);
        }
    }

    synchronized String signOutLocally() {
        String cookie = cookieHeader(pairing.endpoint("/api/auth/logout"));
        clear();
        return cookie;
    }

    void revoke(String cookie) throws IOException {
        if (cookie == null) return;
        HttpURLConnection connection = connection(pairing.endpoint("/api/auth/logout"), "POST");
        try {
            connection.setRequestProperty("Cookie", cookie);
            writeJson(connection, null);
            connection.getResponseCode();
        } finally {
            connection.disconnect();
        }
    }

    private static void writeJson(HttpURLConnection connection, JSONObject body) throws IOException {
        byte[] bytes = (body == null ? "{}" : body.toString()).getBytes(StandardCharsets.UTF_8);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json");
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream output = connection.getOutputStream()) {
            output.write(bytes);
        }
    }

    private static HttpURLConnection connection(URI target, String method) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) target.toURL().openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(8000);
        connection.setRequestMethod(method);
        connection.setRequestProperty("Accept-Encoding", "identity");
        return connection;
    }

    private String cookieHeader(URI target) {
        if (session == null) return null;
        String[] fields = session.split("\n", 4);
        if (Long.parseLong(fields[0]) <= System.currentTimeMillis()
                || (Boolean.parseBoolean(fields[1]) && !"https".equals(target.getScheme()))
                || !pathMatches(fields[2], target.getPath())) return null;
        return COOKIE + "=" + fields[3];
    }

    private void updateCookie(URI target, String header) throws Exception {
        for (HttpCookie cookie : HttpCookie.parse(header)) {
            if (!COOKIE.equals(cookie.getName()) || cookie.getDomain() != null
                    || (cookie.getSecure() && !"https".equals(target.getScheme()))) continue;
            String path = cookie.getPath();
            if (path == null || !path.startsWith("/")) {
                path = target.getPath().substring(0, target.getPath().lastIndexOf('/'));
                if (path.isEmpty()) path = "/";
            }
            if (cookie.hasExpired() || cookie.getValue().isEmpty()) {
                session = null;
                vault.clear(vaultKey);
            } else {
                long maxAge = cookie.getMaxAge();
                long expiry = maxAge < 0 ? Long.MAX_VALUE : System.currentTimeMillis()
                        + Math.min(maxAge, 400L * 86400) * 1000;
                session = expiry + "\n" + cookie.getSecure() + "\n" + path + "\n" + cookie.getValue();
                vault.save(vaultKey, session);
            }
        }
    }

    private static boolean pathMatches(String cookiePath, String targetPath) {
        return targetPath.equals(cookiePath)
                || targetPath.startsWith(cookiePath.endsWith("/") ? cookiePath : cookiePath + "/");
    }

    static void copy(InputStream input, OutputStream output) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        int count;
        while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
    }

    static final class ResponseException extends IOException {
        final int status;

        ResponseException(int status) {
            super(status == 401 ? "Sign in to AudioStream" : "Server request failed (" + status + ")");
            this.status = status;
        }
    }
}
