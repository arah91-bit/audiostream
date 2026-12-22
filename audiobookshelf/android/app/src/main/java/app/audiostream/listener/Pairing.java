package app.audiostream.listener;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;

record Pairing(URI base) {
    static Pairing parse(String input) {
        URI uri = URI.create(input.trim());
        if ("audiostream".equals(uri.getScheme())) {
            String query = uri.getRawQuery();
            if (!"pair".equals(uri.getRawAuthority()) || !"".equals(uri.getRawPath())
                    || uri.getRawFragment() != null || query == null
                    || !query.startsWith("url=") || query.contains("&")) {
                throw new IllegalArgumentException("Invalid AudioStream pairing link");
            }
            try {
                uri = URI.create(URLDecoder.decode(query.substring(4), "UTF-8"));
            } catch (java.io.UnsupportedEncodingException impossible) {
                throw new AssertionError(impossible);
            }
        }
        String scheme = uri.getScheme();
        if (scheme == null || uri.getHost() == null || uri.getPort() > 65535 || uri.getPort() == 0
                || uri.getRawAuthority().endsWith(":") || uri.getRawUserInfo() != null
                || uri.getRawQuery() != null || uri.getRawFragment() != null
                || !safePath(uri.getRawPath())) {
            throw new IllegalArgumentException("Enter a complete AudioStream server URL");
        }
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!scheme.equals("https") && !scheme.equals("http")) {
            throw new IllegalArgumentException("Use an HTTPS or HTTP server URL");
        }
        int port = uri.getPort();
        boolean defaultPort = port == -1 || (scheme.equals("https") && port == 443)
                || (scheme.equals("http") && port == 80);
        return new Pairing(URI.create(scheme + "://" + uri.getHost().toLowerCase(Locale.ROOT)
                + (defaultPort ? "" : ":" + port) + uri.getRawPath().replaceFirst("/+$", "")));
    }

    private static boolean safePath(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.contains("%2f") || lower.contains("%5c") || lower.contains("%25")) return false;
        for (String segment : lower.replace("%2e", ".").split("/")) {
            if (segment.equals(".") || segment.equals("..")) return false;
        }
        return true;
    }

    URI endpoint(String path) {
        URI suffix = URI.create(path);
        if (!path.startsWith("/api/") || suffix.getRawFragment() != null
                || !safePath(suffix.getRawPath())) {
            throw new IllegalArgumentException("Invalid AudioStream API path");
        }
        return URI.create(base + path);
    }

    String scope(String listener) {
        return digest(base + "\n" + listener);
    }

    static String digest(String value) {
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte b : bytes) hex.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    @Override public String toString() {
        return base.toString();
    }
}
