```diff
--- a/userService.js
+++ b/userService.js
@@ -1,4 +1,4 @@
-export async function getUser(id) {
+export async function fetchUser(id) {
   const response = await fetch(`/api/users/${id}`);
   return response.json();
 }
--- a/userProfile.js
+++ b/userProfile.js
@@ -1,6 +1,6 @@
-import { getUser } from './userService.js';
+import { fetchUser } from './userService.js';
 
 export async function renderUserProfile(id) {
-  const user = await getUser(id);
+  const user = await fetchUser(id);
   return user.name;
 }
```

- Renames the exported function from `getUser` to `fetchUser`.
- Updates the import and call in `userProfile.js`.
- Preserves existing behavior.