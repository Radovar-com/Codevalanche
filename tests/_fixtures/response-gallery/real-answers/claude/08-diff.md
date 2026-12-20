Here's an illustrative diff (the files and code are hypothetical, since none were specified):

```diff
--- a/src/api/users.js
+++ b/src/api/users.js
@@ -1,12 +1,12 @@
 import { httpClient } from './httpClient';
 
 /**
  * Retrieve a single user by ID.
  * @param {string} id
  * @returns {Promise<User>}
  */
-export async function getUser(id) {
+export async function fetchUser(id) {
   const response = await httpClient.get(`/users/${id}`);
   return response.data;
 }
 
 export async function listUsers() {
--- a/src/components/UserProfile.jsx
+++ b/src/components/UserProfile.jsx
@@ -1,5 +1,5 @@
 import { useEffect, useState } from 'react';
-import { getUser } from '../api/users';
+import { fetchUser } from '../api/users';
 
 export function UserProfile({ userId }) {
   const [user, setUser] = useState(null);
@@ -7,7 +7,7 @@ export function UserProfile({ userId }) {
 
   useEffect(() => {
     let cancelled = false;
-    getUser(userId).then((data) => {
+    fetchUser(userId).then((data) => {
       if (!cancelled) setUser(data);
     });
     return () => {
```

**Summary**

- **Renamed the export:** `getUser` is now `fetchUser` in `src/api/users.js`. The name now says the function performs an async network request rather than a simple lookup. The signature and behavior are unchanged.
- **Updated the call site:** `src/components/UserProfile.jsx` now imports and calls `fetchUser`, so the component works the same way with the new name.
- **No functional change:** this is a pure rename. Any other modules that import `getUser` must be updated too, or you can keep a temporary alias (`export const getUser = fetchUser;`) to avoid breaking them.
