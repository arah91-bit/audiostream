package app.audiostream.listener;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public final class PlaybackClockTest {
    @Test public void excludesLoadingBufferingAndSkippedTimeAcrossSpeedChanges() {
        PlaybackClock clock = new PlaybackClock();
        clock.start(1000, 40, 2);
        clock.sample(4000, 46);
        clock.sample(7000, 46);
        clock.sample(9000, 48);
        clock.suspend();
        clock.sample(10000, 200);
        clock.start(15000, 200, 0.5);
        clock.sample(19000, 202);
        assertEquals(8, clock.pending(), 0.001);
        clock.saved();
        clock.sample(20000, 205);
        assertEquals(1, clock.pending(), 0.001);
    }
}
