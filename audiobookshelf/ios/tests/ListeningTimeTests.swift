@main
enum ListeningTimeTests {
    static func main() {
        checkBuffering()
        checkPauseAndInterruption()
        checkSeekAndTrackTransition()
        checkSpeedChange()
    }

    private static func checkBuffering() {
        var now = 0.0
        var listening = ListeningTime(clock: { now })
        listening.setAudible(false)
        now = 60
        listening.setAudible(true)
        now = 65
        listening.setAudible(false)
        precondition(listening.takeSeconds() == 5, "A minute of buffering added to playback time")
    }

    private static func checkPauseAndInterruption() {
        var now = 0.0
        var listening = ListeningTime(clock: { now })
        listening.setAudible(true)
        now = 2
        listening.setAudible(false) // Paused by the listener.
        now = 10
        listening.setAudible(true)
        now = 13
        listening.setAudible(false) // Audio session interrupted.
        now = 73
        precondition(listening.takeSeconds() == 5)
        listening.setAudible(true)
        now = 75
        precondition(listening.takeSeconds() == 2)
        precondition(listening.takeSeconds() == 0, "An earlier checkpoint was counted again")
    }

    private static func checkSeekAndTrackTransition() {
        var now = 0.0
        var listening = ListeningTime(clock: { now })
        listening.setAudible(true)
        now = 2
        listening.setAudible(false) // A seek changes the media position immediately.
        now = 12
        listening.setAudible(true)
        now = 15
        listening.setAudible(false) // The next track is loading.
        now = 35
        listening.setAudible(true)
        now = 39
        precondition(listening.takeSeconds() == 9)
    }

    private static func checkSpeedChange() {
        var now = 0.0
        var listening = ListeningTime(clock: { now })
        listening.setAudible(true)
        now = 3
        listening.setAudible(true) // Playback continues at a different rate.
        now = 5
        precondition(listening.takeSeconds() == 5)
        now = 7
        precondition(listening.takeSeconds() == 2)
    }
}
