This script plots monthly sales using sample data.

```python
import matplotlib.pyplot as plt
from matplotlib.ticker import StrMethodFormatter

months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun"]
sales = [12000, 15000, 11000, 17000, 16500, 19000]

fig, ax = plt.subplots(figsize=(8, 4))
ax.plot(months, sales, marker="o", linewidth=2, color="steelblue")

ax.set(
    title="Monthly Sales",
    xlabel="Month",
    ylabel="Sales (USD)",
    ylim=(0, 22000),
)
ax.yaxis.set_major_formatter(StrMethodFormatter("${x:,.0f}"))
ax.grid(axis="y", alpha=0.3)

for month, amount in zip(months, sales):
    ax.annotate(
        f"${amount:,.0f}",
        (month, amount),
        textcoords="offset points",
        xytext=(0, 8),
        ha="center",
    )

fig.tight_layout()
plt.show()
```

The sample data:

| Month | Sales (USD) |
|---|---:|
| Jan | $12,000 |
| Feb | $15,000 |
| Mar | $11,000 |
| Apr | $17,000 |
| May | $16,500 |
| Jun | $19,000 |

The chart shows sales increasing overall, with dips in March and May. March has the lowest sales at **$11,000**, while June peaks at **$19,000**. Sales grow **58.3%** from January to June. Each point is labeled with its value.

Save the script as `sales_plot.py`, then run:

```sh
python -m pip install matplotlib
python sales_plot.py
```