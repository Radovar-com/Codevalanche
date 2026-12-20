# VS Code Keyboard Shortcuts

VS Code is built around the keyboard. A few shortcuts cover most daily work. On macOS, replace <kbd>Ctrl</kbd> with <kbd>Cmd</kbd> unless noted.

## Essentials

| Action | Shortcut |
|---|---|
| Quick Open (go to file) | <kbd>Ctrl</kbd>+<kbd>P</kbd> |
| Command Palette | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> |
| Toggle sidebar | <kbd>Ctrl</kbd>+<kbd>B</kbd> |
| Toggle integrated terminal | <kbd>Ctrl</kbd>+<kbd>`</kbd> |
| Find / Replace in file | <kbd>Ctrl</kbd>+<kbd>F</kbd> / <kbd>Ctrl</kbd>+<kbd>H</kbd> |
| Search across files | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> |
| Comment line | <kbd>Ctrl</kbd>+<kbd>/</kbd> |
| Save | <kbd>Ctrl</kbd>+<kbd>S</kbd> |

## Editing

- **Move line up/down:** <kbd>Alt</kbd>+<kbd>↑</kbd> / <kbd>Alt</kbd>+<kbd>↓</kbd>
- **Copy line up/down:** <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>↑</kbd> / <kbd>↓</kbd>
- **Delete line:** <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd>
- **Select next occurrence:** <kbd>Ctrl</kbd>+<kbd>D</kbd>
- **Go to line:** <kbd>Ctrl</kbd>+<kbd>G</kbd>

## A Note on Formatting Notation

Docs often mix in scientific notation, and the same HTML tags work in Markdown:

- Subscripts for chemical formulas: H<sub>2</sub>O, CO<sub>2</sub>, C<sub>6</sub>H<sub>12</sub>O<sub>6</sub>, H<sub>2</sub>SO<sub>4</sub>
- Superscripts for exponents: x<sup>2</sup> + y<sup>2</sup> = r<sup>2</sup>, 2<sup>10</sup> = 1024, e<sup>iπ</sup> + 1 = 0
- Both together: SO<sub>4</sub><sup>2−</sup>, NH<sub>4</sub><sup>+</sup>

Fun fact: VS Code's Quick Open uses fuzzy matching, and the number of possible key combos grows roughly as n<sup>k</sup> for k-key chords over n keys.

<details><summary>Advanced</summary>

### Multi-cursor & Selection

- **Add cursor above/below:** <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>↑</kbd> / <kbd>↓</kbd>
- **Add cursor anywhere:** <kbd>Alt</kbd>+Click
- **Select all occurrences:** <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd>
- **Column (box) selection:** <kbd>Shift</kbd>+<kbd>Alt</kbd>+drag
- **Expand / shrink selection:** <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>→</kbd> / <kbd>←</kbd>

### Navigation

- **Go to symbol in file:** <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> (type `:` after it to group by kind)
- **Go to symbol in workspace:** <kbd>Ctrl</kbd>+<kbd>T</kbd>
- **Go to definition / peek:** <kbd>F12</kbd> / <kbd>Alt</kbd>+<kbd>F12</kbd>
- **Find all references:** <kbd>Shift</kbd>+<kbd>F12</kbd>
- **Navigate back / forward:** <kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>Alt</kbd>+<kbd>→</kbd>
- **Rename symbol:** <kbd>F2</kbd>

### Chords

Some shortcuts are two-step sequences: press the first combo, release, then press the second.

- **Open Keyboard Shortcuts editor:** <kbd>Ctrl</kbd>+<kbd>K</kbd> <kbd>Ctrl</kbd>+<kbd>S</kbd>
- **Fold / unfold all:** <kbd>Ctrl</kbd>+<kbd>K</kbd> <kbd>Ctrl</kbd>+<kbd>0</kbd> / <kbd>Ctrl</kbd>+<kbd>K</kbd> <kbd>Ctrl</kbd>+<kbd>J</kbd>
- **Change language mode:** <kbd>Ctrl</kbd>+<kbd>K</kbd> <kbd>M</kbd>

### Custom Keybindings

Edit `keybindings.json` (Command Palette → *Preferences: Open Keyboard Shortcuts (JSON)*):

```json
[
  {
    "key": "ctrl+alt+t",
    "command": "workbench.action.terminal.new",
    "when": "editorTextFocus"
  },
  {
    "key": "ctrl+shift+k",
    "command": "-editor.action.deleteLines"
  }
]
```

- A leading `-` on `command` **removes** a default binding.
- `when` clauses scope bindings to contexts such as `editorTextFocus`, `terminalFocus`, or `resourceExtname == .py`.
- Run *Developer: Toggle Keyboard Shortcuts Troubleshooting* to log which binding fires on each keypress, which helps with conflicts.

</details>
