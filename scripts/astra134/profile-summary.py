"""Summarize diagnostic CPU samples without treating them as OS CPU or latency."""
from collections import Counter
import json
from pathlib import Path
import sys

root = Path(sys.argv[1] if len(sys.argv) > 1 else 'audit/ASTRA-134')
repo = Path(__file__).resolve().parents[2].as_posix()
comparison = {}
for phase in ['profile-before', 'profile-after']:
    comparison[phase] = {}
    for kind, file in [('browser', 'restore-0/browser.cpuprofile'), ('node', 'restore-0-node-profile/node.cpuprofile')]:
        profile = json.loads((root / phase / file).read_text())
        nodes = {node['id']: node['callFrame'] for node in profile['nodes']}
        counts = Counter()
        for node_id, delta in zip(profile['samples'], profile['timeDeltas']):
            frame = nodes[node_id]
            url = frame['url'].replace('file://' + repo + '/', 'repo:///').replace(repo + '/', 'repo:///')
            counts[(frame['functionName'], url, frame['lineNumber'])] += delta / 1000
        rows = [{'function': key[0], 'url': key[1], 'line': key[2] + 1, 'selfMs': round(value, 3)} for key, value in counts.most_common()]
        result = {'elapsedMs': (profile['endTime'] - profile['startTime']) / 1000,
                  'sampledMs': sum(profile['timeDeltas']) / 1000, 'topSelfTime': rows,
                  'limitation': 'Diagnostic samples only. Node starts at application entrypoint after inspector pause; not total process startup CPU. Browser includes observer overhead. Performance medians use unprofiled campaigns.'}
        (root / phase / f'{kind}-profile-summary.json').write_text(json.dumps(result, indent=2) + '\n')
        comparison[phase][kind] = {'elapsedMs': result['elapsedMs'], 'idleMs': round(counts.get(('(idle)', '', -1), 0), 3), 'top': rows[:8]}
(root / 'profile-comparison.json').write_text(json.dumps(comparison, indent=2) + '\n')
print(json.dumps(comparison, indent=2))
