```console
$ git status
On branch feature/cart-discounts
Your branch is ahead of 'origin/feature/cart-discounts' by 2 commits.
  (use "git push" to publish your local commits)

Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
	modified:   src/cart/applyDiscount.js
	modified:   test/cart/applyDiscount.test.js

Untracked files:
  (use "git add <file>..." to include in what will be committed)
	src/cart/rounding.js

no changes added to commit (use "git add" and/or "git commit -a")

$ git log --oneline -5
a3f9c21 (HEAD -> feature/cart-discounts) Add percentage discount support to cart
7b2e4d8 Extract price formatting into utils/format.js
e19c0fa (origin/feature/cart-discounts) Add cart total calculation with tax
4d8a7b3 (origin/main, main) Merge pull request #42 from team/fix-login-redirect
c5f1e62 Fix redirect loop after session expiry

$ npm test

> shop-frontend@1.4.0 test
> jest

 PASS  test/utils/format.test.js
 PASS  test/auth/session.test.js
 PASS  test/cart/total.test.js
 FAIL  test/cart/applyDiscount.test.js
  ● applyDiscount › rounds percentage discounts to two decimal places

    expect(received).toBe(expected) // Object.is equality

    Expected: 26.99
    Received: 26.991

      18 |   it('rounds percentage discounts to two decimal places', () => {
      19 |     const cart = { subtotal: 29.99 };
    > 20 |     expect(applyDiscount(cart, { type: 'percent', value: 10 }).total).toBe(26.99);
         |                                                                        ^
      21 |   });
      22 |
      23 |   it('ignores expired discount codes', () => {

      at Object.toBe (test/cart/applyDiscount.test.js:20:72)

Test Suites: 1 failed, 3 passed, 4 total
Tests:       1 failed, 23 passed, 24 total
Snapshots:   0 total
Time:        2.184 s
Ran all test suites.

$
```
