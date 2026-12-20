"""GET-only public documentation/metadata collection; never signs in or registers clients."""
import concurrent.futures
import datetime
import hashlib
import html
import json
import pathlib
import re
import urllib.error
import urllib.request
from urllib.parse import urlsplit

ROOT = pathlib.Path(__file__).resolve().parents[2]
DEST = ROOT / 'audit/astra-65/evidence/public-services.json'
SOURCES = ROOT / 'audit/astra-65/evidence/sources.json'
LIMIT = 8 * 1024 * 1024


def is_public_source_url(url):
    parsed = urlsplit(url)
    return parsed.scheme == "https" and bool(parsed.hostname) and parsed.username is None and parsed.password is None


def collect(source):
    result = dict(source, observedAt=datetime.datetime.now(datetime.timezone.utc).isoformat())
    request = urllib.request.Request(source['url'], headers={
        'User-Agent': 'ASTRA-65-public-evidence/1.0', 'Accept': 'application/json,text/html,text/plain'})
    try:
        try:
            response = urllib.request.urlopen(request, timeout=45)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            raw = response.read(LIMIT + 1)
            result.update(status=response.status, finalUrl=response.url,
                          complete=len(raw) <= LIMIT, sha256=hashlib.sha256(raw).hexdigest())
            challenge = response.headers.get('www-authenticate')
            if challenge:
                result['wwwAuthenticate'] = challenge
            body = raw[:LIMIT].decode('utf-8', 'replace')
            if source['kind'] == 'metadata' and response.status == 200:
                try:
                    result['metadata'] = json.loads(body)
                except ValueError:
                    result['invalidJson'] = True
            elif source['kind'] == 'documentation' and response.status == 200:
                body = re.sub(r'<(script|style|nav|header|footer)\b[^>]*>.*?</\1>', '', body, flags=re.S)
                body = re.sub(r'\s+', ' ', html.unescape(re.sub('<[^>]+>', ' ', body)))
                matches = list(re.finditer(source.get('pattern', r'(?i)oauth|token|login|read.only|mcp|CLI'), body))
                result['excerpts'] = list(dict.fromkeys(body[max(0, m.start()-90):m.end()+270] for m in matches))[:24]
            # No cookies, response headers, auth responses, or user credentials are persisted.
    except Exception as error:
        result['error'] = type(error).__name__
    return result


def main():
    sources = json.loads(SOURCES.read_text())
    assert len({s['id'] for s in sources}) == len(sources)
    assert all(is_public_source_url(s['url']) for s in sources)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(collect, sources))
    DEST.write_text(json.dumps({'method': 'GET', 'authenticated': False, 'sources': results}, ensure_ascii=False, indent=2)+'\n')
    for result in results:
        print(result['id'], result.get('status', result.get('error')))


if __name__ == '__main__':
    main()
