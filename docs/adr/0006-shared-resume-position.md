# Share one resume position across AudioStream and Audiobookshelf

AudioStream uses one [ResumePosition](../../GLOSSARY.md#resumeposition) per listener and book for Listen, Read, and Speed Read. The latest activity timestamp wins, including deliberate rewinds and listening directly in Audiobookshelf. A change in the reader projects to the corresponding Audiobookshelf audio position, so the listener can resume there directly.

When the formats differ, use the closest position supported by the local alignment. If there is no usable match, open at the destination's last known place or its normal starting point. Preserve the source position until the listener moves or continues in the destination. Mode switches and mirrored updates preserve the source activity timestamp, so a delayed match or a mirrored write cannot become newer activity.

Keep ebook locations in AudioStream. Audiobookshelf shares an update timestamp between ebook and audio progress, so use its audio progress for the listening projection. Bind each projection to the asset revision that was matched and check the source position before applying it.
