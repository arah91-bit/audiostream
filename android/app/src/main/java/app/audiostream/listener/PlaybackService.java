package app.audiostream.listener;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

public final class PlaybackService extends Service {
    static final String SHOW_PLAYER = "app.audiostream.listener.SHOW_PLAYER";
    private static final String CHANNEL = "audiobook-playback";
    private static final String TOGGLE = "app.audiostream.listener.TOGGLE_PLAYBACK";
    private static final int NOTIFICATION = 1;
    // A briefly paused audiobook can resume from a headset without restarting the service.
    private static final long PAUSE_GRACE_MS = 10 * 60 * 1000L;
    private static final AudioAttributes AUDIO = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();

    final class Connection extends Binder {
        PlaybackService service() { return PlaybackService.this; }
    }

    private final Handler clock = new Handler(Looper.getMainLooper());
    private final ExecutorService requests = Executors.newSingleThreadExecutor();
    private final ExecutorService artworkRequests = Executors.newSingleThreadExecutor();
    private Future<?> artworkRequest;
    private final Connection binder = new Connection();
    private final Runnable leaveForeground = () -> stopForeground(STOP_FOREGROUND_DETACH);
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) pause();
        }
    };
    private NotificationManager notifications;
    private AudioManager audio;
    private AudioFocusRequest focus;
    private boolean focusGranted;
    private boolean focusInterrupted;
    private MediaSession media;
    private PendingIntent openPlayer;
    private Runnable listener;
    private ListenerLibrary account;
    private ListenerLibrary syncAccount;
    private ConnectivityManager connectivity;
    private final ConnectivityManager.NetworkCallback network = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network connected) {
            if (syncAccount != null) refreshProgress(syncAccount);
        }

        @Override public void onLost(Network disconnected) {
            if (connectivity.getActiveNetwork() == null) online = false;
        }
    };
    private String item;
    private String title;
    private JSONObject session;
    private Bitmap artwork;
    private boolean online;
    private boolean local;
    private TrackSource currentStream;
    private int opening;
    private boolean loading;
    private String error;
    private boolean authenticationFailed;
    private MediaPlayer player;
    private boolean ready;
    private boolean playing;
    private boolean playWhenReady;
    private boolean pendingAutoplay;
    private boolean finished;
    private float speed = 1;
    private double sleepChapterEnd = -1;
    private final Runnable sleep = this::pause;
    private int trackIndex;
    private double trackOffset;
    private double requestedPosition;
    private double lastCheckpoint;

    @Override public void onCreate() {
        super.onCreate();
        connectivity = getSystemService(ConnectivityManager.class);
        connectivity.registerDefaultNetworkCallback(network, clock);
        notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "Audiobook playback",
                NotificationManager.IMPORTANCE_LOW));
        audio = getSystemService(AudioManager.class);
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(AUDIO).setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener(this::onAudioFocusChange, clock).build();
        openPlayer = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class)
                .setAction(SHOW_PLAYER).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE);
        media = new MediaSession(this, "AudioStream");
        media.setSessionActivity(openPlayer);
        media.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { resume(); }
            @Override public void onPause() { pause(); }
            @Override public void onStop() { stopPlayback(); }
            @Override public void onSeekTo(long position) { seek(position / 1000.0, playWhenReady); }
        }, clock);
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, RECEIVER_NOT_EXPORTED);
        else registerReceiver(noisy, filter);
    }

    @Override public IBinder onBind(Intent intent) { return binder; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && TOGGLE.equals(intent.getAction())) {
            if (account == null) stopSelf(startId);
            else toggle();
        }
        return START_NOT_STICKY;
    }

    void setListener(Runnable listener) { this.listener = listener; }

    void removeListener(Runnable listener) {
        if (this.listener == listener) this.listener = null;
    }

    boolean belongsTo(ListenerLibrary candidate) { return account != null && account.sameScope(candidate); }
    JSONObject session() { return session; }
    String title() { return title; }
    String error() { return error; }
    boolean authenticationFailed() { return authenticationFailed; }
    boolean ready() { return ready; }
    boolean wantsPlayback() { return playWhenReady; }
    boolean isPlaying() { return playing; }
    boolean isUsingDownload() { return local || (currentStream != null && currentStream.isUsingDownload()); }
    boolean isFinished() { return finished; }
    String item() { return item; }

    void sleepUntil(double deadline) {
        clock.removeCallbacks(sleep);
        if (Double.isFinite(deadline) && deadline > 0) {
            clock.postDelayed(sleep, Math.max(0, (long) deadline - System.currentTimeMillis()));
        }
    }

    void sleepAtChapter(double end) {
        sleepChapterEnd = end;
    }

    void setSpeed(double next) {
        if (!Double.isFinite(next) || next < 0.5 || next > 3.5) return;
        speed = (float) next;
        if (playing) {
            applySpeed();
            publish();
        }
    }

    private void applySpeed() {
        if (player != null) {
            try {
                player.setPlaybackParams(new android.media.PlaybackParams().allowDefaults().setSpeed(speed));
            } catch (IllegalArgumentException | IllegalStateException ignored) {
                // Some devices do not support the full speed range.
            }
        }
    }

    void setPlaying(boolean play) {
        if (play) resume();
        else pause();
    }

    boolean hasPendingAutoplay() { return pendingAutoplay; }

    void open(ListenerLibrary selected, String item, String title, boolean connected, boolean autoPlay,
              JSONObject acquisitionSession) {
        open(selected, item, title, connected, autoPlay, acquisitionSession, null);
    }

    void openPassage(ListenerLibrary selected, ReaderPassage passage, boolean connected, boolean autoPlay) {
        open(selected, passage.item(), passage.title(), connected, autoPlay, null, passage);
    }

    private void open(ListenerLibrary selected, String item, String title, boolean connected, boolean autoPlay,
                      JSONObject acquisitionSession, ReaderPassage passage) {
        if (passage == null && acquisitionSession == null && belongsTo(selected) && item.equals(this.item)
                && error == null && (connected || local)) {
            if (connected) refreshProgress(selected);
            if (autoPlay) resume();
            return;
        }
        clearPlayback();
        account = selected;
        syncAccount = selected;
        this.item = item;
        this.title = title;
        online = connected;
        playWhenReady = autoPlay;
        pendingAutoplay = acquisitionSession != null || (passage != null && autoPlay);
        if (passage != null) requestedPosition = passage.time();
        loading = true;
        try {
            startService(new Intent(this, PlaybackService.class));
            promote();
        } catch (IllegalStateException failure) {
            fail("Open AudioStream to start playback.");
            return;
        }
        publish();
        int request = opening;
        requests.execute(() -> {
            try {
                JSONObject downloaded = selected.localSession(item);
                JSONObject next = connected && acquisitionSession != null ? acquisitionSession : downloaded;
                String winner = null;
                if (passage != null) {
                    // The reader already opened the session. A second /play would restore stale progress.
                    next = passage.playbackSession(downloaded);
                } else if (connected) {
                    try {
                        String pending = selected.progress.pendingPosition(item);
                        winner = selected.progress.flush(item);
                        if (acquisitionSession != null && pending != null && winner == null) {
                            // The session was opened before the upload and may have an older position.
                            winner = selected.progress.localPosition(item);
                        }
                    } catch (Exception ignored) {
                        // A later reconnect can retry listening progress independently of opening the book.
                    }
                    try {
                        if (acquisitionSession == null) next = selected.request("POST", "/api/player/" + Uri.encode(item)
                                + "/play", null).getJSONObject("session");
                    } catch (IOException failure) {
                        if (downloaded == null) throw failure;
                    }
                }
                if (next == null) throw new IOException("Download this audiobook to play offline.");
                boolean offline = passage == null ? next == downloaded : passage.local();
                // Keep the server's resume position and journal reconciliation even when
                // a matching local recording supplies the audio.
                boolean useDownload = offline || selected.canPlayDownload(item, next, downloaded);
                JSONObject opened = next;
                String reconciled = winner;
                clock.post(() -> {
                    if (request != opening) return;
                    if (selected.client.generation() != selected.generation) {
                        stopPlayback();
                        return;
                    }
                    session = opened;
                    local = useDownload;
                    this.title = opened.optString("title", title);
                    updateMetadata();
                    String coverPath = opened.optString("coverUrl", "");
                    artworkRequest = artworkRequests.submit(() -> {
                        Bitmap cover = selected.artwork(item, coverPath, connected && !useDownload);
                        if (cover == null) return;
                        clock.post(() -> {
                            if (request != opening || error != null) return;
                            artwork = cover;
                            updateMetadata();
                            publish();
                        });
                    });
                    double position = opened.optDouble("currentTime", 0);
                    if (passage != null) {
                        // Honor zero too. Record this like a user seek before starting output.
                        loadTrack(position, true);
                        return;
                    }
                    try {
                        // A reconnect or seek can change the journal before the opening reaches the player.
                        String saved = offline ? selected.progress.localPosition(item) : selected.progress.pendingPosition(item);
                        JSONObject latest = saved == null ? selected.progress.currentReconciliation(item, reconciled)
                                : new JSONObject(saved);
                        if (latest != null) position = latest.getDouble("currentTime");
                    } catch (Exception ignored) {
                        // A damaged journal entry does not prevent using the playback session.
                    }
                    loadTrack(position, false);
                });
            } catch (Exception failure) {
                clock.post(() -> {
                    if (request != opening) return;
                    authenticationFailed = failure instanceof ServerClient.ResponseException response
                            && response.status == 401;
                    fail(failure.getMessage() == null ? "Audio could not play." : failure.getMessage());
                });
            }
        });
    }

    double position() {
        return ready && !finished ? trackOffset + player.getCurrentPosition() / 1000.0 : requestedPosition;
    }

    void toggle() {
        if (playWhenReady) pause();
        else resume();
    }

    void seek(double position, boolean play) {
        if (session == null || error != null) return;
        if (play && !prepareToPlay()) return;
        playWhenReady = play;
        loadTrack(position, true);
    }

    private void resume() {
        if (account == null || error != null || playWhenReady || !prepareToPlay()) return;
        playWhenReady = true;
        if (finished) loadTrack(0, true);
        else {
            startIfReady();
            publish();
        }
    }

    private boolean prepareToPlay() {
        try {
            promote();
            return true;
        } catch (IllegalStateException failure) {
            return false;
        }
    }

    private void onAudioFocusChange(int change) {
        if (change == AudioManager.AUDIOFOCUS_GAIN && focusInterrupted && playWhenReady) {
            focusInterrupted = false;
            focusGranted = true;
            startIfReady();
            publish();
        } else if (change == AudioManager.AUDIOFOCUS_LOSS) {
            pause();
        } else if (playWhenReady && (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
                || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)) {
            focusInterrupted = true;
            focusGranted = false;
            pauseOutput();
            publish();
        }
    }

    private void pauseOutput() {
        if (playing) {
            player.pause();
            playing = false;
            checkpoint(false);
        }
        clock.removeCallbacks(tick);
    }

    private void releaseFocus() {
        focusInterrupted = false;
        focusGranted = false;
        audio.abandonAudioFocusRequest(focus);
    }

    private void pause() {
        if (!playWhenReady) return;
        playWhenReady = false;
        pauseOutput();
        releaseFocus();
        clock.postDelayed(leaveForeground, PAUSE_GRACE_MS);
        publish();
    }

    private void loadTrack(double position, boolean changed) {
        try {
            JSONArray tracks = session.getJSONArray("tracks");
            if (tracks.length() == 0) throw new IOException("Book has no audio tracks");
            double duration = session.optDouble("duration", 0);
            if (duration > 0 && position >= duration) position = changed ? Math.max(0, duration - 0.25) : 0;
            int next = 0;
            while (next + 1 < tracks.length() && tracks.getJSONObject(next + 1).getDouble("startOffset") <= position) next++;
            JSONObject track = tracks.getJSONObject(next);
            releasePlayer();
            trackIndex = next;
            trackOffset = track.getDouble("startOffset");
            requestedPosition = position;
            lastCheckpoint = position;
            finished = false;
            loading = true;
            if (changed) recordPosition(position, false);

            MediaPlayer current = new MediaPlayer();
            player = current;
            current.setAudioAttributes(AUDIO);
            current.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            if (local) current.setDataSource(account.track(item, trackIndex).getAbsolutePath());
            else {
                currentStream = account.stream(item, session, trackIndex);
                current.setDataSource(currentStream);
            }
            long relative = Math.max(0, Math.round((position - trackOffset) * 1000));
            current.setOnPreparedListener(prepared -> {
                if (player != prepared) return;
                if (relative == 0) trackReady();
                else {
                    prepared.setOnSeekCompleteListener(seeked -> {
                        if (player == seeked) trackReady();
                    });
                    prepared.seekTo(relative, MediaPlayer.SEEK_CLOSEST);
                }
            });
            current.setOnCompletionListener(completed -> {
                if (player != completed) return;
                if (trackIndex + 1 < tracks.length()) {
                    loadTrack(tracks.optJSONObject(trackIndex + 1).optDouble("startOffset"), true);
                } else {
                    checkpoint(true);
                    requestedPosition = session.optDouble("duration", position());
                    finished = true;
                    playing = false;
                    pause();
                    stopForeground(STOP_FOREGROUND_DETACH);
                    clock.removeCallbacks(leaveForeground);
                }
            });
            current.setOnErrorListener((failed, type, detail) -> {
                if (player == failed) fail("Audio could not play. Return to the audiobook and try again.");
                return true;
            });
            current.prepareAsync();
            publish();
        } catch (Exception failure) {
            fail(failure.getMessage() == null ? "Audio could not play." : failure.getMessage());
        }
    }

    private void trackReady() {
        loading = false;
        ready = true;
        startIfReady();
        publish();
    }

    private void startIfReady() {
        if (!ready || !playWhenReady || playing || focusInterrupted) return;
        if (!focusGranted && audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            if (pendingAutoplay) fail("Android audio focus is unavailable.");
            else pause();
            return;
        }
        focusGranted = true;
        player.start();
        applySpeed();
        playing = true;
        pendingAutoplay = false;
        clock.postDelayed(tick, 1000);
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!playing) return;
            if (sleepChapterEnd >= 0 && position() >= sleepChapterEnd - 0.5) {
                sleepChapterEnd = -1;
                pause();
                return;
            }
            if (position() - lastCheckpoint >= 5) checkpoint(false);
            notifyListener();
            clock.postDelayed(this, 1000);
        }
    };

    private void checkpoint(boolean completed) {
        if (!ready || finished) return;
        double position = completed ? session.optDouble("duration", position()) : position();
        if (!completed && Math.abs(position - lastCheckpoint) < 0.1) return;
        recordPosition(position, completed);
    }

    private void recordPosition(double position, boolean completed) {
        ListenerLibrary selected = account;
        try {
            selected.progress.record(item, position, session.getDouble("duration"), completed);
            lastCheckpoint = position;
            if (online) flush(selected);
        } catch (Exception failure) {
            // A later checkpoint can retry writing the position.
        }
    }

    void connectProgress(ListenerLibrary selected, boolean connected) {
        syncAccount = selected;
        if (selected != null && connected) refreshProgress(selected);
    }

    private void refreshProgress(ListenerLibrary selected) {
        if (belongsTo(selected)) online = true;
        flush(selected);
    }

    private void flush(ListenerLibrary selected) {
        requests.execute(() -> {
            try {
                selected.progress.flush((book, winner) ->
                        clock.post(() -> applyReconciledPosition(selected, book, winner)));
            } catch (Exception ignored) {
                // Failed requests leave the mutation in the listener's journal.
            }
        });
    }

    private void applyReconciledPosition(ListenerLibrary selected, String book, String winner) {
        if (!belongsTo(selected) || !book.equals(item) || session == null || error != null) return;
        try {
            JSONObject latest = selected.progress.currentReconciliation(book, winner);
            if (latest == null) return;
            double position = latest.getDouble("currentTime");
            if (latest.getBoolean("isFinished")) {
                releasePlayer();
                releaseFocus();
                playWhenReady = false;
                loading = false;
                finished = true;
                requestedPosition = position;
                lastCheckpoint = position;
                publish();
            } else {
                loadTrack(position, false);
            }
        } catch (Exception ignored) {
            // Malformed positions cannot be applied to playback.
        }
    }

    private void releasePlayer() {
        clock.removeCallbacks(tick);
        ready = false;
        playing = false;
        MediaPlayer previous = player;
        player = null;
        currentStream = null;
        if (previous != null) previous.release();
    }

    private void fail(String message) {
        checkpoint(false);
        releasePlayer();
        releaseFocus();
        clock.removeCallbacks(leaveForeground);
        loading = false;
        playWhenReady = false;
        error = message;
        pendingAutoplay = false;
        media.setActive(false);
        stopForeground(STOP_FOREGROUND_REMOVE);
        notifications.cancel(NOTIFICATION);
        stopSelf();
        notifyListener();
    }

    void stopPlayback() {
        if (account == null) return;
        clearPlayback();
        stopForeground(STOP_FOREGROUND_REMOVE);
        notifications.cancel(NOTIFICATION);
        stopSelf();
        notifyListener();
    }

    private void updateMetadata() {
        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, session.optString("authorName"))
                .putLong(MediaMetadata.METADATA_KEY_DURATION, Math.round(session.optDouble("duration", 0) * 1000));
        if (artwork != null) metadata.putBitmap(MediaMetadata.METADATA_KEY_ART, artwork);
        media.setMetadata(metadata.build());
    }

    private void clearPlayback() {
        opening++;
        if (artworkRequest != null) artworkRequest.cancel(true);
        artworkRequest = null;
        artwork = null;
        clock.removeCallbacks(sleep);
        sleepChapterEnd = -1;
        checkpoint(false);
        releasePlayer();
        releaseFocus();
        clock.removeCallbacks(leaveForeground);
        media.setActive(false);
        media.setMetadata(null);
        account = null;
        item = null;
        title = null;
        session = null;
        pendingAutoplay = false;
        error = null;
        authenticationFailed = false;
        loading = false;
        playWhenReady = false;
        finished = false;
        requestedPosition = 0;
    }

    private void promote() {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION, notification());
        }
        clock.removeCallbacks(leaveForeground);
    }

    private Notification notification() {
        PendingIntent toggle = PendingIntent.getService(this, 0, new Intent(this, PlaybackService.class)
                .setAction(TOGGLE), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.playback_notification_icon).setLargeIcon(artwork).setContentTitle(title)
                .setContentText(session == null ? "AudioStream" : session.optString("authorName"))
                .setContentIntent(openPlayer).setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true).setShowWhen(false)
                .setStyle(new Notification.MediaStyle().setMediaSession(media.getSessionToken())
                        .setShowActionsInCompactView(0))
                .addAction(new Notification.Action.Builder(
                        android.graphics.drawable.Icon.createWithResource(this, playWhenReady
                                ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play),
                        playWhenReady ? "Pause" : "Play", toggle).build())
                .build();
    }

    // Android exempts notifications linked to an active media session from POST_NOTIFICATIONS.
    @SuppressLint("NotificationPermission")
    private void publish() {
        int state = loading && playWhenReady ? PlaybackState.STATE_BUFFERING
                : playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_STOP;
        if (session != null) actions |= PlaybackState.ACTION_SEEK_TO;
        media.setPlaybackState(new PlaybackState.Builder().setActions(actions)
                .setState(state, Math.round(position() * 1000), playing ? speed : 0, SystemClock.elapsedRealtime())
                .build());
        media.setActive(true);
        notifications.notify(NOTIFICATION, notification());
        notifyListener();
    }

    private void notifyListener() {
        if (listener != null) listener.run();
    }

    @Override public void onDestroy() {
        listener = null;
        connectivity.unregisterNetworkCallback(network);
        stopPlayback();
        unregisterReceiver(noisy);
        media.release();
        clock.removeCallbacksAndMessages(null);
        artworkRequests.shutdownNow();
        requests.shutdown();
        super.onDestroy();
    }
}
