#!/bin/bash
# HISTORICAL INCIDENT EVIDENCE — NOT AN INSTALLABLE WATCHDOG.
#
# An older host-specific version of this file used broad process-name and listener-port kills.
# Those actions could terminate an unrelated same-user process, orphan a supervised sidecar, or
# make an outage worse. The executable logic was removed on purpose and remains recoverable from
# Git history for incident analysis.
#
# Do not copy, install, source, or derive an operator watchdog from this marker. Follow
# docs/OPERATOR_RUNBOOK.md and create a separately reviewed, host-owned launchd job whose targets
# are proven by exact process ownership.

printf '%s\n' 'Historical Gator watchdog is quarantined and performs no monitoring or recovery.' >&2
exit 64
