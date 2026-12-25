#!/usr/bin/env bash
: "${LAB_WORKSPACE:?}"
cd "$LAB_WORKSPACE"
# The checks always run against the scenario's own tests, restored from the
# read-only bundle, so edits to tests/ in the workspace cannot pass them.
if [ -n "${LAB_SCENARIO_DIR:-}" ]; then
  if [ -d "$LAB_SCENARIO_DIR/workspace/tests" ]; then
    mkdir -p tests
    cp -R "$LAB_SCENARIO_DIR/workspace/tests/." tests/
  fi
  if [ -f "$LAB_SCENARIO_DIR/workspace/setupTests.js" ]; then
    cp "$LAB_SCENARIO_DIR/workspace/setupTests.js" setupTests.js
  fi
fi
export NO_COLOR=1 npm_config_update_notifier=false
if output=$(npm test -- --run 2>&1); then
  exit 0
fi
echo "The checks did not pass yet. Save your file and try again."
echo
# Lead with each failing check and its reason. The full report buries them in
# DOM dumps; it is only useful when no check could run (a syntax error, say).
failed=$(echo "$output" | grep -E "^ +(×|→) " |
  sed -E 's/ [0-9]+ms$//; s/ This could be because the text is broken up by multiple elements\..*$//')
if [ -n "$failed" ]; then
  echo "$failed"
else
  echo "$output" | grep -vE "^[[:space:]]*$" | tail -30
fi
exit 1
