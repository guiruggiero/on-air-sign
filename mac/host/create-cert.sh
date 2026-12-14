#!/bin/bash
# Run once: creates the self-signed certificate build.sh signs the launcher with
set -e
IDENTITY="OnAirSign Code Signing"

if security find-identity -p codesigning | grep -q "\"$IDENTITY\""; then
    echo "\"$IDENTITY\" already exists"
    exit 0
fi

# Temp files hold the private key; always removed
WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT
cd "$WORK_DIR"

cat > cert.cnf <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $IDENTITY
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 3650 -config cert.cnf 2>/dev/null

# Legacy PKCS#12 algorithms: the keychain can't import OpenSSL 3+'s defaults
PASSWORD=$(openssl rand -hex 16)
openssl pkcs12 -export -inkey key.pem -in cert.pem -name "$IDENTITY" -out identity.p12 -passout "pass:$PASSWORD" \
    -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1

# Allow codesign to use the key, so builds don't prompt for the keychain password
security import identity.p12 -k ~/Library/Keychains/login.keychain-db -P "$PASSWORD" -T /usr/bin/codesign
echo "Enter your login keychain password, so builds can sign without prompting:"
security set-key-partition-list -S apple-tool:,apple: -s -l "$IDENTITY" ~/Library/Keychains/login.keychain-db >/dev/null
echo "Created \"$IDENTITY\" (listed as CSSMERR_TP_NOT_TRUSTED, which is fine for signing)"