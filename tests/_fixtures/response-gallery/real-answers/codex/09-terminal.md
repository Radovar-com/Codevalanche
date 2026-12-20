```console
dev@laptop:~/projects/taskboard$ git status
On branch main
Your branch is up to date with 'origin/main'.

Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
	modified:   src/tasks.js

no changes added to commit (use "git add" and/or "git commit -a")

dev@laptop:~/projects/taskboard$ git log --oneline -5
a91c4ef Fix task sorting by due date
7b2d890 Add task filtering tests
c38f1ab Implement completed task filter
5e904d2 Update README setup instructions
12ab678 Initialize taskboard project

dev@laptop:~/projects/taskboard$ npm test

> taskboard@1.0.0 test
> vitest run

 RUN  v2.1.9 /home/dev/projects/taskboard

 ✓ tests/filters.test.js (3 tests) 5ms
 ❯ tests/tasks.test.js (3 tests | 1 failed) 9ms
   ✓ creates a task with a unique ID
   ✓ marks a task as completed
   × sorts tasks by due date ascending 6ms
     → expected [ 'Review PR', 'Write docs' ] to deeply equal [ 'Write docs', 'Review PR' ]

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  tests/tasks.test.js > sorts tasks by due date ascending
AssertionError: expected [ 'Review PR', 'Write docs' ] to deeply equal [ 'Write docs', 'Review PR' ]

- Expected
+ Received

  Array [
-   "Write docs",
    "Review PR",
+   "Write docs",
  ]

 ❯ tests/tasks.test.js:34:47
     32|     ];
     33|     const sorted = sortByDueDate(tasks);
     34|     expect(sorted.map(task => task.title)).toEqual([
       |                                               ^
     35|       'Write docs',
     36|       'Review PR',

 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 5 passed (6)
   Start at  14:32:08
   Duration  412ms (transform 41ms, setup 0ms, collect 52ms, tests 14ms, environment 0ms, prepare 128ms)

dev@laptop:~/projects/taskboard$
```