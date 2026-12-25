#!/usr/bin/env bash
: "${LAB_WORKSPACE:?}"
if [ -e "$LAB_WORKSPACE/archive" ] && [ ! -d "$LAB_WORKSPACE/archive" ]; then
  echo "archive exists, but it is a file, not a directory. Run: rm archive && mkdir archive"
  exit 1
fi
if [ ! -d "$LAB_WORKSPACE/archive" ]; then
  echo "There is no archive/ directory yet. Run: mkdir archive"
  exit 1
fi
