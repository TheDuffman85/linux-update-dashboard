# Runs only inside the disposable guest. Use pkg's real solver and a local repository.
export PATH=/usr/local/sbin:/usr/local/bin:$PATH
mkdir -p /usr/local/etc/pkg/repos /var/ludash/repo
cat > /usr/local/etc/pkg/repos/ludash.conf <<'REPOS'
FreeBSD: { enabled: no }
FreeBSD-kmods: { enabled: no }
ludash: { url: "file:///var/ludash/repo", enabled: yes }
REPOS
cd /var/ludash
mkdir -p root/usr/local/share
echo /usr/local/share/ludash-version > plist
for version in 1.0 2.0; do
  echo "$version" > root/usr/local/share/ludash-version
  cat > manifest <<MANIFEST
name: ludash-demo
version: "$version"
origin: misc/ludash-demo
comment: "Dashboard upgrade fixture"
desc: "A disposable package for the FreeBSD SSH test."
maintainer: test@example.invalid
www: "https://example.invalid/"
prefix: /usr/local
MANIFEST
  pkg create -r root -M manifest -p plist
done
pkg add ./ludash-demo-1.0.pkg
mv ludash-demo-2.0.pkg repo/
pkg repo repo
pkg update
pkg upgrade -n -U
# Exercise the non-POSIX login shell used by pfSense SSH accounts.
pw usermod root -s /bin/tcsh
echo 'FreeBSD pkg ready'
