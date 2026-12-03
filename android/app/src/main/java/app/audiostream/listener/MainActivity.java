package app.audiostream.listener;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int SCAN_QR = 1;
    private static final int CAMERA_PERMISSION = 2;
    private final ExecutorService requests = Executors.newSingleThreadExecutor();
    private final ExecutorService downloads = Executors.newSingleThreadExecutor();
    private final Handler clock = new Handler(Looper.getMainLooper());
    private final Map<Pairing, ServerClient> clients = new HashMap<>();
    private SharedPreferences stored;
    private SessionVault vault;
    private Pairing server;
    private ServerClient client;
    private ListenerLibrary account;
    private boolean online;

    private LinearLayout page;
    private LinearLayout bookList;
    private TextView status;
    private int screen;
    private MediaPlayer player;
    private JSONObject session;
    private boolean prepared;
    private int trackIndex;
    private boolean moved;
    private boolean seeking;
    private boolean playWhenReady;
    private double lastCheckpoint = -1;
    private SeekBar seekBar;
    private TextView positionLabel;
    private Button playPause;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        stored = getSharedPreferences("pairing", MODE_PRIVATE);
        vault = new SessionVault(this);
        String selected = stored.getString("server", null);
        if (selected == null) showPairing();
        else select(Pairing.parse(selected));
        acceptLink(getIntent());
        clock.postDelayed(tick, 1000);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::navigateBack);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        acceptLink(intent);
    }

    private void acceptLink(Intent intent) {
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getDataString() != null) {
            confirmPairing(intent.getDataString());
            setIntent(new Intent(Intent.ACTION_MAIN));
        }
    }

    private void showPairing() {
        if (server == null) {
            layout("Pair with a server");
            pairingFields(page);
            return;
        }
        LinearLayout fields = column();
        pairingFields(fields);
        new AlertDialog.Builder(this).setTitle("Change server").setView(fields)
                .setNegativeButton("Cancel", null).show();
    }

    private void pairingFields(LinearLayout fields) {
        EditText url = input(fields, "Server URL", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        button(fields, "Use server URL", () -> confirmPairing(url.getText().toString()));
        button(fields, "Scan pairing QR", this::requestQr);
    }

    private void confirmPairing(String input) {
        final Pairing target;
        try {
            target = Pairing.parse(input);
        } catch (IllegalArgumentException invalid) {
            notice("Enter an AudioStream URL such as https://books.example.com");
            return;
        }
        boolean cleartext = target.base().getScheme().equals("http");
        new AlertDialog.Builder(this).setTitle("Use this AudioStream server?")
                .setMessage(target + (cleartext ? "\n\nHTTP sends your password and listening activity without encryption." : ""))
                .setNegativeButton("Cancel", null)
                .setPositiveButton(cleartext ? "Connect over HTTP" : "Connect", (dialog, which) -> {
                    if (!target.equals(server)) select(target);
                }).show();
    }

    private void requestQr() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) scanQr();
        else requestPermissions(new String[] { Manifest.permission.CAMERA }, CAMERA_PERMISSION);
    }

    private void scanQr() {
        startActivityForResult(new Intent(this, QrScanner.class), SCAN_QR);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == CAMERA_PERMISSION && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) scanQr();
        else if (request == CAMERA_PERMISSION) notice("Camera permission is needed to scan a QR code.");
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == SCAN_QR && result == RESULT_OK && data != null) confirmPairing(data.getStringExtra("pairing"));
    }

    private void select(Pairing target) {
        stopPlayback();
        account = null;
        online = false;
        server = target;
        stored.edit().putString("server", target.toString()).commit();
        client = clients.computeIfAbsent(target, pair -> new ServerClient(pair, vault));
        layout("Connecting");
        button(page, "Change server", this::showPairing);
        ServerClient selected = client;
        String remembered = stored.getString(target.scope("remembered-account"), null);
        run(() -> selected.request("GET", "/api/auth/me", null, null).getJSONObject("user"),
                user -> signedIn(user, true), failure -> {
                    if (remembered != null) {
                        account = new ListenerLibrary(this, target, remembered, selected);
                        showLibrary();
                    } else {
                        showLogin();
                    }
                });
    }

    private void showLogin() {
        layout("Sign in to Audiobookshelf");
        EditText username = input(page, "Audiobookshelf username", InputType.TYPE_CLASS_TEXT);
        EditText password = input(page, "Audiobookshelf password", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        Button signIn = button(page, "Sign in", null);
        signIn.setOnClickListener(view -> {
            if (username.length() == 0 || password.length() == 0) {
                notice("Enter your Audiobookshelf username and password.");
                return;
            }
            signIn.setEnabled(false);
            String name = username.getText().toString();
            String secret = password.getText().toString();
            ServerClient selected = client;
            ListenerLibrary previous = account;
            layout("Signing in");
            button(page, "Change server", this::showPairing);
            account = null;
            run(() -> {
                selected.clear();
                JSONObject credentials = new JSONObject().put("username", name).put("password", secret);
                return selected.request("POST", "/api/auth/login", credentials, null).getJSONObject("user");
            }, user -> signedIn(user, true), failure -> {
                account = previous;
                showLogin();
                notice(failure instanceof ServerClient.ResponseException response && response.status == 401
                        ? "Audiobookshelf did not accept those credentials." : failure.getMessage());
            });
        });
        if (account != null) button(page, "Show downloads", this::showLibrary);
        button(page, "Change server", this::showPairing);
    }

    private void signedIn(JSONObject user, boolean connected) {
        String id = user.optString("id");
        if (id.isEmpty()) {
            notice("Server returned an invalid listener account.");
            return;
        }
        stored.edit().putString(server.scope("remembered-account"), id).commit();
        account = new ListenerLibrary(this, server, id, client);
        online = connected;
        if (online) flush();
        showLibrary();
    }

    private void logout() {
        stopPlayback();
        ServerClient selected = client;
        String cookie = selected.signOutLocally();
        stored.edit().remove(server.scope("remembered-account")).commit();
        account = null;
        online = false;
        layout("Signing out");
        run(() -> {
            selected.revoke(cookie);
            return null;
        }, ignored -> showLogin(), failure -> showLogin());
    }

    private void showLibrary() {
        layout("Your audiobooks");
        if (online) {
            EditText query = input(page, "Search your library", InputType.TYPE_CLASS_TEXT);
            button(page, "Search", () -> {
                String text = query.getText().toString().trim();
                if (!text.isEmpty()) loadBooks(text);
            });
        } else {
            notice("Online access unavailable. Your downloads are available here.");
            button(page, "Sign in again", this::showLogin);
        }
        button(page, "Change server", this::showPairing);
        button(page, "Sign out", this::logout);
        bookList = column();
        page.addView(bookList);
        loadBooks("");
    }

    private void loadBooks(String query) {
        ListenerLibrary selected = account;
        boolean connected = online;
        run(() -> {
            Map<String, String> books = new LinkedHashMap<>();
            for (var manifest : selected.manifests()) {
                JSONObject record = new JSONObject(new String(
                        new android.util.AtomicFile(manifest).readFully(), java.nio.charset.StandardCharsets.UTF_8));
                books.put(record.getString("libraryItemId"), record.getString("title"));
            }
            if (!connected) return books;
            if (query.isEmpty()) {
                JSONObject home = selected.request("GET", "/api/home", null);
                addBooks(books, home.optJSONArray("continueListening"), "id");
                for (String field : new String[] {"recommendationRows", "discoverRows"}) {
                    JSONArray rows = home.optJSONArray(field);
                    if (rows == null) continue;
                    for (int index = 0; index < rows.length(); index++) {
                        addBooks(books, rows.getJSONObject(index).optJSONArray("items"), "libraryItemId");
                    }
                }
            } else {
                JSONObject results = selected.request("GET", "/api/search?sort=in-library&q="
                        + Uri.encode(query), null);
                if (results.optJSONArray("items") != null) {
                    Map<String, String> matches = new LinkedHashMap<>();
                    addBooks(matches, results.getJSONArray("items"), "libraryItemId");
                    books.entrySet().removeIf(book -> !book.getValue().toLowerCase(Locale.ROOT)
                            .contains(query.toLowerCase(Locale.ROOT)));
                    books.putAll(matches);
                }
            }
            return books;
        }, books -> {
            bookList.removeAllViews();
            for (var book : books.entrySet()) {
                button(bookList, book.getValue(), () -> openBook(book.getKey(), book.getValue()));
            }
            if (books.isEmpty()) label(bookList, query.isEmpty() ? "No audiobooks on this screen." : "No matching audiobooks.");
        }, this::handleFailure);
    }

    private static void addBooks(Map<String, String> books, JSONArray items, String idKey) throws Exception {
        if (items == null) return;
        for (int index = 0; index < items.length(); index++) {
            JSONObject book = items.getJSONObject(index);
            if (!book.isNull(idKey)) books.putIfAbsent(book.getString(idKey), book.getString("title"));
        }
    }

    private void openBook(String item, String title) {
        layout(title);
        button(page, "Play", () -> startPlayback(item));
        ListenerLibrary selected = account;
        if (online) {
            Button download = button(page, "Download", null);
            download.setOnClickListener(view -> {
                download.setEnabled(false);
                notice("Downloading…");
                int viewId = screen;
                downloads.execute(() -> {
                    try {
                        selected.download(item);
                        runOnUiThread(() -> {
                            if (current(viewId)) notice("Download available on this device.");
                        });
                    } catch (Exception failure) {
                        runOnUiThread(() -> {
                            if (current(viewId)) {
                                download.setEnabled(true);
                                handleFailure(failure);
                            }
                        });
                    }
                });
            });
        }
        button(page, "Back to audiobooks", this::showLibrary);
        button(page, "Change server", this::showPairing);
    }

    private void startPlayback(String item) {
        ListenerLibrary selected = account;
        boolean connected = online;
        int viewId = screen;
        notice("Opening audiobook…");
        run(() -> {
            JSONObject downloaded = selected.localSession(item);
            JSONObject next = downloaded;
            if (connected) {
                try {
                    next = selected.request("POST", "/api/player/" + Uri.encode(item)
                            + "/play", null).getJSONObject("session");
                } catch (IOException failure) {
                    if (downloaded == null) throw failure;
                }
            }
            if (next == null) throw new IOException("Download this audiobook to play offline.");
            boolean local = next == downloaded;
            String saved = local ? selected.localPosition(item) : selected.pendingPosition(item);
            if (saved != null) next.put("currentTime", new JSONObject(saved).getDouble("currentTime"));
            return new PlayRequest(next, local);
        }, result -> {
            if (viewId != screen) return;
            stopPlayback();
            session = result.session();
            showPlayer(item, result.local());
        }, this::handleFailure);
    }

    private record PlayRequest(JSONObject session, boolean local) {}

    private void showPlayer(String item, boolean local) {
        layout(session.optString("title", "Now playing"));
        label(page, session.optString("authorName"));
        positionLabel = label(page, "");
        seekBar = new SeekBar(this);
        seekBar.setContentDescription("Position in audiobook");
        seekBar.setMax((int) Math.ceil(session.optDouble("duration", 0)));
        page.addView(seekBar);
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onStartTrackingTouch(SeekBar bar) { seeking = true; }
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {}
            @Override public void onStopTrackingTouch(SeekBar bar) {
                seeking = false;
                loadTrack(item, local, bar.getProgress(), playWhenReady, true);
            }
        });
        playPause = button(page, "Loading…", () -> {
            if (player == null || !prepared) return;
            playWhenReady = !player.isPlaying();
            if (playWhenReady) player.start();
            else {
                player.pause();
                checkpoint(false);
            }
            updatePlayer();
        });
        JSONArray chapters = session.optJSONArray("chapters");
        if (chapters != null) {
            for (int index = 0; index < chapters.length(); index++) {
                JSONObject chapter = chapters.optJSONObject(index);
                if (chapter != null) button(page, chapter.optString("title"),
                        () -> loadTrack(item, local, chapter.optDouble("start", 0), true, true));
            }
        }
        button(page, "Back to audiobooks", () -> {
            stopPlayback();
            showLibrary();
        });
        button(page, "Change server", this::showPairing);
        loadTrack(item, local, session.optDouble("currentTime", 0), true, false);
    }

    private void loadTrack(String item, boolean local, double position, boolean play, boolean changed) {
        try {
            JSONArray tracks = session.getJSONArray("tracks");
            if (tracks.length() == 0) throw new IOException("Book has no audio tracks");
            int next = 0;
            while (next + 1 < tracks.length() && tracks.getJSONObject(next + 1).getDouble("startOffset") <= position) next++;
            JSONObject track = tracks.getJSONObject(next);
            double duration = session.optDouble("duration", 0);
            if (duration > 0 && position >= duration) {
                position = changed ? Math.max(0, duration - 0.25) : 0;
                if (!changed) {
                    next = 0;
                    track = tracks.getJSONObject(0);
                }
            }
            double offset = track.getDouble("startOffset");
            long relative = Math.max(0, Math.round((position - offset) * 1000));
            releasePlayer();
            trackIndex = next;
            playWhenReady = play;
            if (changed) {
                recordPosition(position, false);
                lastCheckpoint = position;
            }
            MediaPlayer current = new MediaPlayer();
            player = current;
            current.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            if (local) current.setDataSource(account.track(item, trackIndex).getAbsolutePath());
            else current.setDataSource(new TrackSource(account, track.getString("streamUrl")));
            current.setOnPreparedListener(ready -> {
                if (player != ready) return;
                prepared = true;
                moved = false;
                lastCheckpoint = offset + relative / 1000.0;
                if (relative > 0) {
                    ready.setOnSeekCompleteListener(seeked -> {
                        if (player == seeked && playWhenReady) seeked.start();
                        updatePlayer();
                    });
                    ready.seekTo(relative, MediaPlayer.SEEK_CLOSEST);
                } else if (playWhenReady) ready.start();
                updatePlayer();
            });
            current.setOnCompletionListener(completed -> {
                if (player != completed) return;
                if (trackIndex + 1 < tracks.length()) {
                    loadTrack(item, local, tracks.optJSONObject(trackIndex + 1).optDouble("startOffset"), true, true);
                } else {
                    playWhenReady = false;
                    checkpoint(true);
                    moved = false;
                    updatePlayer();
                }
            });
            current.setOnErrorListener((failed, type, detail) -> {
                if (player == failed) {
                    releasePlayer();
                    playPause.setEnabled(false);
                    playPause.setText(R.string.audio_unavailable);
                    notice("Audio could not play. Return to the audiobook and try again.");
                }
                return true;
            });
            current.prepareAsync();
        } catch (Exception failure) {
            releasePlayer();
            handleFailure(failure);
        }
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (prepared && player != null) {
                if (player.isPlaying()) {
                    moved = true;
                    if (position() - lastCheckpoint >= 5) checkpoint(false);
                }
                updatePlayer();
            }
            clock.postDelayed(this, 1000);
        }
    };

    private double position() {
        JSONObject track = session.optJSONArray("tracks").optJSONObject(trackIndex);
        return track.optDouble("startOffset", 0) + player.getCurrentPosition() / 1000.0;
    }

    private void checkpoint(boolean finished) {
        if (!prepared || account == null || (!moved && !finished)) return;
        double position = finished ? session.optDouble("duration", position()) : position();
        if (!finished && Math.abs(position - lastCheckpoint) < 0.1) return;
        lastCheckpoint = position;
        recordPosition(position, finished);
    }

    private void recordPosition(double position, boolean finished) {
        try {
            account.record(session.getString("libraryItemId"), position, session.getDouble("duration"), finished);
            if (online) flush();
        } catch (Exception failure) {
            notice("Listening progress could not be saved.");
        }
    }

    private void flush() {
        ListenerLibrary selected = account;
        requests.execute(() -> {
            try {
                selected.flush();
            } catch (Exception ignored) {
                // A failed request leaves the original mutation in the listener's journal.
            }
        });
    }

    private void updatePlayer() {
        if (!prepared || player == null) return;
        if (!seeking) seekBar.setProgress((int) position());
        positionLabel.setText(String.format(Locale.ROOT, "%d:%02d", (int) position() / 60, (int) position() % 60));
        playPause.setText(player.isPlaying() ? "Pause" : "Resume");
    }

    private void releasePlayer() {
        prepared = false;
        if (player != null) {
            MediaPlayer previous = player;
            player = null;
            previous.release();
        }
    }

    private void stopPlayback() {
        checkpoint(false);
        releasePlayer();
        session = null;
        moved = false;
    }

    @SuppressWarnings("deprecation")
    @android.annotation.SuppressLint("GestureBackNavigation")
    @Override public void onBackPressed() {
        // Devices before Android 13 dispatch back through this method.
        navigateBack();
    }

    private void navigateBack() {
        if (session != null) {
            stopPlayback();
            showLibrary();
        } else if (account != null && bookList == null) {
            showLibrary();
        } else {
            if (!moveTaskToBack(false)) finishAfterTransition();
        }
    }

    @Override protected void onStop() {
        if (prepared && player.isPlaying()) {
            moved = true;
            playWhenReady = false;
            player.pause();
            checkpoint(false);
            updatePlayer();
        }
        super.onStop();
    }

    @Override protected void onDestroy() {
        stopPlayback();
        clock.removeCallbacksAndMessages(null);
        requests.shutdown();
        downloads.shutdown();
        super.onDestroy();
    }

    private void handleFailure(Exception failure) {
        if (failure instanceof ServerClient.ResponseException response && response.status == 401 && online) {
            online = false;
            stopPlayback();
            showLibrary();
        } else {
            notice(failure.getMessage() == null ? "AudioStream could not complete the request." : failure.getMessage());
        }
    }

    private interface Request<T> { T get() throws Exception; }
    private interface Result<T> { void receive(T result); }

    private <T> void run(Request<T> request, Result<T> success, Result<Exception> error) {
        int viewId = screen;
        requests.execute(() -> {
            try {
                T value = request.get();
                runOnUiThread(() -> {
                    if (current(viewId)) success.receive(value);
                });
            } catch (Exception failure) {
                runOnUiThread(() -> {
                    if (current(viewId)) error.receive(failure);
                });
            }
        });
    }

    private boolean current(int viewId) {
        return viewId == screen && !isFinishing() && !isDestroyed();
    }

    private void layout(String title) {
        screen++;
        bookList = null;
        ScrollView scroll = new ScrollView(this);
        page = column();
        scroll.addView(page);
        int margin = (int) (getResources().getDisplayMetrics().density * 18);
        LinearLayout content = page;
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                var safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                content.setPadding(margin + safe.left, margin + safe.top, margin + safe.right, margin + safe.bottom);
            }
            return insets;
        });
        page.setPadding(margin, margin, margin, margin);
        setContentView(scroll);
        label(page, "AudioStream").setTextSize(16);
        label(page, title).setTextSize(30);
        if (server != null) label(page, server.toString());
        status = label(page, "");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setVisibility(View.GONE);
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private TextView label(LinearLayout parent, String text) {
        TextView label = new TextView(this);
        label.setText(text);
        label.setTextSize(17);
        parent.addView(label);
        return label;
    }

    private EditText input(LinearLayout parent, String hint, int type) {
        EditText input = new EditText(this);
        input.setHint(hint);
        input.setInputType(type);
        input.setSingleLine(true);
        parent.addView(input);
        return input;
    }

    private Button button(LinearLayout parent, String title, Runnable action) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setText(title);
        if (action != null) button.setOnClickListener(view -> action.run());
        parent.addView(button);
        return button;
    }

    private void notice(String message) {
        status.setVisibility(View.VISIBLE);
        status.setText(message);
    }
}
