package app.audiostream.listener;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ComponentName;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int SCAN_QR = 1;
    private static final int CAMERA_PERMISSION = 2;
    private final ExecutorService requests = Executors.newSingleThreadExecutor();
    private static final Map<Pairing, ServerClient> CLIENTS = new HashMap<>();
    private SharedPreferences stored;
    private SessionVault vault;
    private Pairing server;
    private ServerClient client;
    private ListenerLibrary account;
    private boolean online;

    private LinearLayout page;
    private TextView status;
    private int screen;
    private PlaybackService playback;
    private ListenerWebView listenerWeb;
    private boolean bound;
    private final Runnable playerChanged = this::publishPlayback;
    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            playback = ((PlaybackService.Connection) binder).service();
            playback.setListener(playerChanged);
            connectPlaybackAccount();
            publishPlayback();
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            playback = null;
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        stored = getSharedPreferences("pairing", MODE_PRIVATE);
        vault = new SessionVault(getApplicationContext());
        bound = bindService(new Intent(this, PlaybackService.class), connection, BIND_AUTO_CREATE);
        String selected = stored.getString("server", null);
        if (selected == null) showPairing();
        else select(Pairing.parse(selected));
        acceptLink(getIntent());
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::navigateBack);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        acceptLink(intent);
        if (PlaybackService.SHOW_PLAYER.equals(intent.getAction())) {
            showRequestedPlayer();
        }
    }

    private void showRequestedPlayer() {
        if (listenerWeb == null || !PlaybackService.SHOW_PLAYER.equals(getIntent().getAction())) return;
        setIntent(new Intent(Intent.ACTION_MAIN));
        listenerWeb.showPlayer();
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
        Button connect = button(fields, "Use server URL", () -> {
            String address = url.getText().toString().trim();
            try {
                Pairing.parse(address);
            } catch (IllegalArgumentException invalid) {
                url.setError("Enter the full server URL, including https:// or http://");
                url.requestFocus();
                return;
            }
            dismissKeyboard(url);
            confirmPairing(address);
        });
        stylePrimary(connect);
        submitOnDone(url, connect);
        label(fields, "Enter the server address above or scan its pairing code.");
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
        else if (request == CAMERA_PERMISSION) notice("Camera unavailable. Enter your server URL above to pair manually.");
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == SCAN_QR && result == RESULT_OK && data != null) confirmPairing(data.getStringExtra("pairing"));
    }

    private void select(Pairing target) {
        closeWebListener();
        if (server != null) {
            stopPlayback();
        }
        account = null;
        online = false;
        server = target;
        stored.edit().putString("server", target.toString()).commit();
        client = CLIENTS.computeIfAbsent(target, pair -> new ServerClient(pair, vault));
        String remembered = stored.getString(target.scope("remembered-account"), null);
        if (remembered == null) {
            showLogin();
            return;
        }
        account = new ListenerLibrary(this, target, remembered, client);
        connectPlaybackAccount();
        showLibrary();
    }

    private void showLogin() {
        showCredentials(false);
    }

    private void showCredentials(boolean recovery) {
        showCredentials(recovery, "");
    }

    private void showCredentials(boolean recovery, String previousName) {
        layout(recovery ? "Set password" : "Sign in to AudioStream");
        if (recovery) label(page, "Ask the server owner for a one-time code. Choose a password with at least 12 characters.");
        EditText username = input(page, "Username", InputType.TYPE_CLASS_TEXT);
        EditText code = recovery ? input(page, "One-time code", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_PASSWORD) : null;
        EditText password = input(page, recovery ? "New password" : "Password", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        Button signIn = button(page, recovery ? "Set password and sign in" : "Sign in", null);
        username.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_NEXT);
        stylePrimary(signIn);
        if (!previousName.isEmpty()) {
            username.setText(previousName);
            (code != null ? code : password).requestFocus();
        }
        submitOnDone(password, signIn);
        signIn.setOnClickListener(view -> {
            if (username.getText().toString().trim().isEmpty() || password.length() == 0) {
                boolean missingName = username.getText().toString().trim().isEmpty();
                EditText missing = missingName ? username : password;
                missing.setError(missingName ? "Enter a username" : "Enter a password");
                missing.requestFocus();
                notice("Enter your username and password.");
                return;
            }
            String token = code == null ? "" : code.getText().toString().trim();
            if (recovery && (token.isEmpty() || password.length() < 12 || password.length() > 1024)) {
                notice("Enter a one-time code and a password of 12 to 1024 characters.");
                return;
            }
            dismissKeyboard(password);
            signIn.setEnabled(false);
            String name = username.getText().toString();
            String secret = password.getText().toString();
            ServerClient selected = client;
            ListenerLibrary previous = account;
            layout("Signing in");
            button(page, "Change server", this::showPairing);
            stopPlayback();
            account = null;
            run(() -> {
                selected.clear();
                JSONObject credentials = new JSONObject().put("username", name).put("password", secret);
                if (recovery) credentials.put("code", token);
                return selected.request("POST", recovery ? "/api/auth/recover" : "/api/auth/login",
                        credentials, null).getJSONObject("user");
            }, user -> signedIn(user, true), failure -> {
                account = previous;
                showCredentials(recovery, name);
                notice(failure instanceof ServerClient.ResponseException response && response.status == 401
                        ? "Check your username and credentials, then try again." : failure.getMessage());
            });
        });
        button(page, recovery ? "Back to sign in" : "Set or reset password with a code",
                () -> showCredentials(!recovery, username.getText().toString()));
        if (account != null) button(page, "Show downloads", this::showLibrary);
        button(page, "Change server", this::showPairing);
    }

    private void signedIn(JSONObject user, boolean connected) {
        String id = user.optString("id");
        if (id.isEmpty()) {
            notice("Server returned an invalid listener account.");
            return;
        }
        stored.edit().putString(server.scope("remembered-account"), id)
                .putString(server.scope(id) + "-user", user.toString()).commit();
        account = new ListenerLibrary(this, server, id, client);
        online = connected;
        connectPlaybackAccount();
        showLibrary();
        publishPlayback();
    }

    private void connectPlaybackAccount() {
        if (playback == null || account == null) return;
        if (!playback.belongsTo(account)) playback.stopPlayback();
        playback.updateConnection(account, online);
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
        if (account == null) {
            showLogin();
            return;
        }
        if (listenerWeb == null) showWebListener();
    }

    private void showWebListener() {
        screen++;
        String identity = stored.getString(server.scope(account.listener) + "-user", "");
        listenerWeb = new ListenerWebView(this, server, account, identity, requests, this::logout, this::showLogin, this::showPairing, connected -> {
            online = connected;
            connectPlaybackAccount();
        }, () -> playback);
        FrameLayout viewport = new FrameLayout(this);
        viewport.addView(listenerWeb.view(), new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        viewport.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT < 30) return insets;
            var safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                    | WindowInsets.Type.ime());
            // Size the WebView itself so CSS fixed controls stay inside the visible viewport.
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsets.CONSUMED;
        });
        setContentView(viewport);
        viewport.requestApplyInsets();
        listenerWeb.updatePlayback();
        showRequestedPlayer();
    }

    private void closeWebListener() {
        if (listenerWeb != null) {
            listenerWeb.close();
            listenerWeb = null;
        }
    }

    private void publishPlayback() {
        if (listenerWeb != null) listenerWeb.updatePlayback();
    }

    private void stopPlayback() {
        if (playback != null) playback.stopPlayback();
        else stopService(new Intent(this, PlaybackService.class));
    }

    @SuppressWarnings("deprecation")
    @android.annotation.SuppressLint("GestureBackNavigation")
    @Override public void onBackPressed() {
        // Devices before Android 13 dispatch back through this method.
        navigateBack();
    }

    private void navigateBack() {
        ListenerWebView listener = listenerWeb;
        if (listener == null) {
            leaveActivity();
        } else {
            listener.view().evaluateJavascript("window.handleAndroidBack?.() ?? false", handled -> {
                if (listenerWeb == listener && !"true".equals(handled)) leaveActivity();
            });
        }
    }

    private void leaveActivity() {
        if (!moveTaskToBack(false)) finishAfterTransition();
    }

    @Override protected void onStart() {
        super.onStart();
        if (playback != null) playback.setListener(playerChanged);
        publishPlayback();
    }

    @Override protected void onDestroy() {
        if (playback != null) playback.removeListener(playerChanged);
        closeWebListener();
        if (bound) unbindService(connection);
        requests.shutdown();
        super.onDestroy();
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
        closeWebListener();
        screen++;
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
        TextView brand = label(page, "AudioStream");
        brand.setTextSize(22);
        brand.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        brand.setGravity(android.view.Gravity.CENTER_VERTICAL);
        brand.setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.app_icon, 0, 0, 0);
        brand.setCompoundDrawablePadding(margin / 2);
        brand.setPadding(0, 0, 0, margin);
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

    private void dismissKeyboard(View field) {
        android.view.inputmethod.InputMethodManager keyboard =
                getSystemService(android.view.inputmethod.InputMethodManager.class);
        if (keyboard != null) keyboard.hideSoftInputFromWindow(field.getWindowToken(), 0);
    }

    private void submitOnDone(EditText field, Button action) {
        field.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_DONE);
        field.setOnEditorActionListener((view, id, event) -> {
            if (id != android.view.inputmethod.EditorInfo.IME_ACTION_DONE) return false;
            if (action.isEnabled()) action.performClick();
            return true;
        });
    }

    private EditText input(LinearLayout parent, String hint, int type) {
        EditText input = new EditText(this);
        input.setId(View.generateViewId());
        TextView caption = label(parent, hint);
        caption.setLabelFor(input.getId());
        caption.setPadding(0, 16, 0, 0);
        if (hint.equals("Server URL")) {
            input.setHint("https://books.example.com");
            input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        } else if (hint.toLowerCase(java.util.Locale.ROOT).contains("username")) {
            input.setAutofillHints(View.AUTOFILL_HINT_USERNAME);
        } else if (hint.toLowerCase(java.util.Locale.ROOT).contains("password")) {
            input.setAutofillHints(hint.startsWith("New") ? "newPassword" : View.AUTOFILL_HINT_PASSWORD);
        }
        input.setInputType(type);
        input.setSingleLine(true);
        parent.addView(input);
        return input;
    }

    private void stylePrimary(Button button) {
        button.setBackgroundTintList(android.content.res.ColorStateList.valueOf(getColor(R.color.gold)));
        button.setTextColor(getColor(R.color.ink));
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
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setVisibility(View.VISIBLE);
        status.setText(message);
    }
}
