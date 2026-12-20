# Email Validation Regex Explained

## The Pattern

Inline: `^[\w.+-]+@[A-Za-z\d-]+(\.[A-Za-z\d-]+)*\.[A-Za-z]{2,}$`

As a code block:

```regex
^[\w.+-]+@[A-Za-z\d-]+(\.[A-Za-z\d-]+)*\.[A-Za-z]{2,}$
```

## How It Works

The pattern has three parts:

1. **Local part** (before the `@`). This is one or more word characters, dots, plus signs, or hyphens. The shorthand \\w matches letters, digits, and the underscore (\_).
2. **The `@` symbol**, matched literally.
3. **Domain**. This is one or more labels made of letters, digits (\\d), or hyphens, separated by escaped dots (\\.). It ends with a top-level domain of at least two letters.

### A note on escaping

- **\\.** matches a literal dot. An unescaped `.` matches *any* character.
- **\\d** is shorthand for any digit, equivalent to `[0-9]`.
- **\\w** is shorthand for `[A-Za-z0-9_]`.
- **\\\*** would match a literal asterisk. A bare `*` is a quantifier meaning "zero or more."
- **\\\_** is a literal underscore. Underscores don't need escaping in regex, but they often need escaping in Markdown, where \_text\_ means italics.
- Inside a character class like `[\w.+-]`, the `.` and `+` are already literal. The `-` is literal because it comes last.

## Token-by-Token Breakdown

| Token | Meaning |
|---|---|
| `^` | Anchor: start of string |
| `[\w.+-]` | Character class: a word character (\\w), dot, plus, or hyphen |
| `+` | Quantifier: one or more of the preceding token |
| `@` | Literal at-sign |
| `[A-Za-z\d-]` | Character class: a letter, digit (\\d), or hyphen |
| `+` | One or more of the preceding class |
| `(` | Start of capturing group |
| `\.` | Escaped literal dot (\\.) |
| `[A-Za-z\d-]+` | One or more letters, digits, or hyphens (a domain label) |
| `)` | End of group |
| `*` | Quantifier: zero or more repetitions of the group (a literal asterisk would be \\\*) |
| `\.` | Escaped literal dot before the TLD |
| `[A-Za-z]` | Character class: a letter |
| `{2,}` | Quantifier: two or more of the preceding class |
| `$` | Anchor: end of string |

## Examples

| Input | Match? | Reason |
|---|---|---|
| `john.doe@example.com` | ✅ | Valid local part and domain |
| `user_name+tag@mail.co.uk` | ✅ | \_ and + are allowed, and there are multiple domain labels |
| `a@b.c` | ❌ | TLD has only one letter |
| `no-at-sign.com` | ❌ | Missing `@` |
| `bad@domain..com` | ❌ | Empty label between the dots |
| `star*@x.com` | ❌ | A literal \* is not in the local-part class |

## Caveats

This regex is a practical approximation, not full RFC 5322 compliance. It rejects some valid but rare addresses, such as quoted local parts (`"john doe"@example.com`) and IP-literal domains. It also accepts some technically invalid ones, such as labels that start or end with a hyphen. For real validation, combine a reasonable regex with a confirmation email.
