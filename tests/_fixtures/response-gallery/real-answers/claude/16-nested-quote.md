**PR #482: Add retry logic to `fetchUserProfile`**

---

**💬 Comment by @dana-reviewer** · *src/api/users.ts, line 37*

> **@sam-author** wrote:
>
> > **@dana-reviewer** wrote (original comment):
> >
> > This retry loop never backs off, so a flaky upstream will get hammered. It also swallows the final error:
> >
> > ```ts
> > async function fetchUserProfile(id: string): Promise<User | null> {
> >   for (let attempt = 0; attempt < 3; attempt++) {
> >     try {
> >       return await api.get(`/users/${id}`);
> >     } catch (err) {
> >       // retry immediately
> >     }
> >   }
> >   return null; // caller can't tell "not found" from "network down"
> > }
> > ```
> >
> > Could we add exponential backoff and rethrow on the last attempt?
>
> Good catch, thanks! I pushed `a3f9c1e` with these changes:
>
> - Added exponential backoff with jitter: `200ms × 2^attempt + random(0–100ms)`
> - The final failure now rethrows the original error instead of returning `null`
> - Only retries on `5xx` and network errors. `4xx` responses fail fast.
> - Pulled `MAX_RETRIES` into `config/http.ts` so it's tunable per environment
>
> One open question: should a `429` count as retryable? I left it out for now.

Looks much better! 🎉 On the `429` question: yes, please retry it, but honor the `Retry-After` header when it's present instead of using the computed backoff. Once that's in, I'm happy to approve. ✅

---

**Reactions:** 👍 3 · 🚀 2 · 👀 1 · ❤️ 1

---

**💬 Reply by @sam-author**

> Looks much better! 🎉 On the `429` question: yes, please retry it, but honor the `Retry-After` header…

Done in `b71e0d4`, with a test for both the header-present and header-missing cases. 🙌

**Reactions:** 🎉 2 · ✅ 1
