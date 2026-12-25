# Digest wire contract

Native bulk frames use the lowercase digest of a payload. Download requests
render an existing 32-byte digest as lowercase hex or a 64-byte digest as
padded base64. This library supplies exactly those three operations.

The dependency-free integrity library also compiles the same source modules
directly so it remains usable by the standalone compiler. Checkpoint/resume
and the SHA-512 algorithm belong to that library. Its original vector,
streaming and checkpoint tests continue to exercise the shared implementation.
