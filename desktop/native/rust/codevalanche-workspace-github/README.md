# Native workspace GitHub domain

The native host supplies live workspace authority, approved executables and the caller's GitHub token. This crate does not discover credentials, invoke Node, or start an agent. Watch fixes remain composer `pendingFix` requests.

## Client-disconnect recovery

Cancellation is not evidence that a Git command made no changes. The lifecycle captures the original repository identity, reviewed status and destination OID before mutation, and records each mutation attempt before running it. Recovery uses a fresh uncancelled request and checks the actual checkout and refs.

New branches are reserved with an atomic zero-OID lease and an unpredictable creation reflog marker. Checkout has its own marker. Recovery only deletes a new ref whose ownership marker and expected OID still match. Changed repository identities, unrelated checkouts, advanced refs and unconfirmed commits are retained with an incomplete rollback receipt rather than overwritten.

Before a commit, compensation does not reset or rewrite the index. A cancelled create/attach checkout returns to the proven original branch while preserving its staged selection; existing divergent destination commits remain untouched.

After a proven owned commit, normal rejected-push compensation retains the original Node behavior: reviewed changes become unstaged. Recovery holds an exclusive Git `index.lock`, verifies the index still matches the owned commit, prepares the precommit tree in a private index through native `read-tree`, and checks the index's physical identity and content before publication. The branch ref is restored with an OID lease; `git reset --mixed` is never used.

**Explicit review ruling for external index interference:** retain externally changed staged data and working bytes, and report conflict/incomplete compensation through the existing rollback receipt and actionable error. The unsafe legacy interference behavior—discarding staging merely to report a complete rollback—is intentionally not conserved. This exception adds no general permission or request-schema changes. Normal unchanged-owned-index rejected-push behavior remains covered by its original golden assertion.

The cancellation, divergent attach, external-ref race, replaced-Git-directory and index-interference fixtures are in `tests/git/fn6-github-native.rs`. The opt-in real PR proof is separate and is not run by the test harness.
