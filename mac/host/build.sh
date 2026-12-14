#!/bin/bash
# Compiles probe and launcher, signing the launcher so its Screen Recording grant survives rebuilds
set -e
cd "$(dirname "$0")"
IDENTITY="OnAirSign Code Signing"

swiftc probe.swift -O -o probe
echo "Built mac/host/probe"

# Sign by hash: codesign rejects an untrusted self-signed identity by name
HASH=$(security find-identity -p codesigning | awk -v id="\"$IDENTITY\"" 'index($0, id) {print $2; exit}')
if [ -z "$HASH" ]; then
    echo "No \"$IDENTITY\" certificate in your keychain; run ./create-cert.sh first" >&2
    exit 1
fi

# Sign under a temp name, then swap in, so the launcher is never unsigned
swiftc launcher.swift -O -o launcher.tmp
codesign -f -s "$HASH" -i com.onairsign.launcher launcher.tmp 2>/dev/null
mv -f launcher.tmp launcher
echo "Built and signed mac/host/launcher"