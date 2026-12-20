A practical email-validation regex is `^[\w.+\*\-]+@[\w\-]+(?:\.[A-Za-z\d\-]+)*\.[A-Za-z]{2,}$`.

```regex
^[\w.+\*\-]+@[\w\-]+(?:\.[A-Za-z\d\-]+)*\.[A-Za-z]{2,}$
```

It accepts addresses such as `alex_7@example.com`, `alex+news@example.co.uk`, and `alex*shop@example.com`.

In regex notation, \\d matches a digit, \\w matches a word character, and \\. matches a literal dot. The escape \\* matches a literal asterisk. An underscore needs no escape: use `_`; \\_ is unnecessary and is invalid in some regex modes.

| Token | Meaning |
|---|---|
| `^` | Start of the input |
| `[\w.+\*\-]+` | One or more word characters, dots, plus signs, asterisks, or hyphens before `@` |
| `\w` | A word character; commonly letters, digits, and underscore, with Unicode behavior depending on the engine |
| `.` inside `[...]` | A literal dot |
| `+` inside `[...]` | A literal plus sign |
| `\*` | A literal asterisk; escaping is optional inside this character class |
| `\-` | A literal hyphen |
| `+` after `[...]` | One or more repetitions |
| `@` | A literal at sign |
| `[\w\-]+` | One or more word characters or hyphens in the first domain label |
| `(?:...)` | A noncapturing group |
| `\.` | A literal dot outside a character class |
| `[A-Za-z\d\-]+` | One or more ASCII letters, digits, or hyphens |
| `\d` | A digit; exact Unicode behavior depends on the engine |
| `*` after the group | Zero or more repetitions, allowing additional domain labels |
| `[A-Za-z]{2,}` | A final domain label containing at least two ASCII letters |
| `$` | End anchor; some engines also allow a position before a final newline |

**This is a basic format check.** It allows some invalid addresses, including consecutive dots before `@` and underscores in domain names, and rejects some valid formats. Use a full-match API where available; verifying mailbox ownership requires sending a confirmation email.