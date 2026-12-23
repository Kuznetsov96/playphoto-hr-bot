#!/usr/bin/env bash
# Пароль роли уходит в Postgres готовым SCRAM-SHA-256 хешем, а не открытым текстом: текст
# CREATE/ALTER ROLE может попасть в журнал. Пароль идёт через окружение, не argv.
# Та же функция — в вебаппе: scripts/aws/bootstrap-staging-runtime.sh.
scram_verifier() {
  [[ "$1" =~ ^[0-9a-fA-F]{64}$ ]] || { echo "scram_verifier: expected a 64-hex password" >&2; return 1; }
  SCRAM_PASSWORD="$1" python3 -c '
import base64, hashlib, hmac, os
password = os.environ["SCRAM_PASSWORD"].encode()
salt, iterations = os.urandom(16), 4096
salted = hashlib.pbkdf2_hmac("sha256", password, salt, iterations)
client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
b64 = lambda raw: base64.b64encode(raw).decode()
print(f"SCRAM-SHA-256${iterations}:{b64(salt)}${b64(hashlib.sha256(client_key).digest())}:{b64(server_key)}")
'
}
