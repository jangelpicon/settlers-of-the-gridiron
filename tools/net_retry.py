#!/usr/bin/env python3
"""Retry wrapper for the pipeline's HTTP fetches (ESPN, FantasyPros, Sleeper).

Why: the Sat 2026-12-05 2 AM refresh died on two ConnectionResetErrors in a row — ESPN's transaction feed
stalled 32 minutes then reset, FantasyPros' ROS page stalled 17 minutes then reset — and the whole deploy
exited 11 on a network blip, leaving the live page a day stale. One bad socket must cost a retry, not the run.

fetch(req) = urlopen(req).read() with up to 4 attempts, backing off 5s / 20s / 60s, on anything transient:
connection reset / refused, DNS or TLS hiccups (URLError), read timeouts, truncated chunked bodies,
HTTP 5xx and 429. HTTP 4xx other than 429 raises straight away — that is the server's answer, not the network's
(sync_league turns 401/403/404 into named exits).
"""
import http.client, socket, sys, time, urllib.error, urllib.request

TRIES = 4
BACKOFF = (5, 20, 60)
TRANSIENT = (ConnectionError, TimeoutError, socket.timeout, http.client.IncompleteRead,
             http.client.RemoteDisconnected, http.client.BadStatusLine)

def fetch(req, timeout=45, tries=TRIES):
    """Return the response body (bytes). Retries transient failures; re-raises the last error when they run out."""
    err = None
    for i in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code != 429: raise
            err = e
        except (urllib.error.URLError, *TRANSIENT) as e:
            err = e
        if i == tries - 1: break
        wait = BACKOFF[min(i, len(BACKOFF) - 1)]
        url = req.full_url if isinstance(req, urllib.request.Request) else req
        print(f"net: {type(err).__name__}: {err} on {url.split('?')[0]} — retry {i + 2}/{tries} in {wait}s", file=sys.stderr, flush=True)
        time.sleep(wait)
    raise err
