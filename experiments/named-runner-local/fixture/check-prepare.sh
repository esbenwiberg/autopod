set -eu
cd /mnt/apnr-build
test "$(uname -m)" = aarch64
test -z "$(ip -4 route show default)"
test -z "$(ip -6 route show default)"
! findmnt -rn -t virtiofs,9p
install -d -m0755 /usr/local/lib/apnr /opt/apnr
tar -xzf docker.tgz -C /opt/apnr
install -m0755 check.py /usr/local/lib/apnr/check.py
install -m0644 check.service /etc/systemd/system/apnr-check.service
/usr/bin/python3 -I -S /usr/local/lib/apnr/check.py prepare
touch /etc/cloud/cloud-init.disabled
systemctl disable --now ssh.service tart-guest-agent.service
rm -f /etc/systemd/system/tart-guest-agent.service
systemctl mask tart-guest-agent.service ssh.service ssh.socket ssh@.service \
  systemd-networkd-wait-online.service getty@.service serial-getty@.service \
  getty@tty1.service serial-getty@hvc0.service
passwd -l root
usermod -L admin
usermod -s /usr/sbin/nologin admin
rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub
for unit in ssh.service ssh.socket tart-guest-agent.service serial-getty@hvc0.service; do
  test "$(systemctl is-enabled "$unit" || :)" = masked
done
systemctl enable apnr-check.service
sync
