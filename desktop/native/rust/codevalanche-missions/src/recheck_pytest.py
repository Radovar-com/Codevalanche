"""Writes what each test did, for the app's own repeat of a turn's tests.

Nothing is written when a module came from the person's own folder (an
editable install, for example): that run would not have tested the copy.
"""
import json
import os
import sys

import pytest

rows = {}


def inside(path, folder):
    try:
        path, folder = (os.path.normcase(os.path.realpath(p)) for p in (path, folder))
        return os.path.commonpath([path, folder]) == folder
    except (TypeError, ValueError, OSError):
        return False


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    report = (yield).get_result()
    if report.skipped or hasattr(report, "wasxfail"):
        rows.pop(item.nodeid, None)
    elif report.failed:
        error = call.excinfo
        asserted = report.when == "call" and error is not None and (
            error.errisinstance(AssertionError)
            or (error.errisinstance(pytest.fail.Exception) and str(error.value).startswith("DID NOT RAISE")))
        rows[item.nodeid] = [item.name, "asserted" if asserted else "broke"]
    elif report.when == "call":
        rows[item.nodeid] = [item.name, "passed"]


def pytest_sessionfinish():
    own = os.environ["CODEVALANCHE_RECHECK_PROJECT"]
    for module in list(sys.modules.values()):
        places = [getattr(module, "__file__", None)]
        try:
            places += list(getattr(module, "__path__", None) or [])
        except Exception:
            pass
        if any(place and inside(place, own) for place in places):
            return
    with open(os.environ["CODEVALANCHE_RECHECK_REPORT"], "w", encoding="utf-8") as out:
        json.dump(list(rows.values()), out)
