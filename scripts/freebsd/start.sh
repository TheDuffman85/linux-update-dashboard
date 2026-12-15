#!/usr/bin/env bash
# Disposable FreeBSD SSH target. Only the image and SSH key survive a restart.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
mkdir -p data/freebsd
cd data/freebsd
port=${SSH_PORT:-2245}
[[ $port =~ ^[0-9]{1,5}$ ]] && ((10#$port > 0 && 10#$port < 65536)) || exit 2
image=FreeBSD-14.5-RELEASE-amd64-BASIC-CLOUDINIT-ufs.qcow2
digest=a2a8cd84cd59077225a0e75ead852e8a08fe26f9ab251a96d5a4fd4fe1db4454
if [[ ! -f $image ]]; then
  if [[ ! -f $image.xz ]] || ! echo "$digest  $image.xz" | sha256sum -c -; then
    curl -fL --retry 3 "https://download.freebsd.org/releases/VM-IMAGES/14.5-RELEASE/amd64/Latest/$image.xz" -o "$image.xz.part"
    echo "$digest  $image.xz.part" | sha256sum -c -
    mv "$image.xz.part" "$image.xz"
  fi
  xz -dc "$image.xz" > "$image.part"
  mv "$image.part" "$image"
fi
if [[ ! -f id_ed25519 ]]; then
  ssh-keygen -q -t ed25519 -N '' -f id_ed25519
fi
echo 'instance-id: ludash-freebsd' > meta-data
cat > user-data <<'GUEST'
#!/bin/sh
set -ex
mkdir -p /root/.ssh
chmod 700 /root/.ssh
GUEST
printf "echo '%s' > /root/.ssh/authorized_keys\n" "$(ssh-keygen -y -f id_ed25519 | cut -d' ' -f1,2)" >> user-data
cat >> user-data <<'GUEST'
chmod 600 /root/.ssh/authorized_keys
echo 'PermitRootLogin prohibit-password' >> /etc/ssh/sshd_config
GUEST
cat ../../scripts/freebsd/fixture.sh >> user-data
bsdtar --format iso9660 --options iso9660:volume-id=cidata -cf seed.iso meta-data user-data
echo "SSH as root on 127.0.0.1:$port with $PWD/id_ed25519"
exec qemu-system-x86_64 -machine accel=kvm:tcg -m 1024 -smp 2 \
  -drive "file=$image,format=qcow2,if=virtio,snapshot=on" -cdrom seed.iso \
  -nic "user,restrict=on,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$port-:22" \
  -nographic -no-reboot
