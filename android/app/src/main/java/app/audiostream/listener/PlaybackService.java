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
import java.util.concurrent.ForkJoinPool;
import java.util.concurrent.Future;

public final class PlaybackService extends Service {
    static final String SHOW_PLAYER = "app.audiostream.listener.SHOW_PLAYER";
    private static final String CHANNEL = "audiobook-playback";
    private static final String TOGGLE = "app.audiostream.listener.TOGGLE_PLAYBACK";
    private static final String BACK = "app.audiostream.listener.SKIP_BACK";
    private static final String FORWARD = "app.audiostream.listener.SKIP_FORWARD";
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
    private String item;
    private String title;
    private JSONObject session;
    private PlaybackRecording recording;
    private long activityTime;
    private boolean readAlongJump;
    private Bitmap artwork;
    private boolean online;
    private boolean local;
    private TrackSource currentStream;
    private int opening;
    private boolean loading;
    private String error;
    private MediaPlayer player;
    private boolean ready;
    private boolean playing;
    private boolean playWhenReady;
    private boolean finished;
    private float speed = 1;
    private int skipBack = 15;
    private int skipForward = 30;
    private double sleepChapterEnd = -1;
    private long sleepDeadline;
    private final Runnable sleep = () -> {
        sleepDeadline = 0;
        if (playWhenReady) pause();
        else notifyListener();
    };
    private int trackIndex;
    private double trackOffset;
    private double requestedPosition;
    private double lastCheckpoint;
    private final PlaybackClock listening = new PlaybackClock();

    @Override public void onCreate() {
        super.onCreate();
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
            @Override public void onRewind() { skip(BACK); }
            @Override public void onFastForward() { skip(FORWARD); }
            @Override public void onSkipToPrevious() { skip(BACK); }
            @Override public void onSkipToNext() { skip(FORWARD); }
            @Override public void onCustomAction(String action, android.os.Bundle extras) { skip(action); }
        }, clock);
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, RECEIVER_NOT_EXPORTED);
        else registerReceiver(noisy, filter);
    }

    @Override public IBinder onBind(Intent intent) { return binder; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            if (account == null) stopSelf(startId);
            else if (TOGGLE.equals(intent.getAction())) toggle();
            else skip(intent.getAction());
        }
        return START_NOT_STICKY;
    }

    void setListener(Runnable listener) { this.listener = listener; }

    void removeListener(Runnable listener) {
        if (this.listener == listener) this.listener = null;
    }

    boolean belongsTo(ListenerLibrary candidate) { return account != null && account.sameScope(candidate); }
    JSONObject session() { return session; }
    String error() { return error; }
    boolean wantsPlayback() { return playWhenReady; }
    boolean isPlaying() { return playing; }
    boolean isUsingDownload() { return local || (currentStream != null && currentStream.isUsingDownload()); }
    boolean isFinished() { return finished; }
    String item() { return item; }
    double speed() { return Math.round(speed * 100) / 100.0; }
    long sleepDeadline() { return sleepDeadline; }
    double sleepChapterEnd() { return sleepChapterEnd; }

    void setSkipIntervals(int back, int forward) {
        if (back < 5 || forward < 5 || back > 120 || forward > 120) return;
        if (back == skipBack && forward == skipForward) return;
        skipBack = back;
        skipForward = forward;
        if (session != null && error == null) publish();
    }

    private void skip(String action) {
        if (!BACK.equals(action) && !FORWARD.equals(action)) return;
        seek(Math.max(0, position() + (BACK.equals(action) ? -skipBack : skipForward)), playWhenReady);
    }

    void sleepUntil(double deadline) {
        clock.removeCallbacks(sleep);
        sleepDeadline = Double.isFinite(deadline) && deadline > 0 ? (long) deadline : 0;
        if (sleepDeadline > 0) {
            sleepChapterEnd = -1;
            clock.postDelayed(sleep, Math.max(0, sleepDeadline - System.currentTimeMillis()));
        }
        notifyListener();
    }

    void sleepAtChapter(double end) {
        sleepChapterEnd = Double.isFinite(end) && end > 0 ? end : -1;
        if (sleepChapterEnd > 0) {
            clock.removeCallbacks(sleep);
            sleepDeadline = 0;
        }
        notifyListener();
    }

    void setSpeed(double next) {
        if (!Double.isFinite(next) || next < 0.5 || next > 3.5) return;
        if (playing) listening.sample(SystemClock.elapsedRealtime(), position());
        speed = (float) next;
        if (playing) {
            applySpeed();
            listening.start(SystemClock.elapsedRealtime(), position(), speed);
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

    long positionChangedAt() { return account == null ? 0 : activityTime; }

    void open(ListenerLibrary selected, JSONObject supplied, boolean autoPlay, boolean connected) {
        String item = supplied.optString("libraryItemId", "");
        if (item.isEmpty() || item.length() > 128) return;
        clearPlayback();
        account = selected;
        this.item = item;
        title = supplied.optString("title", "Audiobook");
        readAlongJump = supplied.optBoolean("readAlong");
        activityTime = supplied.optLong("positionChangedAt", supplied.optLong("positionLastUpdate", 0));
        requestedPosition = supplied.optDouble("currentTime", 0);
        if (!Double.isFinite(requestedPosition) || requestedPosition < 0 || !validActivityTime(activityTime)
                || supplied.optString("sessionId", "").isEmpty()) {
            requestedPosition = 0;
            activityTime = 0;
            fail("Invalid audiobook session.");
            return;
        }
        online = connected;
        playWhenReady = autoPlay;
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
        // A slow progress upload must not delay opening a local recording.
        ForkJoinPool.commonPool().execute(() -> {
            try {
                PlaybackRecording source = PlaybackRecording.from(supplied);
                boolean downloaded = selected.canPlayDownload(source, supplied);
                if (!downloaded && !connected) throw new IOException("Download this audiobook to play offline.");
                // Legacy streams may supply a position without a timestamp. Only
                // unsent progress should override that fresh server position.
                boolean offlineSession = supplied.getString("sessionId").startsWith("offline-");
                String saved = offlineSession || supplied.has("positionChangedAt") || supplied.has("positionLastUpdate")
                        ? selected.localPosition(item) : selected.pendingPosition(item);
                JSONObject checkpoint = saved == null ? null : new JSONObject(saved);
                clock.post(() -> {
                    if (request != opening) return;
                    recording = source;
                    session = supplied;
                    local = downloaded;
                    if (checkpoint != null && source.accepts(checkpoint)
                            && PlaybackRecording.resumeSaved(readAlongJump, activityTime, checkpoint.optLong("changedAt"))) {
                        requestedPosition = checkpoint.optDouble("currentTime", requestedPosition);
                        activityTime = checkpoint.optLong("changedAt");
                    }
                    updateMetadata();
                    String coverPath = supplied.optString("coverUrl", "");
                    artworkRequest = artworkRequests.submit(() -> {
                        Bitmap cover = selected.artwork(item, coverPath, connected && !downloaded);
                        if (cover == null) return;
                        clock.post(() -> {
                            if (request != opening || error != null) return;
                            artwork = cover;
                            updateMetadata();
                            publish();
                        });
                    });
                    loadTrack(requestedPosition, false);
                    if (online) flush(selected);
                });
            } catch (Exception failure) {
                clock.post(() -> {
                    if (request != opening) return;
                    fail(failure.getMessage() == null ? "Audio could not play." : failure.getMessage());
                });
            }
        });
    }

    private static boolean validActivityTime(long timestamp) {
        return timestamp >= 0 && timestamp < (1L << 53); // Exact integer across the JavaScript bridge.
    }

    void mirrorPosition(double time, long changedAt) {
        if (session == null || error != null || !Double.isFinite(time) || time < 0
                || !validActivityTime(changedAt) || (changedAt > 0 && changedAt < activityTime)) return;
        // An explicit read-along jump can precede the first reading checkpoint.
        readAlongJump = changedAt == 0;
        if (changedAt > 0) activityTime = changedAt;
        loadTrack(time, false);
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
            listening.suspend();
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
            boolean reuse = ready && !finished && next == trackIndex;
            if (playing && ready) listening.sample(SystemClock.elapsedRealtime(), position());
            if (reuse) {
                // Keep the prepared decoder and its range cache for skips within one file.
                if (playing) player.pause();
                listening.suspend();
                clock.removeCallbacks(tick);
                ready = false;
                playing = false;
            } else releasePlayer();
            trackIndex = next;
            trackOffset = track.getDouble("startOffset");
            requestedPosition = position;
            lastCheckpoint = position;
            finished = false;
            loading = true;
            if (changed) recordPosition(position, false);
            long relative = Math.max(0, Math.round((position - trackOffset) * 1000));
            if (reuse) {
                seekPrepared(player, relative);
                publish();
                return;
            }

            MediaPlayer current = new MediaPlayer();
            player = current;
            current.setAudioAttributes(AUDIO);
            current.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            if (local) current.setDataSource(account.track(item, trackIndex).getAbsolutePath());
            else {
                currentStream = account.stream(recording, session, trackIndex);
                current.setDataSource(currentStream);
            }
            current.setOnPreparedListener(prepared -> {
                if (player != prepared) return;
                if (relative == 0) trackReady();
                else seekPrepared(prepared, relative);
            });
            current.setOnCompletionListener(completed -> {
                if (player != completed) return;
                // Completion can beat the final timer tick on a multi-file book.
                if (sleepChapterEnd >= 0 && position() >= sleepChapterEnd - 0.5) {
                    sleepChapterEnd = -1;
                    playing = false;
                    checkpoint(false);
                    pause();
                    if (trackIndex + 1 == tracks.length()) return;
                }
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
                if (player == failed) {
                    // MediaPlayer is in the error state. Only the last good checkpoint is safe to query.
                    requestedPosition = lastCheckpoint;
                    ready = false;
                    fail("Playback interrupted. Check your connection and try again.");
                }
                return true;
            });
            current.prepareAsync();
            publish();
        } catch (Exception failure) {
            fail(failure.getMessage() == null ? "Audio could not play." : failure.getMessage());
        }
    }

    private void seekPrepared(MediaPlayer prepared, long relative) {
        prepared.setOnSeekCompleteListener(seeked -> {
            if (player == seeked) trackReady();
        });
        prepared.seekTo(relative, MediaPlayer.SEEK_CLOSEST);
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
            pause();
            return;
        }
        focusGranted = true;
        player.start();
        applySpeed();
        playing = true;
        listening.start(SystemClock.elapsedRealtime(), position(), speed);
        scheduleTick();
    }

    private void scheduleTick() {
        long delay = sleepChapterEnd < 0 ? 1000 : Math.min(1000,
                Math.max(50, (long) ((sleepChapterEnd - position() - 0.5) * 1000 / speed)));
        clock.postDelayed(tick, delay);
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
            scheduleTick();
        }
    };

    private void checkpoint(boolean completed) {
        if (!ready || finished) return;
        listening.sample(SystemClock.elapsedRealtime(), position());
        double position = completed ? session.optDouble("duration", position()) : position();
        if (!completed && Math.abs(position - lastCheckpoint) < 0.1) return;
        recordPosition(position, completed);
    }

    private void recordPosition(double position, boolean completed) {
        // A prepared, paused player can round a mirrored offset to a nearby frame.
        // Only an explicit seek (during load), listening, or completion creates activity.
        if (!loading && !completed && !playing && listening.pending() == 0) return;
        ListenerLibrary selected = account;
        try {
            activityTime = selected.record(recording, position, completed, listening.pending(), activityTime);
            readAlongJump = false;
            listening.saved();
            lastCheckpoint = position;
            if (online) flush(selected);
        } catch (Exception failure) {
            // A later checkpoint can retry writing the position.
        }
    }

    void updateConnection(ListenerLibrary selected, boolean connected) {
        if (belongsTo(selected)) online = connected;
        if (connected) flush(selected);
    }

    private void flush(ListenerLibrary selected) {
        int request = opening;
        long before = activityTime;
        MediaPlayer paused = !playWhenReady && !readAlongJump && belongsTo(selected) ? player : null;
        String current = item;
        boolean reconcile = paused != null && selected.pendingPosition(current) != null;
        requests.execute(() -> {
            try {
                selected.flush();
                if (!reconcile) return;
                String saved = selected.localPosition(current);
                if (saved == null) return;
                JSONObject winner = new JSONObject(saved);
                long changedAt = winner.getLong("changedAt");
                if (changedAt <= before) return;
                clock.post(() -> {
                    if (request != opening || !belongsTo(selected) || paused != player || playWhenReady
                            || before != activityTime || !recording.accepts(winner)) return;
                    mirrorPosition(winner.optDouble("currentTime"), changedAt);
                });
            } catch (Exception ignored) {
                // Failed requests leave the mutation in the listener's journal.
            }
        });
    }

    private void releasePlayer() {
        listening.suspend();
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
        sleepDeadline = 0;
        sleepChapterEnd = -1;
        checkpoint(false);
        releasePlayer();
        listening.saved();
        releaseFocus();
        clock.removeCallbacks(leaveForeground);
        media.setActive(false);
        media.setMetadata(null);
        account = null;
        item = null;
        title = null;
        session = null;
        error = null;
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

    private Notification.Action action(String command, int icon, String label) {
        PendingIntent intent = PendingIntent.getService(this, 0, new Intent(this, PlaybackService.class)
                .setAction(command), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, icon),
                label, intent).build();
    }

    private String backLabel() { return "Back " + skipBack + " seconds"; }
    private String forwardLabel() { return "Forward " + skipForward + " seconds"; }

    private Notification notification() {
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.playback_notification_icon).setLargeIcon(artwork).setContentTitle(title)
                .setContentText(session == null ? "AudioStream" : session.optString("authorName"))
                .setContentIntent(openPlayer).setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true).setShowWhen(false)
                .setStyle(new Notification.MediaStyle().setMediaSession(media.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2))
                .addAction(action(BACK, R.drawable.skip_back, backLabel()))
                .addAction(action(TOGGLE, playWhenReady ? android.R.drawable.ic_media_pause
                        : android.R.drawable.ic_media_play, playWhenReady ? "Pause" : "Play"))
                .addAction(action(FORWARD, R.drawable.skip_forward, forwardLabel()))
                .build();
    }

    // Android exempts notifications linked to an active media session from POST_NOTIFICATIONS.
    @SuppressLint("NotificationPermission")
    private void publish() {
        int state = loading && playWhenReady ? PlaybackState.STATE_BUFFERING
                : playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_STOP;
        PlaybackState.Builder controls = new PlaybackState.Builder();
        if (session != null) {
            actions |= PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_FAST_FORWARD;
            controls.addCustomAction(BACK, backLabel(), R.drawable.skip_back);
            controls.addCustomAction(FORWARD, forwardLabel(), R.drawable.skip_forward);
        }
        media.setPlaybackState(controls.setActions(actions)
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
        stopPlayback();
        unregisterReceiver(noisy);
        media.release();
        clock.removeCallbacksAndMessages(null);
        artworkRequests.shutdownNow();
        requests.shutdown();
        super.onDestroy();
    }
}
