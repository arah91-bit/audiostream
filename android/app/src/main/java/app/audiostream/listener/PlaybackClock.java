package app.audiostream.listener;

/** Time spent listening, independent of playback speed, buffering or seeks. */
final class PlaybackClock {
    private long since;
    private double from;
    private double speed;
    private double seconds;

    void start(long now, double position, double rate) {
        since = now;
        from = position;
        speed = rate;
    }

    void sample(long now, double position) {
        if (speed > 0) {
            double elapsed = (now - since) / 1000.0;
            seconds += Math.max(0, Math.min(elapsed, (position - from) / speed));
            start(now, position, speed);
        }
    }

    void suspend() { speed = 0; }
    double pending() { return seconds; }
    void saved() { seconds = 0; }
}
