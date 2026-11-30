#!/usr/bin/env bash
# CI integration services for test/integration/* (test plan §3, integration-real job).
#
# Starts a dedicated OpenSSH server (password AND pubkey auth) and a pyftpdlib
# FTP server on the GitHub ubuntu runner, then exports the SSH_TEST_* and
# FTP_TEST_* variables the integration tests read. Everything is confined to a
# temp run directory; the runner's default sshd (if any) is not touched.
set -euo pipefail

RUNDIR="$(mktemp -d /tmp/fleet-itest.XXXXXX)"
SSH_PORT="${SSH_TEST_PORT:-2222}"
FTP_PORT="${FTP_TEST_PORT:-2121}"

# ── SSH: a dedicated sshd instance on a high port ────────────────────────────
sudo apt-get update -y >/dev/null
sudo apt-get install -y --no-install-recommends openssh-server >/dev/null

# Host key for the dedicated instance (never touches /etc/ssh host keys).
ssh-keygen -t ed25519 -f "$RUNDIR/ssh_host_ed25519_key" -N "" -q

# Client key the tests use for the pubkey leg; sshd's StrictModes requires the
# home directory, ~/.ssh and authorized_keys to be group/other-writable-free.
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
ssh-keygen -t ed25519 -f "$HOME/.ssh/fleet_test_key" -N "" -q
cat "$HOME/.ssh/fleet_test_key.pub" >> "$HOME/.ssh/authorized_keys"
chmod 600 "$HOME/.ssh/authorized_keys"

# Password leg: the runner user is locked by default, sshd cannot log it in
# until a password exists in /etc/shadow.
SSH_PW="$(openssl rand -hex 16)"
echo "runner:$SSH_PW" | sudo chpasswd runner

cat > "$RUNDIR/sshd_config" <<EOF
Port $SSH_PORT
HostKey $RUNDIR/ssh_host_ed25519_key
PasswordAuthentication yes
PubkeyAuthentication yes
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM no
AuthorizedKeysFile .ssh/authorized_keys
# A minimal config does NOT inherit the packaged default's Subsystem line;
# without it the SFTP leg fails with "Unable to start subsystem: sftp".
Subsystem sftp internal-sftp
PidFile $RUNDIR/sshd.pid
LogLevel INFO
EOF

sudo /usr/sbin/sshd -f "$RUNDIR/sshd_config" -E "$RUNDIR/sshd.log"

# ── FTP: pyftpdlib as the runner user, writable home directory ────────────────
pip3 install --quiet --break-system-packages pyftpdlib 2>/dev/null \
  || pip3 install --quiet pyftpdlib
FTP_PW="$(openssl rand -hex 16)"
nohup python3 -m pyftpdlib -p "$FTP_PORT" -u fleetftp -P "$FTP_PW" -w -d "$HOME" \
  > "$RUNDIR/ftpd.log" 2>&1 &

# ── Wait for both ports before reporting success ─────────────────────────────
wait_port() {
  local port="$1" name="$2" tries=30
  until (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do
    tries=$((tries - 1))
    if [ "$tries" -le 0 ]; then
      echo "$name never came up on port $port" >&2
      cat "$RUNDIR/sshd.log" "$RUNDIR/ftpd.log" >&2 || true
      exit 1
    fi
    sleep 1
  done
}
wait_port "$SSH_PORT" sshd
wait_port "$FTP_PORT" pyftpdlib

# ── Export the variables the integration tests read ──────────────────────────
lines=(
  "SSH_TEST_HOST=127.0.0.1"
  "SSH_TEST_PORT=$SSH_PORT"
  "SSH_TEST_USER=runner"
  "SSH_TEST_PASSWORD=$SSH_PW"
  "SSH_TEST_KEY=$HOME/.ssh/fleet_test_key"
  "FTP_TEST_HOST=127.0.0.1"
  "FTP_TEST_PORT=$FTP_PORT"
  "FTP_TEST_USER=fleetftp"
  "FTP_TEST_PASSWORD=$FTP_PW"
)
if [ -n "${GITHUB_ENV:-}" ]; then
  printf '%s\n' "${lines[@]}" >> "$GITHUB_ENV"
else
  printf '%s\n' "${lines[@]}"
fi
echo "integration services up: sshd :$SSH_PORT, ftpd :$FTP_PORT (run dir $RUNDIR)"
