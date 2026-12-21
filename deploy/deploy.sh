#!/usr/bin/env bash
# Shortcut for Apollo SFS's deploy script: ./deploy/deploy.sh COMMAND [--test]
# Set APOLLO_ROOT when apollo-sfs is not checked out beside this repository.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
apollo="${APOLLO_ROOT:-$(dirname "$here")/apollo-sfs}"
[[ -x "$apollo/deploy.sh" ]] || { echo "apollo-sfs was not found at $apollo (set APOLLO_ROOT)" >&2; exit 1; }
unset APOLLO_ROOT
APOLLO_SUBAPPS_DIR="$(dirname "$here")" exec "$apollo/deploy.sh" subapp budjit "$@"
