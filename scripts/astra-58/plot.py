"""Rebuild the report figure from the committed, inspectable measurements."""
import json
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

root = Path(__file__).resolve().parents[2]
fig, axes = plt.subplots(2, 2, figsize=(11, 7), constrained_layout=True)
fields = [("heapBytes", "Chromium · heap după GC"), ("nodeHeapBytes", "Node · heap după GC"),
          ("nodeRssBytes", "Node · RSS"), ("nativeRssBytes", "Procese native · RSS")]
for label, filename, color in [("Înainte", "ASTRA-58-before.json", "#c14d36"), ("După", "ASTRA-58-after.json", "#167b86")]:
    data = json.loads((root / "audit" / filename).read_text())
    for axis, (field, title) in zip(axes.flat, fields):
        axis.plot([sample["logicalElapsedMs"] / 3600000 for sample in data["samples"]],
                  [sample[field] / 1048576 for sample in data["samples"]], marker="o", markersize=3, label=label, color=color)
        axis.set(title=title, xlabel="Ore simulate în renderer", ylabel="MiB")
        axis.grid(alpha=.2)
        axis.legend(frameon=False)
fig.suptitle("ASTRA-58 · 200 mesaje lungi și cicluri de panouri\nSnapshot inițial înainte de referința RSS; timpul serverului rămâne real", fontsize=12)
fig.savefig(root / "audit" / "ASTRA-58-memory.svg")
fig.savefig(root / "audit" / "ASTRA-58-memory.png", dpi=150)

svg = root / "audit" / "ASTRA-58-memory.svg"
svg.write_text("\n".join(line.rstrip() for line in svg.read_text().splitlines()) + "\n")
