package app.audiostream.listener;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public final class PairingTest {
    @Test public void typedAndSharedLinksSelectTheSameServer() {
        assertEquals("https://books.test/listener",
                Pairing.parse("https://BOOKS.test:443/listener/").toString());
        assertEquals(Pairing.parse("https://books.test/listener"),
                Pairing.parse("audiostream://pair?url=https%3A%2F%2Fbooks.test%2Flistener"));
    }

    @Test public void credentialsAndAmbiguousServerLinksAreRejected() {
        for (String url : new String[] {"https://user:password@host.test", "https://host.test?q=a",
                "https://host.test/#section", "ftp://host.test", "https://host.test/a/../b",
                "audiostream://pair?url=https%3A%2F%2Fbooks.test&url=https%3A%2F%2Fother.test"}) {
            assertThrows(url, IllegalArgumentException.class, () -> Pairing.parse(url));
        }
    }

    @Test public void onlyApiPathsCanUseThePairedAuthority() {
        Pairing server = Pairing.parse("https://books.test/listener");
        assertEquals("https://books.test/listener/api/auth/me", server.endpoint("/api/auth/me").toString());
        assertThrows(IllegalArgumentException.class, () -> server.endpoint("https://other.test/api/auth/me"));
        assertThrows(IllegalArgumentException.class, () -> server.endpoint("/api/../../elsewhere"));
    }

    @Test public void downloadsAndProgressHaveDistinctScopesForServersAndListeners() {
        Pairing server = Pairing.parse("https://books.test");
        String scope = server.scope("alice");
        org.junit.Assert.assertNotEquals(scope, server.scope("bob"));
        org.junit.Assert.assertNotEquals(scope, Pairing.parse("https://books.test/two").scope("alice"));
        org.junit.Assert.assertNotEquals(scope, Pairing.parse("https://books.test:444").scope("alice"));
    }
}
