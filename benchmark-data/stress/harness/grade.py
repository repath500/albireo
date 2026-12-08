"""Entry point inside the grading container."""
import contextlib
import json
import os
import sys
import unittest

sys.path.append("/grader")
import verify

sys.path.insert(0, "/submission")
case = getattr(verify, sys.argv[1])
prefix = sys.argv[2] + "_"
suite = unittest.TestSuite(case(name) for name in dir(case) if name.startswith(prefix))
result = unittest.TestResult()
with open(os.devnull, "w") as silent:
    with contextlib.redirect_stdout(silent), contextlib.redirect_stderr(silent):
        suite.run(result)
cases = {
    "count": result.testsRun,
    "failures": [{"case": test._testMethodName, "exception": trace.rstrip().splitlines()[-1][:240]}
                 for test, trace in result.failures + result.errors],
}
print("\nGRADE_JSON:" + json.dumps(cases))
raise SystemExit(0 if result.wasSuccessful() else 1)
