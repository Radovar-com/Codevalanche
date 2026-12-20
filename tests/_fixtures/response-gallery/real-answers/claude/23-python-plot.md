# Sales Data Plotting with Matplotlib

## The Script: `plot_sales.py`

```python
"""Plot monthly sales by region and the combined monthly total."""

import matplotlib.pyplot as plt

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
          "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

SALES = {
    "North": [12400, 11800, 13900, 14600, 15800, 17200,
              16900, 17500, 16100, 15400, 18300, 21700],
    "South": [9800, 10200, 11100, 11900, 12600, 13800,
              14900, 15200, 14100, 13300, 15600, 19400],
}


def main():
    totals = [sum(values) for values in zip(*SALES.values())]
    peak_idx = totals.index(max(totals))

    fig, (ax_lines, ax_bars) = plt.subplots(
        2, 1, figsize=(10, 8), sharex=True, constrained_layout=True
    )

    # Top panel: one line per region
    for region, values in SALES.items():
        ax_lines.plot(MONTHS, values, marker="o", linewidth=2, label=region)
    ax_lines.set_title("Monthly Sales by Region (2025)")
    ax_lines.set_ylabel("Sales ($)")
    ax_lines.grid(True, linestyle="--", alpha=0.5)
    ax_lines.legend()

    # Bottom panel: combined total, with the peak month highlighted
    colors = ["tab:gray"] * len(MONTHS)
    colors[peak_idx] = "tab:red"
    bars = ax_bars.bar(MONTHS, totals, color=colors)
    ax_bars.bar_label(bars, labels=[f"{t / 1000:.1f}k" for t in totals],
                      padding=3, fontsize=8)
    ax_bars.set_title(f"Combined Monthly Total (annual: ${sum(totals):,})")
    ax_bars.set_ylabel("Sales ($)")
    ax_bars.set_xlabel("Month")
    ax_bars.grid(True, axis="y", linestyle="--", alpha=0.5)

    for ax in (ax_lines, ax_bars):
        ax.yaxis.set_major_formatter(lambda y, _: f"${y:,.0f}")

    fig.savefig("sales.png", dpi=150)
    print(f"Saved sales.png - peak month: {MONTHS[peak_idx]} "
          f"(${totals[peak_idx]:,})")
    plt.show()


if __name__ == "__main__":
    main()
```

## Sample of the Data

| Month | North ($) | South ($) | Total ($) |
|-------|----------:|----------:|----------:|
| Jan   | 12,400    | 9,800     | 22,200    |
| Feb   | 11,800    | 10,200    | 22,000    |
| Mar   | 13,900    | 11,100    | 25,000    |
| Jun   | 17,200    | 13,800    | 31,000    |
| Aug   | 17,500    | 15,200    | 32,700    |
| Oct   | 15,400    | 13,300    | 28,700    |
| Nov   | 18,300    | 15,600    | 33,900    |
| Dec   | 21,700    | 19,400    | 41,100    |

**Full year:** North $191,600 · South $161,900 · Combined **$353,500**

## Running It

```powershell
python -m pip install matplotlib
python plot_sales.py
```

The script prints:

```
Saved sales.png - peak month: Dec ($41,100)
```

Then it opens an interactive window and writes `sales.png` to the current directory.

## Explaining the Output

The figure has two vertically stacked panels that share the month axis.

**Top panel: Monthly Sales by Region**
- There are two lines with markers, one for **North** and one for **South**.
- North stays above South every month. The gap is widest early in the year, about $2,600 in January, and narrows by July to about $2,000.
- Both regions follow the same seasonal shape:
  - steady growth from spring into summer,
  - a dip in **September–October**,
  - a strong rise in **November–December**, which looks like holiday demand.
- February is North's only early-year decline, from $12.4k to $11.8k. South grows that month.

**Bottom panel: Combined Monthly Total**
- Gray bars show the sum of both regions for each month. Each bar is labeled with its value in thousands, such as `41.1k`.
- **December is highlighted in red** as the peak month at $41,100. That is nearly double January's $22,200.
- The panel title shows the annual total of **$353,500**.
- February is the weakest month at $22,000.

**Formatting details**
- Y-axis ticks use currency format, such as `$20,000`.
- Dashed gridlines make the values easier to read.
- `constrained_layout=True` keeps titles and labels from overlapping.
- `dpi=150` makes the saved PNG sharp enough for slides or reports.

**To use your own data:** replace the `SALES` dictionary. Add more regions as extra keys and they will automatically get their own line and be included in the totals. If your data is in a CSV, you can load it with `csv.DictReader` or `pandas.read_csv` and build the same dictionary.
