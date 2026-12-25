#!/usr/bin/env bash
: "${LAB_WORKSPACE:?}"
answer="$LAB_WORKSPACE/diagnosis.txt"
if [ ! -s "$answer" ]; then
  echo "There is no $answer yet. Write the exit code and the wrong path into it."
  exit 1
fi
if ! grep -qw 203 "$answer"; then
  echo "The exit code in diagnosis.txt is not right. In 'systemctl status myapp', look for status= on the Main PID line. The log has it too, as status=CODE/NAME."
  exit 1
fi
# The whole path and nothing longer, with or without punctuation around it.
if ! grep -qE '(^|[^[:alnum:]_./-])/opt/myapp/myap\.sh\.?([^[:alnum:]_./-]|$)' "$answer"; then
  echo "The code is right, but the path is not. Write down the full path that systemd could not run, spelled exactly as in the log."
  exit 1
fi
