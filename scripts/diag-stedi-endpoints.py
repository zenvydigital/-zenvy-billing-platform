#!/usr/bin/env python3
"""Diagnose the Stedi endpoints the app uses (submit / poll / eligibility).

Uses the custom.stedi connector credential via the authd surrogate, so the
key never appears here. Tests whether each endpoint RESPONDS at all (even
with an error) or HANGS. Timeout 30s per call.
"""
import json
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

PROVIDER = "custom.stedi"
HEALTHCARE_BASE = "https://healthcare.us.stedi.com/2024-04-01"
ELIGIBILITY_BASE = "https://healthcare.us.stedi.com/2026-06-01"
CORE_BASE = "https://core.us.stedi.com/2023-08-01"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def call(url, method="GET", body=None, host=None):
    req = urllib.request.Request(url, method=method)
    req.add_header("Content-Type", "application/json")
    add_surrogate_to_request(req, PROVIDER, allowed_hosts=[host])
    data = json.dumps(body).encode() if body is not None else None
    t0 = time.time()
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, data=data, timeout=30) as resp:
            out = read_json_response(resp)
            return {"ok": True, "status": resp.status, "secs": round(time.time() - t0, 2), "body": out}
    except urllib.error.HTTPError as e:
        try:
            out = e.read().decode()[:500]
        except Exception:
            out = "<unreadable>"
        return {"ok": False, "status": e.code, "secs": round(time.time() - t0, 2), "body": out}
    except Exception as e:
        return {"ok": False, "status": None, "secs": round(time.time() - t0, 2), "body": f"{type(e).__name__}: {e}"}


def main():
    # 1. Poll transactions (ERA fetch path) — GET, 30 days back.
    since = "2026-11-05T00:00:00.000Z"
    url = CORE_BASE + "/polling/transactions?startDateTime=" + urllib.parse.quote(since)
    print("== 1. pollTransactions (core) ==")
    print(json.dumps(call(url, host="core.us.stedi.com"), indent=2)[:1500])

    # 2. Eligibility (redesigned JSON) — minimal body, expect a fast error
    # if the params are wrong, NOT a hang.
    url2 = ELIGIBILITY_BASE + "/eligibility-check"
    body2 = {
        "payerId": "60054",
        "provider": {"npi": "1234567893", "organizationName": "Test Clinic"},
        "subscriber": {"memberId": "TEST123", "firstName": "T", "lastName": "K"},
    }
    print("\n== 2. eligibility-check ==")
    print(json.dumps(call(url2, method="POST", body=body2, host="healthcare.us.stedi.com"), indent=2)[:1500])


if __name__ == "__main__":
    main()
