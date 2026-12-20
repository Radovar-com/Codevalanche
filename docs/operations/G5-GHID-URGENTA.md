# Reporting release problems

If an update fails, retain the previous working installation. Record the
version, operating system and a minimal reproduction with synthetic files.
Remove personal paths, account information and credentials before sharing
logs. Report suspected compromise privately using the
[security contact](../../SECURITY.md).

For maintainers, pause distribution of any unverified build. Compare the
downloaded artifact with the reviewed build receipt, check the feed signature
and test recovery on an isolated machine. Resume distribution after review.
See [build verification](../LOCAL-RELEASE-PUBLISH.md).
