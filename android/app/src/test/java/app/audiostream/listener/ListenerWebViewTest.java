package app.audiostream.listener;

import org.junit.Test;

import static org.junit.Assert.assertTrue;

public class ListenerWebViewTest {
    @Test public void forwardsListenerReportsAndRecordingRequests() {
        assertTrue(ListenerWebView.isListenerApi("/api/reports"));
        assertTrue(ListenerWebView.isListenerApi("/api/recording-requests"));
    }
}
